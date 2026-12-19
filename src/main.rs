mod area;
mod cloud;
mod edits;
mod export;
mod labels;
mod legacy;
mod library;
mod project;
mod review;
mod segment;
mod source;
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
use library::{Library, LibraryFolder, LibraryFolders};
use segment::{SegmentError, SegmentMap, SegmentMapRequest, SegmentRequest, SegmentStatus, Snap};
use serde::{Deserialize, Serialize};
use tokio::{io::AsyncWriteExt, sync::Mutex};
use tokio_util::io::ReaderStream;
use tower_http::{CompressionLevel, compression::CompressionLayer, services::ServeDir};
use ts_rs::TS;
use workspace::{Import, Plot, PlotDetails, Workspaces};

struct App {
    workspaces: Workspaces,
    library: Arc<Library>,
    default_plot: Option<String>,
    /// The one plot kept in memory. Opening another plot replaces it.
    loaded: Mutex<Option<Arc<Plot>>>,
    /// The SNAP service, for the Segment tool.
    snap: Snap,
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
            EditError::Conflict(expected) => Self(
                StatusCode::CONFLICT,
                "Another tab or window changed this plot: an edit with this number is already stored."
                    .into(),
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

/// A plot in the list: a library file, or a workspace without one, such as an upload.
#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
struct PlotEntry {
    /// Library files: the key for `POST /api/library/open`. Other workspaces: the plot ID.
    key: String,
    library: bool,
    name: String,
    /// The collection's groups from the outside in, such as `["for-instance", "NIBIO"]`.
    groups: Vec<String>,
    /// The groups joined with " / ".
    collection: String,
    description: Option<String>,
    #[ts(type = "number")]
    point_count: u64,
    /// Unknown for workspaces outside the library.
    has_rgb: Option<bool>,
    instances: Option<bool>,
    workspace: Option<WorkspaceStatus>,
    /// Another library file with the same content. Both share one workspace.
    same_as: Option<String>,
    /// A library file with a `<name>.tutorial.json` next to it: the start screen offers it.
    tutorial: bool,
}

#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
struct WorkspaceStatus {
    id: String,
    edited: bool,
    /// Milliseconds since the Unix epoch.
    #[ts(type = "number")]
    updated_at: u64,
}

#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
struct PlotList {
    default_plot: Option<String>,
    entries: Vec<PlotEntry>,
    folders: Vec<LibraryFolder>,
    /// Fingerprints are still being computed, so some files don't show their workspace yet.
    indexing: bool,
}

/// The body of `POST /api/library/open`.
#[derive(Deserialize, TS)]
#[ts(export)]
struct OpenLibraryPlot {
    key: String,
}

/// Set when building the Windows release (`.github/workflows/release.yml`), which is started
/// with a double-click: the server then opens the viewer in the browser, and its window stays
/// open after an error so that it can be read.
pub const RELEASE: bool = option_env!("POINT_CLOUD_RELEASE").is_some();

/// The port without `POINT_CLOUD_PORT`, and how many after it are tried when it is taken.
const DEFAULT_PORT: u16 = 3000;
const FALLBACK_PORTS: u16 = 20;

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
    let path = PathBuf::from(std::env::var_os("POINT_CLOUD_DEFAULT_FILE")?);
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
        Ok((id, _)) => {
            if kind == Import::Cloud && !workspaces.has_labels(&id) {
                let stored = sidecar_labels(&path).and_then(|bytes| match bytes {
                    Some(bytes) => workspaces.open(&id)?.import_labels(&bytes).map(drop),
                    None => Ok(()),
                });
                if let Err(error) = stored {
                    eprintln!("Could not keep the labels file of {}: {error}", path.display());
                }
            }
            Some(id)
        }
        Err(error) => {
            eprintln!(
                "Could not import the default plot {}: {error}",
                path.display()
            );
            None
        }
    }
}

/// The `labels.json` written next to a LAS/LAZ file, if there is one.
fn sidecar_labels(path: &FilePath) -> Result<Option<Vec<u8>>, String> {
    let mut sidecar = path.as_os_str().to_owned();
    sidecar.push(labels::SIDECAR_SUFFIX);
    let sidecar = PathBuf::from(sidecar);
    match std::fs::metadata(&sidecar) {
        Ok(meta) if meta.len() > labels::MAX_BYTES as u64 => Err(format!(
            "{} is larger than {} KB.",
            sidecar.display(),
            labels::MAX_BYTES / 1024
        )),
        Ok(_) => std::fs::read(&sidecar).map(Some).map_err(|error| error.to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

/// Keeps a plot's labels file, if the import brought one.
async fn keep_labels(plot: &Arc<Plot>, labels: Option<Vec<u8>>) -> Result<(), ApiError> {
    let Some(bytes) = labels else {
        return Ok(());
    };
    let plot = Arc::clone(plot);
    blocking(move || plot.import_labels(&bytes).map(drop).map_err(ApiError::invalid)).await
}

fn main() -> std::process::ExitCode {
    let result = tokio::runtime::Runtime::new()
        .map_err(Box::from)
        .and_then(|runtime| runtime.block_on(run()));
    match result {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("Point Cloud Tool stopped: {error}");
            if RELEASE {
                eprintln!("Press Enter to close this window.");
                let _ = std::io::stdin().read_line(&mut String::new());
            }
            std::process::ExitCode::FAILURE
        }
    }
}

/// Binds `POINT_CLOUD_PORT`, else the default port or, when another program has it, one of
/// the next ports. `None` when the default port is this tool, already running.
async fn bind() -> Result<Option<tokio::net::TcpListener>, Box<dyn std::error::Error>> {
    if let Ok(value) = std::env::var("POINT_CLOUD_PORT") {
        let port = value.parse::<u16>()?;
        return Ok(Some(tokio::net::TcpListener::bind(("127.0.0.1", port)).await?));
    }
    let mut taken = None;
    for port in DEFAULT_PORT..DEFAULT_PORT + FALLBACK_PORTS {
        match tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
            Ok(listener) => return Ok(Some(listener)),
            Err(_) if port == DEFAULT_PORT && already_running(port).await => return Ok(None),
            Err(error) => taken = Some(error),
        }
    }
    Err(taken.expect("a port was tried").into())
}

/// Whether this tool answers at the port, so that a second start doesn't edit the same plots.
async fn already_running(port: u16) -> bool {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(5))
        .build()
        .expect("an HTTP client without TLS always builds");
    let reply = client
        .get(format!("http://127.0.0.1:{port}/api/plots"))
        .send()
        .await;
    let Ok(response) = reply else { return false };
    response.status().is_success()
        && response
            .headers()
            .get(header::CONTENT_TYPE)
            .is_some_and(|value| value.as_bytes().starts_with(b"application/json"))
}

/// Opens the viewer in the default browser, unless `POINT_CLOUD_BROWSER` is `off`.
fn open_browser(url: &str) {
    if std::env::var("POINT_CLOUD_BROWSER").is_ok_and(|value| value.eq_ignore_ascii_case("off")) {
        return;
    }
    let opened = if cfg!(windows) {
        std::process::Command::new("cmd")
            .args(["/C", "start", "", url])
            .spawn()
    } else if cfg!(target_os = "macos") {
        std::process::Command::new("open").arg(url).spawn()
    } else {
        std::process::Command::new("xdg-open").arg(url).spawn()
    };
    if let Err(error) = opened {
        eprintln!("Could not open the browser ({error}). Open {url} yourself.");
    }
}

async fn run() -> Result<(), Box<dyn std::error::Error>> {
    let Some(listener) = bind().await? else {
        let url = format!("http://127.0.0.1:{DEFAULT_PORT}");
        println!("Point Cloud Tool is already running at {url}");
        if RELEASE {
            open_browser(&url);
        }
        return Ok(());
    };
    let port = listener.local_addr()?.port();
    let workspaces = Workspaces::from_env()?;
    println!("Storing plots in {}", workspaces.root().display());
    // The library's configuration sits next to the plots folder.
    let mut library = Library::new(
        workspaces
            .root()
            .parent()
            .unwrap_or(workspaces.root())
            .to_path_buf(),
    );
    // The release ships example plots in a folder next to the executable.
    if let Some(samples) = std::env::current_exe()?
        .parent()
        .map(|directory| directory.join("samples"))
        .filter(|samples| samples.is_dir())
    {
        library = library.with_fixed(samples);
    }
    let library = Arc::new(library);
    let scan = Arc::clone(&library);
    tokio::task::spawn_blocking(move || scan.rescan()).await?;
    println!(
        "Library: {} files in {} folders",
        library.entries().len(),
        library.folders().len()
    );
    index_in_background(&library);
    let startup_library = Arc::clone(&library);
    let (workspaces, default_plot, loaded) = tokio::task::spawn_blocking(move || {
        let library = startup_library;
        let default_plot = import_default(&workspaces);
        // Load the default plot now so the first page load is fast.
        let loaded = default_plot
            .as_ref()
            .and_then(|id| match workspaces.open_with(id, &library.unassigned(id)) {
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

    // The Segment tool's status needs to know what came of starting SNAP, below.
    let snap = Snap::from_env(port);
    let api = Router::new()
        .route(
            "/api/plots",
            get(list_plots)
                .post(import_plot)
                .layer(DefaultBodyLimit::disable()),
        )
        .route("/api/plots/{id}", get(plot_details).delete(delete_plot))
        .route("/api/library/open", post(open_library_plot))
        .route("/api/library/folders", put(set_library_folders))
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
        .route(
            "/api/plots/{id}/area",
            get(get_area)
                .put(put_area)
                .delete(delete_area)
                .layer(DefaultBodyLimit::disable()),
        )
        .route("/api/plots/{id}/camera", put(put_camera))
        .route(
            "/api/plots/{id}/areas",
            get(list_saved_areas).post(save_area),
        )
        .route(
            "/api/plots/{id}/areas/{area}/done/{field}",
            put(mark_done).delete(unmark_done),
        )
        .route("/api/plots/{id}/fields/{field}/coverage", get(coverage))
        .route("/api/plots/{id}/fields/{field}/left", get(left))
        .route(
            "/api/plots/{id}/areas/{area}",
            get(get_saved_area)
                .put(replace_saved_area)
                .patch(rename_saved_area)
                .delete(delete_saved_area),
        )
        .route("/api/plots/{id}/commits/{commit}", get(commit_changes))
        .route("/api/plots/{id}/compact", post(compact_log))
        .route("/api/plots/{id}/segment", post(segment_object))
        .route("/api/plots/{id}/segment/map", post(segment_map))
        .route("/api/segment/status", get(segment_status))
        .route("/api/plots/{id}/export.laz", get(export_laz))
        .route("/api/plots/{id}/project.pctproject", get(export_project))
        .layer(
            CompressionLayer::new()
                .no_br()
                .quality(CompressionLevel::Fastest),
        )
        .with_state(Arc::new(App {
            workspaces,
            library,
            default_plot,
            loaded: Mutex::new(loaded),
            snap: snap.clone(),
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

    let url = format!("http://{}", listener.local_addr()?);
    println!("Point Cloud Tool is running at {url}");
    if RELEASE {
        println!("Keep this window open while you use it. Closing it stops the tool.");
        open_browser(&url);
    }
    let executable = std::env::current_exe()?;
    tokio::spawn(async move { segment::start_service(&snap, port, &executable).await });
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
    let plot = tokio::task::spawn_blocking(move || {
        let unassigned = state.library.unassigned(&id);
        state.workspaces.open_with(&id, &unassigned)
    })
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

/// Computes missing library fingerprints on a separate thread.
fn index_in_background(library: &Arc<Library>) {
    if library.indexing() {
        let library = Arc::clone(library);
        std::thread::spawn(move || library.index_pending());
    }
}

/// Plot details with the class names from the library's manifest.
fn details(app: &App, plot: &Plot, resumed: bool) -> PlotDetails {
    let mut details = plot.details(resumed);
    // The library's names win over those a project brought along.
    details
        .class_names
        .extend(app.library.class_names(&details.fingerprint));
    details.tutorial = app.library.tutorial(&details.fingerprint);
    details
}

#[derive(Deserialize)]
struct ListQuery {
    #[serde(default)]
    rescan: bool,
}

/// Library files, matched to their workspaces by fingerprint, then the other workspaces.
async fn list_plots(
    State(app): State<Arc<App>>,
    Query(query): Query<ListQuery>,
) -> Result<Response, ApiError> {
    let state = Arc::clone(&app);
    let (files, workspaces) = blocking(move || {
        if query.rescan {
            state.library.rescan();
        }
        Ok((state.library.entries(), state.workspaces.list()))
    })
    .await?;
    if query.rescan {
        index_in_background(&app.library);
    }
    let status = |plot: &workspace::PlotSummary| WorkspaceStatus {
        id: plot.id.clone(),
        edited: plot.edited,
        updated_at: plot.updated_at,
    };
    let by_id: std::collections::HashMap<_, _> = workspaces
        .iter()
        .map(|plot| (plot.id.as_str(), plot))
        .collect();
    let mut matched = std::collections::HashSet::new();
    let mut entries: Vec<PlotEntry> = files
        .iter()
        .map(|file| {
            let id = file.fingerprint.as_deref().map(workspace::plot_id);
            let workspace = id.as_deref().and_then(|id| by_id.get(id)).map(|plot| {
                matched.insert(plot.id.clone());
                status(plot)
            });
            // Identical files share one workspace, so say which file it also belongs to.
            let same_as = file.fingerprint.as_ref().and_then(|print| {
                files
                    .iter()
                    .find(|other| {
                        other.key != file.key && other.fingerprint.as_ref() == Some(print)
                    })
                    .map(|other| other.collection.clone() + " / " + &other.name)
            });
            PlotEntry {
                key: file.key.clone(),
                library: true,
                name: file.name.clone(),
                groups: file.groups.clone(),
                collection: file.collection.clone(),
                description: file.description.clone(),
                point_count: file.point_count,
                has_rgb: Some(file.has_rgb),
                instances: Some(file.instances),
                workspace,
                same_as,
                tutorial: file.has_tutorial(),
            }
        })
        .collect();
    entries.extend(
        workspaces
            .iter()
            .filter(|plot| !matched.contains(&plot.id))
            .map(|plot| PlotEntry {
                key: plot.id.clone(),
                library: false,
                name: plot.name.clone(),
                groups: vec!["Uploaded".into()],
                collection: "Uploaded".into(),
                description: None,
                point_count: plot.point_count as u64,
                has_rgb: None,
                instances: None,
                workspace: Some(status(plot)),
                same_as: None,
                tutorial: false,
            }),
    );
    Ok(no_store(Json(PlotList {
        default_plot: app.default_plot.clone(),
        entries,
        folders: app.library.folders(),
        indexing: app.library.indexing(),
    })))
}

/// Opens a library file: creates its workspace on first use, else resumes it.
async fn open_library_plot(
    State(app): State<Arc<App>>,
    Json(body): Json<OpenLibraryPlot>,
) -> Result<Response, ApiError> {
    let state = Arc::clone(&app);
    let (id, labels) = blocking(move || {
        let file = state
            .library
            .resolve(&body.key)
            .map_err(ApiError::invalid)?;
        let id = workspace::plot_id(file.fingerprint.as_deref().unwrap_or_default());
        let labels = if state.workspaces.has_labels(&id) {
            None
        } else {
            sidecar_labels(&file.path).map_err(ApiError::invalid)?
        };
        if !state.workspaces.exists(&id) {
            let name = file
                .path
                .file_name()
                .map_or_else(String::new, |name| name.to_string_lossy().into_owned());
            state
                .workspaces
                .import(&file.path, name, Import::Cloud)
                .map_err(ApiError::invalid)?;
        }
        Ok((id, labels))
    })
    .await?;
    let plot = plot(&app, &id).await?;
    keep_labels(&plot, labels).await?;
    Ok(no_store(Json(details(&app, &plot, false))))
}

async fn set_library_folders(
    State(app): State<Arc<App>>,
    Json(body): Json<LibraryFolders>,
) -> Result<StatusCode, ApiError> {
    let state = Arc::clone(&app);
    blocking(move || {
        state
            .library
            .set_folders(body.folders)
            .map_err(ApiError::invalid)
    })
    .await?;
    index_in_background(&app.library);
    Ok(StatusCode::NO_CONTENT)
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
    // The multipart stream hands out one part at a time.
    drop(file);
    // An optional `labels` part: where the file's labels came from (see `labels.rs`).
    let mut labels = None;
    if let Some(part) = form
        .next_field()
        .await
        .map_err(|error| ApiError::invalid(error.body_text()))?
    {
        if part.name() != Some("labels") {
            return Err(ApiError::invalid("Unknown part in the import request."));
        }
        if kind == Import::Project {
            return Err(ApiError::invalid(
                "A project file holds edited labels, so it takes no labels file.",
            ));
        }
        labels = Some(read_part(part, labels::MAX_BYTES).await?);
    }

    let state = Arc::clone(&app);
    let (id, resumed) = blocking(move || {
        state
            .workspaces
            .import(temp.path(), name, kind)
            .map_err(ApiError::invalid)
    })
    .await?;
    let plot = plot(&app, &id).await?;
    keep_labels(&plot, labels).await?;
    Ok(no_store(Json(details(&app, &plot, resumed))))
}

async fn plot_details(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let plot = plot(&app, &id).await?;
    Ok(no_store(Json(details(&app, &plot, false))))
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

#[derive(Deserialize)]
struct FreeLabelQuery {
    /// How many free labels to list, for an edit that makes several instances at once.
    count: Option<usize>,
}

/// The most labels one request for free labels lists.
const MAX_FREE_LABELS: usize = 256;

async fn free_label(
    State(app): State<Arc<App>>,
    Path((id, field)): Path<(String, usize)>,
    Query(query): Query<FreeLabelQuery>,
) -> Result<Response, ApiError> {
    let plot = plot(&app, &id).await?;
    let count = query.count.unwrap_or(1);
    if count > MAX_FREE_LABELS {
        return Err(ApiError::invalid(format!(
            "At most {MAX_FREE_LABELS} free labels can be asked for at once."
        )));
    }
    let labels = blocking(move || {
        plot.free_labels(field, count).ok_or_else(|| {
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

/// The largest operation JSON: a source with many steps, lasso corners and brush dabs.
const MAX_OP_BYTES: usize = 8 * 1024 * 1024;
/// The points part holds at most this many points per point of the plot: the
/// assignments' points, then the points the selection steps added and removed.
const MAX_POINT_COPIES: usize = 16;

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
                let data = read_part(part, MAX_OP_BYTES).await?;
                op = Some(
                    serde_json::from_slice::<EditOperation>(&data)
                        .map_err(|error| ApiError::invalid(format!("Invalid edit: {error}")))?,
                );
            }
            Some("points") => {
                // The assignments' points, then those of the selection steps.
                let limit = plot.cloud.meta.point_count.saturating_mul(4 * MAX_POINT_COPIES);
                let data = read_part(part, limit).await?;
                points = edits::decode_points(&data)?;
            }
            _ => return Err(ApiError::invalid("Unknown part in the edit request.")),
        }
    }
    let mut op = op.ok_or_else(|| ApiError::invalid("The edit is missing."))?;
    if let Some(problem) = source::fit_source(&mut op, &mut points, plot.cloud.meta.point_count) {
        eprintln!("Storing edit {} of plot {} without its source: {problem}", op.seq, plot.id);
    }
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
    let result = blocking(move || {
        plot.compactable().map_err(ApiError::invalid)?;
        plot.compact().map_err(ApiError::internal)
    })
    .await?;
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

/// The ranges of the points the viewer works on.
async fn get_area(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let plot = plot(&app, &id).await?;
    let ranges = plot
        .area()
        .ok_or_else(|| ApiError::missing("The viewer works on the whole plot."))?;
    Ok(binary(ranges, Cache::None))
}

async fn put_area(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<StatusCode, ApiError> {
    let plot = plot(&app, &id).await?;
    if body.len() > plot.cloud.meta.point_count.saturating_mul(8) {
        return Err(ApiError::invalid("The area is too large for this plot."));
    }
    blocking(move || {
        plot.set_area(Some(body.to_vec()))
            .map_err(ApiError::invalid)
    })
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn delete_area(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    let plot = plot(&app, &id).await?;
    blocking(move || plot.set_area(None).map_err(ApiError::internal)).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn put_camera(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<StatusCode, ApiError> {
    let plot = plot(&app, &id).await?;
    let camera = area::CameraView::decode(&body).map_err(ApiError::invalid)?;
    blocking(move || plot.set_camera(camera).map_err(ApiError::internal)).await?;
    Ok(StatusCode::NO_CONTENT)
}

impl From<workspace::AreaError> for ApiError {
    fn from(error: workspace::AreaError) -> Self {
        match error {
            workspace::AreaError::Missing(message) => Self(StatusCode::NOT_FOUND, message, None),
            workspace::AreaError::Conflict(message) => Self(StatusCode::CONFLICT, message, None),
            workspace::AreaError::Invalid(message) => Self::invalid(message),
            workspace::AreaError::Internal(message) => Self::internal(message),
        }
    }
}

/// Saves the current area under a name.
async fn save_area(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
    Json(request): Json<area::SaveArea>,
) -> Result<(StatusCode, Json<area::SavedArea>), ApiError> {
    let plot = plot(&app, &id).await?;
    let saved = blocking(move || plot.save_area(request, None).map_err(ApiError::from)).await?;
    Ok((StatusCode::CREATED, Json(saved)))
}

async fn list_saved_areas(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let plot = plot(&app, &id).await?;
    Ok(no_store(Json(plot.saved_areas())))
}

async fn mark_done(
    State(app): State<Arc<App>>,
    Path((id, area, field)): Path<(String, u32, usize)>,
) -> Result<Json<area::SavedArea>, ApiError> {
    let plot = plot(&app, &id).await?;
    let saved = blocking(move || plot.set_done(area, field, true).map_err(ApiError::from)).await?;
    Ok(Json(saved))
}

async fn unmark_done(
    State(app): State<Arc<App>>,
    Path((id, area, field)): Path<(String, u32, usize)>,
) -> Result<Json<area::SavedArea>, ApiError> {
    let plot = plot(&app, &id).await?;
    let saved = blocking(move || plot.set_done(area, field, false).map_err(ApiError::from)).await?;
    Ok(Json(saved))
}

/// How much of the plot the areas done for a field cover.
async fn coverage(
    State(app): State<Arc<App>>,
    Path((id, field)): Path<(String, usize)>,
) -> Result<Response, ApiError> {
    let plot = plot(&app, &id).await?;
    let coverage = blocking(move || plot.coverage(field).map_err(ApiError::from)).await?;
    Ok(no_store(Json(coverage)))
}

/// The points in no area done for a field, as ranges.
async fn left(
    State(app): State<Arc<App>>,
    Path((id, field)): Path<(String, usize)>,
) -> Result<Response, ApiError> {
    let plot = plot(&app, &id).await?;
    let ranges = blocking(move || plot.left(field).map_err(ApiError::from)).await?;
    Ok(binary(ranges, Cache::None))
}

/// The ranges of a saved area.
async fn get_saved_area(
    State(app): State<Arc<App>>,
    Path((id, area)): Path<(String, u32)>,
) -> Result<Response, ApiError> {
    let plot = plot(&app, &id).await?;
    let ranges = blocking(move || plot.saved_area(area).map_err(ApiError::from)).await?;
    Ok(binary(ranges, Cache::None))
}

/// Replaces a saved area's points, name, and camera with the current area.
async fn replace_saved_area(
    State(app): State<Arc<App>>,
    Path((id, area)): Path<(String, u32)>,
    Json(request): Json<area::SaveArea>,
) -> Result<Json<area::SavedArea>, ApiError> {
    let plot = plot(&app, &id).await?;
    let saved =
        blocking(move || plot.save_area(request, Some(area)).map_err(ApiError::from)).await?;
    Ok(Json(saved))
}

async fn rename_saved_area(
    State(app): State<Arc<App>>,
    Path((id, area)): Path<(String, u32)>,
    Json(request): Json<area::RenameArea>,
) -> Result<Json<area::SavedArea>, ApiError> {
    let plot = plot(&app, &id).await?;
    let saved = blocking(move || plot.rename_area(area, request).map_err(ApiError::from)).await?;
    Ok(Json(saved))
}

async fn delete_saved_area(
    State(app): State<Arc<App>>,
    Path((id, area)): Path<(String, u32)>,
) -> Result<StatusCode, ApiError> {
    let plot = plot(&app, &id).await?;
    blocking(move || plot.delete_saved_area(area).map_err(ApiError::from)).await?;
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
    let class_names = app.library.class_names(plot.fingerprint());
    let temp = blocking(move || {
        if project {
            plot.export_project(class_names)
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

async fn segment_status(State(app): State<Arc<App>>) -> Json<SegmentStatus> {
    Json(app.snap.status().await)
}

/// Starts preparing the plot for the Segment tool in the SNAP service unless it is already,
/// and answers the progress. The viewer asks when a plot opens and then until it is ready.
async fn segment_map(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
    Json(request): Json<SegmentMapRequest>,
) -> Result<Json<SegmentMap>, ApiError> {
    let plot = plot(&app, &id).await?;
    let map = app
        .snap
        .map(&plot_points(&plot), &request)
        .await
        .map_err(segment_error)?;
    Ok(Json(map))
}

fn plot_points(plot: &Plot) -> segment::PlotPoints<'_> {
    segment::PlotPoints {
        id: &plot.id,
        positions: &plot.cloud.positions,
        point_count: plot.cloud.meta.point_count,
    }
}

fn segment_error(error: SegmentError) -> ApiError {
    match error {
        SegmentError::Unavailable => ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            segment::NOT_RUNNING.into(),
            None,
        ),
        SegmentError::Invalid(message) => ApiError::invalid(message),
        SegmentError::Failed(message) => {
            eprintln!("Segment: {message}");
            ApiError(StatusCode::BAD_GATEWAY, message, None)
        }
    }
}

/// Segments the object under the clicks with SNAP. Answers its points as little-endian u32
/// indices, with the `SegmentInfo` as JSON in the `X-Segment-Info` header.
async fn segment_object(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
    Json(request): Json<SegmentRequest>,
) -> Result<Response, ApiError> {
    let plot = plot(&app, &id).await?;
    segment::validate(&request, plot.cloud.meta.point_count).map_err(ApiError::invalid)?;
    let (points, info) = app
        .snap
        .segment(&plot_points(&plot), &request)
        .await
        .map_err(segment_error)?;
    let info = serde_json::to_string(&info).map_err(ApiError::internal)?;
    let mut response = binary(points, Cache::None);
    response.headers_mut().insert(
        "x-segment-info",
        HeaderValue::from_str(&info).map_err(ApiError::internal)?,
    );
    Ok(response)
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
