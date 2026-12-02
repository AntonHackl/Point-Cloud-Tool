mod cloud;
mod export;
mod project;
mod review;

use std::collections::HashSet;
use std::path::{Path as FilePath, PathBuf};
use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};

use axum::{
    Json, Router,
    body::{Body, Bytes},
    extract::{DefaultBodyLimit, Multipart, Path, Query, State, multipart::Field},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use cloud::{Cloud, FieldEdits, Metadata, ReviewTree, TreeLabels, fingerprint};
use serde::{Deserialize, Serialize};
use tokio::{io::AsyncWriteExt, sync::RwLock};
use tokio_util::io::ReaderStream;
use tower_http::services::ServeDir;

struct PreloadedCloud {
    cloud: Arc<Cloud>,
    intensity_gradient: Option<(usize, Bytes)>,
}

struct App {
    preloaded: Option<PreloadedCloud>,
    current: RwLock<Option<Arc<Cloud>>>,
    next_id: AtomicU64,
}

struct ApiError(StatusCode, String);

impl ApiError {
    fn invalid(message: impl Into<String>) -> Self {
        Self(StatusCode::BAD_REQUEST, message.into())
    }
    fn missing(message: &str) -> Self {
        Self(StatusCode::NOT_FOUND, message.into())
    }
    fn internal(error: impl std::fmt::Display) -> Self {
        eprintln!("{error}");
        Self(
            StatusCode::INTERNAL_SERVER_ERROR,
            "The local server could not complete the request.".into(),
        )
    }
}

#[derive(Serialize)]
struct ErrorBody {
    error: String,
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(ErrorBody { error: self.1 })).into_response()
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

fn preload_cloud() -> Option<PreloadedCloud> {
    let path = std::env::var_os("POINT_CLOUD_DEFAULT_FILE")
        .map(PathBuf::from)
        .or_else(|| {
            let path = PathBuf::from(std::env::var_os("USERPROFILE")?)
                .join("Documents/Uni/Spatial_Data_Analysis/for-instance/NIBIO/dev_plot.laz");
            path.is_file().then_some(path)
        })?;
    let name = path.file_name()?.to_string_lossy().into_owned();
    println!("Preloading {}…", path.display());
    let opened = if is_project_file(&path) {
        Cloud::from_project(&path, 1, name)
    } else {
        Cloud::read(&path, 1, name)
    };
    let cloud = match opened {
        Ok(cloud) => cloud,
        Err(error) => {
            eprintln!("Could not preload {}: {error}", path.display());
            return None;
        }
    };
    let intensity_gradient = cloud
        .meta
        .fields
        .iter()
        .find(|field| field.name.eq_ignore_ascii_case("intensity"))
        .and_then(|field| {
            cloud
                .colors(field.id, false)
                .map(|colors| (field.id, Bytes::from(colors)))
        });
    println!(
        "Preloaded {} ({} points)",
        cloud.meta.name, cloud.meta.point_count
    );
    Some(PreloadedCloud {
        cloud: Arc::new(cloud),
        intensity_gradient,
    })
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let port = std::env::var("POINT_CLOUD_PORT").map_or(Ok(3000), |value| value.parse::<u16>())?;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    let preloaded = tokio::task::spawn_blocking(preload_cloud).await?;
    let next_id = AtomicU64::new(preloaded.as_ref().map_or(0, |plot| plot.cloud.meta.id));
    let app = Router::new()
        .route(
            "/api/clouds",
            post(open_cloud).layer(DefaultBodyLimit::disable()),
        )
        .route("/api/clouds/default", get(default_cloud))
        .route("/api/clouds/{id}/positions", get(positions))
        .route("/api/clouds/{id}/rgb", get(rgb))
        .route(
            "/api/clouds/{id}/export",
            post(export_cloud).layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/api/clouds/{id}/project",
            post(save_project).layer(DefaultBodyLimit::disable()),
        )
        .route("/api/clouds/{id}/fields/{field}/colors", get(colors))
        .route("/api/clouds/{id}/fields/{field}/groups", get(groups))
        .route(
            "/api/clouds/{id}/fields/{field}/review-trees",
            get(review_trees),
        )
        .route(
            "/api/clouds/{id}/fields/{field}/tree-labels",
            get(tree_labels),
        )
        .route(
            "/api/clouds/{id}/fields/{field}/points/{point}",
            get(instance),
        )
        .with_state(Arc::new(App {
            preloaded,
            current: RwLock::new(None),
            next_id,
        }));
    let app = match frontend_dir(&std::env::current_exe()?) {
        Some(directory) => app.fallback_service(ServeDir::new(directory)),
        None => {
            eprintln!("{FRONTEND_BUILD_HINT}");
            app.route(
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

async fn default_cloud(State(app): State<Arc<App>>) -> Response {
    let response = match &app.preloaded {
        Some(plot) => Json(&plot.cloud.meta).into_response(),
        None => StatusCode::NO_CONTENT.into_response(),
    };
    ([(header::CACHE_CONTROL, "no-store")], response).into_response()
}

async fn open_cloud(
    State(app): State<Arc<App>>,
    mut form: Multipart,
) -> Result<Json<Metadata>, ApiError> {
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
    let extension = std::path::Path::new(&name)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    let project = extension.eq_ignore_ascii_case("pctproject");
    if !project && !extension.eq_ignore_ascii_case("las") && !extension.eq_ignore_ascii_case("laz")
    {
        return Err(ApiError::invalid(CHOOSE_FILE));
    }
    let temp = tempfile::NamedTempFile::new().map_err(ApiError::internal)?;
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

    let id = app.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    let cloud = tokio::task::spawn_blocking(move || {
        if project {
            Cloud::from_project(temp.path(), id, name)
        } else {
            Cloud::from_source(temp, id, name)
        }
    })
    .await
    .map_err(ApiError::internal)?
    .map_err(ApiError::invalid)?;
    let metadata = cloud.meta.clone();
    *app.current.write().await = Some(Arc::new(cloud));
    Ok(Json(metadata))
}

fn is_project_file(path: &FilePath) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("pctproject"))
}

async fn export_cloud(
    State(app): State<Arc<App>>,
    Path(id): Path<u64>,
    form: Multipart,
) -> Result<Response, ApiError> {
    download_cloud(&app, id, form, false).await
}

async fn save_project(
    State(app): State<Arc<App>>,
    Path(id): Path<u64>,
    form: Multipart,
) -> Result<Response, ApiError> {
    download_cloud(&app, id, form, true).await
}

async fn download_cloud(
    app: &App,
    id: u64,
    mut form: Multipart,
    as_project: bool,
) -> Result<Response, ApiError> {
    let cloud = active_cloud(app, id).await?;
    let mut seen = HashSet::new();
    let mut edits = Vec::new();
    let mut review = None;
    let mut manifest = None;
    while let Some(part) = form
        .next_field()
        .await
        .map_err(|error| ApiError::invalid(error.body_text()))?
    {
        let name = part
            .name()
            .ok_or_else(|| ApiError::invalid("An edited field has no name."))?;
        if name == "project" && as_project {
            if manifest.is_some() {
                return Err(ApiError::invalid(
                    "The project manifest appears more than once.",
                ));
            }
            let data = read_export_part(part, project::MAX_MANIFEST_BYTES).await?;
            manifest = Some(project::ProjectManifest::decode(&data).map_err(ApiError::invalid)?);
            continue;
        }
        if name == "review" && !as_project {
            if review.is_some() {
                return Err(ApiError::invalid(
                    "Tree review progress appears more than once.",
                ));
            }
            let data = read_export_part(part, review::MAX_REVIEW_BYTES).await?;
            review = Some(review::ReviewDocument::decode(&data).map_err(ApiError::invalid)?);
            continue;
        }
        let literal = name.starts_with("labels:");
        let field = name
            .strip_prefix("labels:")
            .unwrap_or(name)
            .parse::<usize>()
            .ok()
            .filter(|field| *field < cloud.meta.fields.len())
            .ok_or_else(|| ApiError::invalid("An edited field does not exist."))?;
        if !seen.insert(field) {
            return Err(ApiError::invalid("An edited field appears more than once."));
        }
        let max_bytes = cloud
            .meta
            .point_count
            .saturating_mul(if literal { 12 } else { 8 });
        let data = read_export_part(part, max_bytes).await?;
        edits.push(FieldEdits {
            id: field,
            literal,
            assignments: data.into(),
        });
    }
    if as_project && manifest.is_none() {
        return Err(ApiError::invalid("The project manifest is missing."));
    }
    let (temp, fingerprint) = tokio::task::spawn_blocking(move || {
        let temp = match manifest {
            Some(manifest) => cloud.save_project(edits, &manifest),
            None => cloud.export_laz(edits, review),
        }
        .map_err(ApiError::invalid)?;
        let fingerprint = fingerprint(temp.path()).map_err(ApiError::internal)?;
        Ok::<_, ApiError>((temp, fingerprint))
    })
    .await
    .map_err(ApiError::internal)??;
    let file = temp.into_file();
    let size = file.metadata().map_err(ApiError::internal)?.len();
    Ok((
        [
            (
                header::CONTENT_TYPE,
                if as_project {
                    "application/zip"
                } else {
                    "application/octet-stream"
                }
                .to_owned(),
            ),
            (header::CONTENT_DISPOSITION, "attachment".to_owned()),
            (header::CONTENT_LENGTH, size.to_string()),
            (header::CACHE_CONTROL, "no-store".to_owned()),
        ],
        [("x-plot-fingerprint", fingerprint)],
        Body::from_stream(ReaderStream::new(tokio::fs::File::from_std(file))),
    )
        .into_response())
}

async fn read_export_part(mut part: Field<'_>, max_bytes: usize) -> Result<Vec<u8>, ApiError> {
    let mut data = Vec::new();
    while let Some(chunk) = part
        .chunk()
        .await
        .map_err(|error| ApiError::invalid(error.body_text()))?
    {
        if chunk.len() > max_bytes - data.len() {
            return Err(ApiError::invalid("This export request part is too large."));
        }
        data.extend_from_slice(&chunk);
    }
    Ok(data)
}

async fn active_cloud(app: &App, id: u64) -> Result<Arc<Cloud>, ApiError> {
    if let Some(plot) = &app.preloaded
        && plot.cloud.meta.id == id
    {
        return Ok(Arc::clone(&plot.cloud));
    }
    app.current
        .read()
        .await
        .as_ref()
        .filter(|cloud| cloud.meta.id == id)
        .cloned()
        .ok_or_else(|| ApiError::missing("This plot is no longer open."))
}

fn binary(bytes: Bytes) -> Response {
    (
        [
            (header::CONTENT_TYPE, "application/octet-stream"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        bytes,
    )
        .into_response()
}

async fn positions(State(app): State<Arc<App>>, Path(id): Path<u64>) -> Result<Response, ApiError> {
    Ok(binary(active_cloud(&app, id).await?.positions.clone()))
}

async fn rgb(State(app): State<Arc<App>>, Path(id): Path<u64>) -> Result<Response, ApiError> {
    let cloud = active_cloud(&app, id).await?;
    cloud
        .rgb
        .clone()
        .map(binary)
        .ok_or_else(|| ApiError::missing("This plot has no RGB colors."))
}

#[derive(Deserialize)]
struct ColorQuery {
    categorical: bool,
}

async fn colors(
    State(app): State<Arc<App>>,
    Path((id, field)): Path<(u64, usize)>,
    Query(query): Query<ColorQuery>,
) -> Result<Response, ApiError> {
    if !query.categorical
        && let Some(plot) = &app.preloaded
        && plot.cloud.meta.id == id
        && let Some((gradient_field, bytes)) = &plot.intensity_gradient
        && *gradient_field == field
    {
        return Ok(binary(bytes.clone()));
    }
    let cloud = active_cloud(&app, id).await?;
    let colors = tokio::task::spawn_blocking(move || cloud.colors(field, query.categorical))
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::missing("Scalar field not found."))?;
    Ok(binary(colors.into()))
}

async fn groups(
    State(app): State<Arc<App>>,
    Path((id, field)): Path<(u64, usize)>,
) -> Result<Response, ApiError> {
    let cloud = active_cloud(&app, id).await?;
    let groups = tokio::task::spawn_blocking(move || cloud.group_indexes(field))
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::missing("Instance field not found."))?;
    Ok(binary(groups))
}

async fn review_trees(
    State(app): State<Arc<App>>,
    Path((id, field)): Path<(u64, usize)>,
) -> Result<Json<Vec<ReviewTree>>, ApiError> {
    let cloud = active_cloud(&app, id).await?;
    let trees = tokio::task::spawn_blocking(move || cloud.review_trees(field))
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::missing("Instance field not found."))?;
    Ok(Json(trees))
}

#[derive(Deserialize)]
struct TreeLabelQuery {
    after: Option<String>,
}

async fn tree_labels(
    State(app): State<Arc<App>>,
    Path((id, field)): Path<(u64, usize)>,
    Query(query): Query<TreeLabelQuery>,
) -> Result<Json<TreeLabels>, ApiError> {
    let after = query
        .after
        .map(|label| label.parse::<i128>())
        .transpose()
        .map_err(|_| ApiError::invalid("The last tree ID is invalid."))?;
    let cloud = active_cloud(&app, id).await?;
    let labels = tokio::task::spawn_blocking(move || cloud.tree_labels(field, after))
        .await
        .map_err(ApiError::internal)?
        .ok_or_else(|| {
            ApiError::invalid("Split and Unassign need an integer LAS Extra Bytes field.")
        })?;
    Ok(Json(labels))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Selection {
    point: usize,
    group: u32,
    label: Option<String>,
    point_count: u32,
}

async fn instance(
    State(app): State<Arc<App>>,
    Path((id, field, point)): Path<(u64, usize, usize)>,
) -> Result<Json<Selection>, ApiError> {
    let cloud = active_cloud(&app, id).await?;
    let (group, label, point_count) =
        tokio::task::spawn_blocking(move || cloud.instance(field, point))
            .await
            .map_err(ApiError::internal)?
            .ok_or_else(|| ApiError::missing("Point or instance field not found."))?;
    Ok(Json(Selection {
        point,
        group,
        label,
        point_count,
    }))
}
