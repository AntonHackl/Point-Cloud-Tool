mod cloud;
mod edits;
mod export;
mod legacy;
mod project;
mod review;
mod workspace;

use std::path::{Path as FilePath, PathBuf};
use std::sync::Arc;

use axum::{
    Json, Router,
    body::{Body, Bytes},
    extract::{DefaultBodyLimit, Multipart, Path, Query, State, multipart::Field},
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use edits::{EditError, EditOperation};
use serde::{Deserialize, Serialize};
use tokio::{io::AsyncWriteExt, sync::Mutex};
use tokio_util::io::ReaderStream;
use tower_http::{CompressionLevel, compression::CompressionLayer, services::ServeDir};
use ts_rs::TS;
use workspace::{Import, Plot, PlotList, Workspaces};

struct App {
    workspaces: Workspaces,
    default_plot: Option<String>,
    /// The one plot kept in memory. Opening another plot replaces it.
    loaded: Mutex<Option<Arc<Plot>>>,
}

struct ApiError(StatusCode, String, Option<u64>);

impl ApiError {
    fn invalid(message: impl Into<String>) -> Self {
        Self(StatusCode::BAD_REQUEST, message.into(), None)
    }
    fn missing(message: &str) -> Self {
        Self(StatusCode::NOT_FOUND, message.into(), None)
    }
    fn internal(error: impl std::fmt::Display) -> Self {
        eprintln!("{error}");
        Self(
            StatusCode::INTERNAL_SERVER_ERROR,
            "The server could not complete the request.".into(),
            None,
        )
    }
}

impl From<EditError> for ApiError {
    fn from(error: EditError) -> Self {
        match error {
            EditError::OutOfOrder(expected) => Self(
                StatusCode::CONFLICT,
                format!("The server expected edit {expected}."),
                Some(expected),
            ),
            EditError::Invalid(message) => Self::invalid(message),
        }
    }
}

/// The body of every error response.
#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
struct ErrorBody {
    error: String,
    /// For 409 responses to edits: the `seq` the server expects next.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    expected_seq: Option<u64>,
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let body = ErrorBody {
            error: self.1,
            expected_seq: self.2,
        };
        (self.0, Json(body)).into_response()
    }
}

const FRONTEND_BUILD_HINT: &str = "Viewer files are missing. From the project root, run pnpm --dir web install --frozen-lockfile and pnpm --dir web build, then restart the server.";

fn frontend_dir(executable: &FilePath) -> Option<PathBuf> {
    executable
        .ancestors()
        .skip(1)
        .chain(std::iter::once(FilePath::new(env!("CARGO_MANIFEST_DIR"))))
        .map(|directory| directory.join("web/dist"))
        .find(|directory| directory.join("index.html").is_file())
}

fn import_kind(name: &str) -> Option<Import> {
    let extension = FilePath::new(name).extension()?.to_str()?;
    if extension.eq_ignore_ascii_case("pctproject") {
        Some(Import::Project)
    } else if extension.eq_ignore_ascii_case("las") || extension.eq_ignore_ascii_case("laz") {
        Some(Import::Cloud)
    } else {
        None
    }
}

/// Imports the default plot into its workspace. Returns its plot ID.
fn import_default(workspaces: &Workspaces) -> Option<String> {
    let path = std::env::var_os("POINT_CLOUD_DEFAULT_FILE")
        .map(PathBuf::from)
        .or_else(|| {
            let path = PathBuf::from(std::env::var_os("USERPROFILE")?)
                .join("Documents/Uni/Spatial_Data_Analysis/for-instance/NIBIO/dev_plot.laz");
            path.is_file().then_some(path)
        })?;
    let name = path.file_name()?.to_string_lossy().into_owned();
    let kind = import_kind(&name)?;
    let imported = match kind {
        // Skip copying when the workspace already exists.
        Import::Cloud => Workspaces::id_for(&path).and_then(|id| {
            if workspaces.exists(&id) {
                Ok((id, true))
            } else {
                workspaces.import(&path, name, kind)
            }
        }),
        Import::Project => workspaces.import(&path, name, kind),
    };
    match imported {
        Ok((id, _)) => Some(id),
        Err(error) => {
            eprintln!(
                "Could not import the default plot {}: {error}",
                path.display()
            );
            None
        }
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let port = std::env::var("POINT_CLOUD_PORT").map_or(Ok(3000), |value| value.parse::<u16>())?;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    let workspaces = Workspaces::from_env()?;
    println!("Storing plots in {}", workspaces.root().display());
    let (workspaces, default_plot, loaded) = tokio::task::spawn_blocking(move || {
        let default_plot = import_default(&workspaces);
        // Load the default plot now so the first page load is fast.
        let loaded = default_plot
            .as_ref()
            .and_then(|id| match workspaces.open(id) {
                Ok(plot) => {
                    println!(
                        "Loaded {} ({} points)",
                        plot.name(),
                        plot.cloud.meta.point_count
                    );
                    Some(Arc::new(plot))
                }
                Err(error) => {
                    eprintln!("Could not load the default plot: {error}");
                    None
                }
            });
        (workspaces, default_plot, loaded)
    })
    .await?;

    let api = Router::new()
        .route(
            "/api/plots",
            get(list_plots)
                .post(import_plot)
                .layer(DefaultBodyLimit::disable()),
        )
        .route("/api/plots/{id}", get(plot_details).delete(delete_plot))
        .route("/api/plots/{id}/positions", get(positions))
        .route("/api/plots/{id}/rgb", get(rgb))
        .route("/api/plots/{id}/fields/{field}/colors", get(colors))
        .route("/api/plots/{id}/fields/{field}/labels", get(labels))
        .route("/api/plots/{id}/fields/{field}/groups", get(groups))
        .route("/api/plots/{id}/fields/{field}/free-label", get(free_label))
        .route(
            "/api/plots/{id}/edits",
            post(edit)
                .delete(discard_edits)
                .layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/api/plots/{id}/session",
            put(put_session).layer(DefaultBodyLimit::max(project::MAX_MANIFEST_BYTES)),
        )
        .route("/api/plots/{id}/commits/{commit}", get(commit_changes))
        .route("/api/plots/{id}/compact", post(compact_log))
        .route("/api/plots/{id}/export.laz", get(export_laz))
        .route("/api/plots/{id}/project.pctproject", get(export_project))
        .layer(
            CompressionLayer::new()
                .no_br()
                .quality(CompressionLevel::Fastest),
        )
        .with_state(Arc::new(App {
            workspaces,
            default_plot,
            loaded: Mutex::new(loaded),
        }));
    let app = match frontend_dir(&std::env::current_exe()?) {
        Some(directory) => api.fallback_service(ServeDir::new(directory)),
        None => {
            eprintln!("{FRONTEND_BUILD_HINT}");
            api.route(
                "/",
                get(|| async { (StatusCode::SERVICE_UNAVAILABLE, FRONTEND_BUILD_HINT) }),
            )
        }
    };

    println!(
        "Point Cloud Tool is running at http://{}",
        listener.local_addr()?
    );
    axum::serve(listener, app).await?;
    Ok(())
}

/// Returns the plot, loading it into memory in place of the previous one.
async fn plot(app: &Arc<App>, id: &str) -> Result<Arc<Plot>, ApiError> {
    let mut loaded = app.loaded.lock().await;
    if let Some(plot) = loaded.as_ref().filter(|plot| plot.id == id) {
        return Ok(Arc::clone(plot));
    }
    if !app.workspaces.exists(id) {
        return Err(ApiError::missing("This plot does not exist."));
    }
    // Release the previous plot first so only one is in memory.
    *loaded = None;
    let state = Arc::clone(app);
    let id = id.to_owned();
    let plot = tokio::task::spawn_blocking(move || state.workspaces.open(&id))
        .await
        .map_err(ApiError::internal)?
        .map_err(ApiError::internal)?;
    let plot = Arc::new(plot);
    *loaded = Some(Arc::clone(&plot));
    Ok(plot)
}

async fn blocking<T: Send + 'static>(
    task: impl FnOnce() -> Result<T, ApiError> + Send + 'static,
) -> Result<T, ApiError> {
    tokio::task::spawn_blocking(task)
        .await
        .map_err(ApiError::internal)?
}

enum Cache {
    /// The URL always returns the same bytes: data derived from the original file.
    Immutable,
    /// Changes with every edit.
    None,
}

fn binary(bytes: impl Into<Bytes>, cache: Cache) -> Response {
    let control = match cache {
        Cache::Immutable => "private, max-age=31536000, immutable",
        Cache::None => "no-store",
    };
    (
        [
            (header::CONTENT_TYPE, "application/octet-stream"),
            (header::CACHE_CONTROL, control),
        ],
        bytes.into(),
    )
        .into_response()
}

fn no_store(response: impl IntoResponse) -> Response {
    ([(header::CACHE_CONTROL, "no-store")], response).into_response()
}

async fn list_plots(State(app): State<Arc<App>>) -> Result<Response, ApiError> {
    let state = Arc::clone(&app);
    let plots = blocking(move || Ok(state.workspaces.list())).await?;
    Ok(no_store(Json(PlotList {
        default_plot: app.default_plot.clone(),
        plots,
    })))
}

async fn import_plot(
    State(app): State<Arc<App>>,
    mut form: Multipart,
) -> Result<Response, ApiError> {
    const CHOOSE_FILE: &str = "Choose a .las, .laz or .pctproject file.";
    let mut file = form
        .next_field()
        .await
        .map_err(|error| ApiError::invalid(error.body_text()))?
        .ok_or_else(|| ApiError::invalid(CHOOSE_FILE))?;
    if file.name() != Some("file") {
        return Err(ApiError::invalid(CHOOSE_FILE));
    }
    let name = file.file_name().unwrap_or_default().to_owned();
    let kind = import_kind(&name).ok_or_else(|| ApiError::invalid(CHOOSE_FILE))?;
    let temp =
        tempfile::NamedTempFile::new_in(app.workspaces.root()).map_err(ApiError::internal)?;
    let mut output = tokio::fs::File::from_std(temp.reopen().map_err(ApiError::internal)?);
    while let Some(chunk) = file
        .chunk()
        .await
        .map_err(|error| ApiError::invalid(error.body_text()))?
    {
        output.write_all(&chunk).await.map_err(ApiError::internal)?;
    }
    output.flush().await.map_err(ApiError::internal)?;
    drop(output);

    let state = Arc::clone(&app);
    let (id, resumed) = blocking(move || {
        state
            .workspaces
            .import(temp.path(), name, kind)
            .map_err(ApiError::invalid)
    })
    .await?;
    let plot = plot(&app, &id).await?;
    Ok(no_store(Json(plot.details(resumed))))
}

async fn plot_details(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    Ok(no_store(Json(plot(&app, &id).await?.details(false))))
}

async fn delete_plot(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    let mut loaded = app.loaded.lock().await;
    if loaded.as_ref().is_some_and(|plot| plot.id == id) {
        *loaded = None;
    }
    if !app.workspaces.exists(&id) {
        return Err(ApiError::missing("This plot does not exist."));
    }
    app.workspaces.delete(&id).map_err(ApiError::internal)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn positions(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    Ok(binary(
        plot(&app, &id).await?.cloud.positions.clone(),
        Cache::Immutable,
    ))
}

async fn rgb(State(app): State<Arc<App>>, Path(id): Path<String>) -> Result<Response, ApiError> {
    let plot = plot(&app, &id).await?;
    plot.cloud
        .rgb
        .clone()
        .map(|bytes| binary(bytes, Cache::Immutable))
        .ok_or_else(|| ApiError::missing("This plot has no RGB colors."))
}

#[derive(Deserialize)]
struct ColorQuery {
    categorical: bool,
}

/// Gradient colors come from the original values and never change. Categorical
/// colors follow the current labels, including edits.
async fn colors(
    State(app): State<Arc<App>>,
    Path((id, field)): Path<(String, usize)>,
    Query(query): Query<ColorQuery>,
) -> Result<Response, ApiError> {
    let plot = plot(&app, &id).await?;
    let categorical = query.categorical;
    let colors = blocking(move || {
        Ok(if categorical {
            plot.label_colors(field)
        } else {
            plot.cloud.colors(field, false)
        })
    })
    .await?
    .ok_or_else(|| ApiError::missing("Scalar field not found."))?;
    Ok(binary(
        colors,
        if categorical {
            Cache::None
        } else {
            Cache::Immutable
        },
    ))
}

async fn labels(
    State(app): State<Arc<App>>,
    Path((id, field)): Path<(String, usize)>,
) -> Result<Response, ApiError> {
    let plot = plot(&app, &id).await?;
    let (_, table) = blocking(move || {
        plot.labels(field)
            .ok_or_else(|| ApiError::missing("Field not found."))
    })
    .await?;
    Ok(no_store(Json(table)))
}

async fn groups(
    State(app): State<Arc<App>>,
    Path((id, field)): Path<(String, usize)>,
) -> Result<Response, ApiError> {
    let plot = plot(&app, &id).await?;
    let (bytes, table) = blocking(move || {
        plot.labels(field)
            .ok_or_else(|| ApiError::missing("Field not found."))
    })
    .await?;
    let mut response = binary(bytes, Cache::None);
    response
        .headers_mut()
        .insert("x-edit-seq", HeaderValue::from(table.seq));
    Ok(response)
}

async fn free_label(
    State(app): State<Arc<App>>,
    Path((id, field)): Path<(String, usize)>,
) -> Result<Response, ApiError> {
    let plot = plot(&app, &id).await?;
    let labels = blocking(move || {
        plot.free_labels(field).ok_or_else(|| {
            ApiError::invalid("Split and Unassign need an integer LAS Extra Bytes field.")
        })
    })
    .await?;
    Ok(no_store(Json(labels)))
}

/// The response to an accepted edit.
#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
struct EditAccepted {
    /// The `seq` of the last edit the server applied.
    #[ts(type = "number")]
    seq: u64,
}

async fn read_part(mut part: Field<'_>, max_bytes: usize) -> Result<Vec<u8>, ApiError> {
    let mut data = Vec::new();
    while let Some(chunk) = part
        .chunk()
        .await
        .map_err(|error| ApiError::invalid(error.body_text()))?
    {
        if chunk.len() > max_bytes - data.len() {
            return Err(ApiError::invalid("This request part is too large."));
        }
        data.extend_from_slice(&chunk);
    }
    Ok(data)
}

/// Accepts one edit: an `op` part with the operation JSON and, for assignments,
/// a `points` part with sorted little-endian `u32` point indices.
async fn edit(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
    mut form: Multipart,
) -> Result<Json<EditAccepted>, ApiError> {
    let plot = plot(&app, &id).await?;
    let mut op = None;
    let mut points = Vec::new();
    while let Some(part) = form
        .next_field()
        .await
        .map_err(|error| ApiError::invalid(error.body_text()))?
    {
        match part.name() {
            Some("op") => {
                let data = read_part(part, 65_536).await?;
                op = Some(
                    serde_json::from_slice::<EditOperation>(&data)
                        .map_err(|error| ApiError::invalid(format!("Invalid edit: {error}")))?,
                );
            }
            Some("points") => {
                let data = read_part(part, plot.cloud.meta.point_count.saturating_mul(4)).await?;
                points = edits::decode_points(&data)?;
            }
            _ => return Err(ApiError::invalid("Unknown part in the edit request.")),
        }
    }
    let op = op.ok_or_else(|| ApiError::invalid("The edit is missing."))?;
    let seq = blocking(move || plot.edit(&op, &points).map_err(ApiError::from)).await?;
    Ok(Json(EditAccepted { seq }))
}

/// The points a commit changed, with their groups before and after it.
async fn commit_changes(
    State(app): State<Arc<App>>,
    Path((id, commit)): Path<(String, u64)>,
) -> Result<Response, ApiError> {
    let plot = plot(&app, &id).await?;
    let bytes = blocking(move || {
        plot.commit_bytes(commit)
            .ok_or_else(|| ApiError::missing("Commit not found."))
    })
    .await?;
    Ok(binary(bytes, Cache::None))
}

async fn compact_log(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let plot = plot(&app, &id).await?;
    let result = blocking(move || plot.compact().map_err(ApiError::internal)).await?;
    Ok(no_store(Json(result)))
}

async fn discard_edits(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    let plot = plot(&app, &id).await?;
    blocking(move || plot.discard_edits().map_err(ApiError::internal)).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn put_session(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<StatusCode, ApiError> {
    let plot = plot(&app, &id).await?;
    let session = project::ProjectManifest::decode(&body).map_err(ApiError::invalid)?;
    blocking(move || plot.set_session(session).map_err(ApiError::invalid)).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// A download name made of safe characters, for the Content-Disposition header.
fn download_name(plot: &Plot, suffix: &str) -> String {
    let name = plot.name();
    let stem = name
        .rsplit_once('.')
        .map_or(name, |(stem, _)| stem)
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "-_.".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect::<String>();
    stem + suffix
}

async fn download(app: Arc<App>, id: String, project: bool) -> Result<Response, ApiError> {
    let plot = plot(&app, &id).await?;
    let name = download_name(
        &plot,
        if project {
            ".pctproject"
        } else {
            "_edited.laz"
        },
    );
    let temp = blocking(move || {
        if project {
            plot.export_project()
        } else {
            plot.export_laz()
        }
        .map_err(ApiError::invalid)
    })
    .await?;
    let file = temp.into_file();
    let size = file.metadata().map_err(ApiError::internal)?.len();
    Ok((
        [
            (
                header::CONTENT_TYPE,
                if project {
                    "application/zip"
                } else {
                    "application/octet-stream"
                }
                .to_owned(),
            ),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{name}\""),
            ),
            (header::CONTENT_LENGTH, size.to_string()),
            (header::CACHE_CONTROL, "no-store".to_owned()),
        ],
        Body::from_stream(ReaderStream::new(tokio::fs::File::from_std(file))),
    )
        .into_response())
}

async fn export_laz(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    download(app, id, false).await
}

async fn export_project(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    download(app, id, true).await
}
