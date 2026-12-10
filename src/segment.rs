//! The Segment tool's link to the SNAP service (`sam/service.py`), a separate Python process
//! that runs the model on the GPU. The browser only talks to this server.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Bytes;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// At most this many clicks on one object.
pub const MAX_CLICKS: usize = 64;

/// How SNAP normalises a cloud, matching what it was trained on.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub enum SegmentDomain {
    /// Street and terrain scans: mobile, terrestrial, or drone lidar seen from the ground (5 cm grid).
    #[default]
    Outdoor,
    /// Rooms and buildings (2 cm grid).
    Indoor,
    /// Airborne scans of large areas (33 cm grid).
    Aerial,
}

/// The body of `POST /api/plots/{id}/segment`.
#[derive(Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SegmentRequest {
    /// Point indices clicked on the object, in order. All are positive clicks.
    pub clicks: Vec<u32>,
    #[serde(default)]
    pub domain: SegmentDomain,
}

/// The window around the clicks that the model looked at: the part of the prepared plot it
/// moved to the GPU for this object.
#[derive(Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SegmentWindow {
    /// Side of the square window in metres.
    pub side: f64,
    /// Grid cells, the points the model works on.
    pub cells: u32,
    pub points: u32,
    /// The box the window's points fill, in the coordinates of `positions`.
    pub min: [f64; 3],
    pub max: [f64; 3],
}

/// What the `X-Segment-Info` header of a segment response holds, as JSON.
#[derive(Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SegmentInfo {
    /// The model's estimate of the mask's IoU, from 0 to 1.
    pub score: f64,
    pub points: u32,
    pub clicks: u32,
    pub window: SegmentWindow,
    /// Seconds spent opening a new window, including waiting for its part of the plot to be
    /// prepared, if this request needed one.
    pub wait_seconds: Option<f64>,
    pub segment_seconds: f64,
    /// The checkpoint that computed the mask; services from before it was reported leave it out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<SegmentModel>,
}

/// A model checkpoint: its file name and the SHA-256 of its bytes, as lowercase hex.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SegmentModel {
    pub file: String,
    pub sha256: String,
}

/// The body of `POST /api/plots/{id}/segment/map`.
#[derive(Deserialize, Serialize, TS)]
#[ts(export)]
pub struct SegmentMapRequest {
    #[serde(default)]
    pub domain: SegmentDomain,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum SegmentMapState {
    /// Thinning the plot and planning its tiles.
    Planning,
    Building,
    Ready,
    Failed,
}

/// A tile of the prepared plot: the part whose features it gives.
#[derive(Deserialize, Serialize, TS)]
#[ts(export)]
pub struct SegmentMapTile {
    /// In the coordinates of `positions`.
    pub min: [f64; 3],
    pub max: [f64; 3],
    pub done: bool,
}

/// How far the SNAP service has prepared a plot: it runs the model's backbone over the whole
/// plot in the background, tile by tile, so clicks only need the small decoder.
#[derive(Deserialize, Serialize, TS)]
#[ts(export)]
pub struct SegmentMap {
    pub domain: SegmentDomain,
    pub state: SegmentMapState,
    /// Tiles done, of `total`.
    pub done: u32,
    pub total: u32,
    /// Why preparing failed. A click tries again.
    pub error: Option<String>,
    /// Seconds since preparing started, or how long it took.
    pub seconds: f64,
    pub tiles: Vec<SegmentMapTile>,
}

/// Whether the Segment tool can be used.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum SegmentServiceState {
    /// No service answers, and none is on its way: `error` says why.
    Off,
    /// The server started the service, which loads the model before it answers.
    Starting,
    /// The service answers.
    Ready,
}

/// The answer of `GET /api/segment/status`.
#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SegmentStatus {
    pub state: SegmentServiceState,
    /// The GPU the service runs on.
    pub device: Option<String>,
    /// Why the service can't be used, when it is off.
    pub error: Option<String>,
}

/// What the server did about the service, which tells a service on its way from one that won't come.
#[derive(Clone, Debug)]
enum Launch {
    /// The server is checking whether a service already runs, before it starts one.
    Checking,
    /// The server started the service.
    Started,
    /// Another service is used: POINT_CLOUD_SAM_URL, or one that already answered at the port.
    External,
    /// There is no service; the reason.
    Off(String),
}

pub enum SegmentError {
    /// The service isn't running.
    Unavailable,
    /// The request was wrong, such as clicks too far apart.
    Invalid(String),
    /// The service failed.
    Failed(String),
}

pub const NOT_RUNNING: &str =
    "The SNAP service doesn't answer. It may have stopped: see the server's window.";

/// Why the Segment tool is off when `sam/` isn't set up.
fn not_set_up() -> String {
    if crate::RELEASE {
        "Segment doesn't work on this computer: it needs the SNAP service, which needs an NVIDIA GPU. See README.txt next to the program.".into()
    } else {
        "Segment needs the SNAP service, which isn't set up here. It needs an NVIDIA GPU; sam/README.md says how to set it up.".into()
    }
}

/// What the service needs to know about a plot.
pub struct PlotPoints<'a> {
    /// The plot ID; the service keeps the positions under it.
    pub id: &'a str,
    /// `f32` x, y, z per point, as `GET /api/plots/{id}/positions` sends them.
    pub positions: &'a Bytes,
    pub point_count: usize,
}

/// The link to the SNAP service. Clones share what the server knows about starting it.
#[derive(Clone)]
pub struct Snap {
    client: reqwest::Client,
    base: String,
    launch: Arc<Mutex<Launch>>,
}

impl Snap {
    /// POINT_CLOUD_SAM_URL, else 127.0.0.1 at POINT_CLOUD_SAM_PORT, else POINT_CLOUD_PORT + 100,
    /// the same default as the service.
    /// Until `start_service` has run, the service counts as starting.
    pub fn from_env(server_port: u16) -> Self {
        let base = std::env::var("POINT_CLOUD_SAM_URL")
            .unwrap_or_else(|_| format!("http://127.0.0.1:{}", service_port(server_port)));
        let snap = Self::new(&base);
        if std::env::var_os("POINT_CLOUD_SAM_URL").is_none() {
            snap.set_launch(Launch::Checking);
        }
        snap
    }

    /// A link to a service that someone else runs.
    pub fn new(base: &str) -> Self {
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(2))
            // Preparing a large tile can take a while when the GPU is busy.
            .timeout(Duration::from_secs(180))
            .build()
            .expect("an HTTP client without TLS always builds");
        Self {
            client,
            base: base.trim_end_matches('/').to_owned(),
            launch: Arc::new(Mutex::new(Launch::External)),
        }
    }

    fn set_launch(&self, launch: Launch) {
        *self.launch.lock().expect("launch lock") = launch;
    }

    fn launch(&self) -> Launch {
        self.launch.lock().expect("launch lock").clone()
    }

    /// Ready when the service answers; otherwise starting while the server's own service loads,
    /// and off when none is on its way.
    pub async fn status(&self) -> SegmentStatus {
        #[derive(Deserialize)]
        struct Reply {
            device: String,
        }
        let reply = self
            .client
            .get(format!("{}/status", self.base))
            .timeout(Duration::from_secs(3))
            .send()
            .await;
        let silent = match reply {
            Ok(response) if response.status().is_success() => {
                return match read_json::<Reply>(response).await {
                    Ok(reply) => SegmentStatus {
                        state: SegmentServiceState::Ready,
                        device: Some(reply.device),
                        error: None,
                    },
                    Err(error) => off(format!("The SNAP service answered oddly: {error}")),
                };
            }
            Ok(response) => format!("The SNAP service answered {}.", response.status()),
            Err(_) => format!("The SNAP service at {} doesn't answer.", self.base),
        };
        match self.launch() {
            Launch::Checking | Launch::Started => SegmentStatus {
                state: SegmentServiceState::Starting,
                device: None,
                error: None,
            },
            Launch::External => off(silent),
            Launch::Off(reason) => off(reason),
        }
    }

    /// The object's points as little-endian u32 indices, and the info for the response header.
    pub async fn segment(
        &self,
        plot: &PlotPoints<'_>,
        request: &SegmentRequest,
    ) -> Result<(Bytes, SegmentInfo), SegmentError> {
        let response = self.post(plot, "segment", request).await?;
        let info = response
            .headers()
            .get("x-snap")
            .and_then(|value| serde_json::from_slice::<SegmentInfo>(value.as_bytes()).ok())
            .ok_or_else(|| SegmentError::Failed("The SNAP service sent no result info.".into()))?;
        let points = response.bytes().await.map_err(connection)?;
        let count = plot.point_count;
        if points.len() % 4 != 0
            || points
                .as_chunks::<4>()
                .0
                .iter()
                .any(|&bytes| u32::from_le_bytes(bytes) as usize >= count)
        {
            return Err(SegmentError::Failed(
                "The SNAP service returned points the plot doesn't have.".into(),
            ));
        }
        Ok((points, info))
    }

    /// Starts preparing the plot for the scan type unless the service is already, and returns
    /// its progress.
    pub async fn map(
        &self,
        plot: &PlotPoints<'_>,
        request: &SegmentMapRequest,
    ) -> Result<SegmentMap, SegmentError> {
        let response = self.post(plot, "map", request).await?;
        read_json(response).await.map_err(|error| {
            SegmentError::Failed(format!("The SNAP service answered oddly: {error}"))
        })
    }

    /// Sends a plot's positions to the service; it then holds this plot instead of the last.
    async fn upload(&self, plot: &PlotPoints<'_>) -> Result<(), SegmentError> {
        let upload = self
            .client
            .put(format!("{}/clouds/{}", self.base, plot.id))
            .header("content-type", "application/octet-stream")
            .body(plot.positions.clone())
            .send()
            .await
            .map_err(connection)?;
        if !upload.status().is_success() {
            return Err(SegmentError::Failed(error_text(upload).await));
        }
        Ok(())
    }

    /// Posts `request` to `/clouds/{id}/{path}`, sending the plot's positions first when the
    /// service doesn't have them. Errors become `SegmentError`s.
    async fn post(
        &self,
        plot: &PlotPoints<'_>,
        path: &str,
        request: &impl Serialize,
    ) -> Result<reqwest::Response, SegmentError> {
        let body =
            serde_json::to_vec(request).map_err(|error| SegmentError::Failed(error.to_string()))?;
        let url = format!("{}/clouds/{}/{path}", self.base, plot.id);
        let send = |body: Vec<u8>| {
            self.client
                .post(&url)
                .header("content-type", "application/json")
                .body(body)
                .send()
        };
        let mut response = send(body.clone()).await.map_err(connection)?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            // The service doesn't have this plot yet, or holds another one now: send its positions.
            self.upload(plot).await?;
            response = send(body).await.map_err(connection)?;
        }
        let status = response.status();
        // Wrong clicks, or another plot or scan type took this one's place meanwhile.
        if status == reqwest::StatusCode::BAD_REQUEST || status == reqwest::StatusCode::CONFLICT {
            return Err(SegmentError::Invalid(error_text(response).await));
        }
        if !status.is_success() {
            return Err(SegmentError::Failed(error_text(response).await));
        }
        Ok(response)
    }
}

/// The port of this server's own SNAP service: POINT_CLOUD_SAM_PORT, else the server's + 100.
fn service_port(server_port: u16) -> u16 {
    std::env::var("POINT_CLOUD_SAM_PORT")
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(server_port.saturating_add(100))
}

/// Starts the SNAP service (`sam/service.py`) next to the server, so the Segment tool works
/// without starting it by hand, and tells `snap` what came of it. Nothing starts when
/// POINT_CLOUD_SAM is `off`, when POINT_CLOUD_SAM_URL names another service, when one already
/// answers at its port, or when `sam/` isn't set up. The service stops with the server: it
/// watches the server's process and exits when it ends, however it ends, even when it is killed.
pub async fn start_service(snap: &Snap, server_port: u16, executable: &Path) {
    if std::env::var_os("POINT_CLOUD_SAM_URL").is_some() {
        return;
    }
    if std::env::var("POINT_CLOUD_SAM").is_ok_and(|value| value.eq_ignore_ascii_case("off")) {
        snap.set_launch(Launch::Off(
            "Segment is off, because POINT_CLOUD_SAM is set to off.".into(),
        ));
        return;
    }
    let port = service_port(server_port);
    if snap.status().await.state == SegmentServiceState::Ready {
        println!("SNAP: using the service already running at port {port}");
        snap.set_launch(Launch::External);
        return;
    }
    let Some((directory, python)) = service_dir(executable) else {
        println!("SNAP: not set up, so the Segment tool is off (see sam/README.md)");
        snap.set_launch(Launch::Off(not_set_up()));
        return;
    };
    let spawned = tokio::process::Command::new(&python)
        .arg("service.py")
        .arg("--port")
        .arg(port.to_string())
        .arg("--parent")
        .arg(std::process::id().to_string())
        .current_dir(&directory)
        // Deprecation warnings from SNAP's dependencies are noise here.
        .env("PYTHONWARNINGS", "ignore")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn();
    let mut child = match spawned {
        Ok(child) => child,
        Err(error) => {
            eprintln!("SNAP: could not start {}: {error}", python.display());
            snap.set_launch(Launch::Off(format!(
                "The SNAP service could not start: {error}"
            )));
            return;
        }
    };
    println!("SNAP: starting the service at port {port}");
    snap.set_launch(Launch::Started);
    if let Some(output) = child.stdout.take() {
        tokio::spawn(forward(output));
    }
    if let Some(output) = child.stderr.take() {
        tokio::spawn(forward(output));
    }
    // The task owns the process, so it is also killed when the server exits normally.
    let snap = snap.clone();
    tokio::spawn(async move {
        match child.wait().await {
            Ok(status) => eprintln!("SNAP: the service stopped ({status})"),
            Err(error) => eprintln!("SNAP: lost the service: {error}"),
        }
        snap.set_launch(Launch::Off(
            "The SNAP service stopped; the server's window shows why. Restart the tool to try again.".into(),
        ));
    });
}

/// `sam/` with its virtual environment's Python, next to the server or in the source checkout.
fn service_dir(executable: &Path) -> Option<(PathBuf, PathBuf)> {
    let python = if cfg!(windows) {
        ".venv/Scripts/python.exe"
    } else {
        ".venv/bin/python"
    };
    executable
        .ancestors()
        .skip(1)
        .chain(std::iter::once(Path::new(env!("CARGO_MANIFEST_DIR"))))
        .map(|directory| directory.join("sam"))
        .find(|sam| sam.join("service.py").is_file() && sam.join(python).is_file())
        .map(|sam| {
            let python = sam.join(python);
            (sam, python)
        })
}

/// Prints the service's output in the server's console.
async fn forward(output: impl tokio::io::AsyncRead + Unpin) {
    use tokio::io::AsyncBufReadExt;
    let mut lines = tokio::io::BufReader::new(output).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        println!("SNAP: {line}");
    }
}

async fn read_json<T: serde::de::DeserializeOwned>(
    response: reqwest::Response,
) -> Result<T, String> {
    let bytes = response.bytes().await.map_err(|error| error.to_string())?;
    serde_json::from_slice(&bytes).map_err(|error| error.to_string())
}

fn off(error: String) -> SegmentStatus {
    SegmentStatus {
        state: SegmentServiceState::Off,
        device: None,
        error: Some(error),
    }
}

fn connection(error: reqwest::Error) -> SegmentError {
    if error.is_connect() {
        SegmentError::Unavailable
    } else if error.is_timeout() {
        SegmentError::Failed("The SNAP service took too long to answer.".into())
    } else {
        SegmentError::Failed(format!("The SNAP service failed: {error}"))
    }
}

async fn error_text(response: reqwest::Response) -> String {
    #[derive(Deserialize)]
    struct Body {
        error: String,
    }
    let status = response.status();
    match read_json::<Body>(response).await {
        Ok(body) => body.error,
        Err(_) => format!("The SNAP service answered {status}."),
    }
}

/// Checks a request before it goes to the service.
pub fn validate(request: &SegmentRequest, point_count: usize) -> Result<(), String> {
    if request.clicks.is_empty() {
        return Err("Click at least one point.".into());
    }
    if request.clicks.len() > MAX_CLICKS {
        return Err(format!("At most {MAX_CLICKS} clicks per object."));
    }
    if request
        .clicks
        .iter()
        .any(|&point| point as usize >= point_count)
    {
        return Err("A click is not a point of this plot.".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        Router,
        extract::{Path, State},
        http::StatusCode,
        response::IntoResponse,
        routing::{get, post, put},
    };
    use std::sync::{Arc, Mutex};

    /// A stand-in for `sam/service.py`: it segments the points with indices in `answer`.
    #[derive(Default)]
    struct Fake {
        uploads: Vec<(String, usize)>,
        answer: Vec<u32>,
    }

    async fn fake_service(fake: Arc<Mutex<Fake>>) -> String {
        let app = Router::new()
            .route(
                "/status",
                get(|| async { ([("content-type", "application/json")], r#"{"device": "Fake GPU"}"#) }),
            )
            .route(
                "/clouds/{id}",
                put(
                    |State(fake): State<Arc<Mutex<Fake>>>, Path(id): Path<String>, body: Bytes| async move {
                        fake.lock().unwrap().uploads.push((id, body.len()));
                        StatusCode::NO_CONTENT
                    },
                ),
            )
            .route(
                "/clouds/{id}/segment",
                post(
                    |State(fake): State<Arc<Mutex<Fake>>>, Path(id): Path<String>, body: Bytes| async move {
                        let request: SegmentRequest = serde_json::from_slice(&body).unwrap();
                        let fake = fake.lock().unwrap();
                        if !fake.uploads.iter().any(|(uploaded, _)| *uploaded == id) {
                            return (StatusCode::NOT_FOUND, r#"{"error": "Unknown cloud."}"#).into_response();
                        }
                        if request.clicks.len() > 2 {
                            return (StatusCode::BAD_REQUEST, r#"{"error": "The clicks are too far apart."}"#)
                                .into_response();
                        }
                        let points: Vec<u8> = fake.answer.iter().flat_map(|point| point.to_le_bytes()).collect();
                        let info = format!(
                            r#"{{"score": 0.9, "points": {}, "clicks": {}, "window": {{"side": 10.0, "cells": 3, "points": 4, "min": [0, 0, 0], "max": [1, 1, 1]}}, "waitSeconds": null, "segmentSeconds": 0.01}}"#,
                            fake.answer.len(),
                            request.clicks.len()
                        );
                        ([("x-snap", info)], points).into_response()
                    },
                ),
            )
            .route(
                "/clouds/{id}/map",
                post(
                    |State(fake): State<Arc<Mutex<Fake>>>, Path(id): Path<String>| async move {
                        if !fake.lock().unwrap().uploads.iter().any(|(uploaded, _)| *uploaded == id) {
                            return (StatusCode::NOT_FOUND, r#"{"error": "Unknown cloud."}"#).into_response();
                        }
                        (
                            [("content-type", "application/json")],
                            r#"{"domain": "Outdoor", "state": "building", "done": 1, "total": 2, "error": null, "seconds": 1.5,
                                "tiles": [{"min": [0, 0, 0], "max": [1, 1, 1], "done": true}, {"min": [1, 0, 0], "max": [2, 1, 1], "done": false}]}"#,
                        )
                            .into_response()
                    },
                ),
            )
            .with_state(fake);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        format!("http://{address}")
    }

    fn points(bytes: &Bytes) -> Vec<u32> {
        bytes
            .as_chunks::<4>()
            .0
            .iter()
            .map(|&chunk| u32::from_le_bytes(chunk))
            .collect()
    }

    #[tokio::test]
    async fn sends_the_positions_once_then_segments() {
        let fake = Arc::new(Mutex::new(Fake {
            answer: vec![0, 2],
            ..Fake::default()
        }));
        let snap = Snap::new(&fake_service(Arc::clone(&fake)).await);
        let positions = Bytes::from(vec![0; 4 * 12]);
        let plot = PlotPoints {
            id: "abc",
            positions: &positions,
            point_count: 4,
        };
        let request = SegmentRequest {
            clicks: vec![0],
            domain: SegmentDomain::Outdoor,
        };
        for _ in 0..2 {
            let (bytes, info) = snap.segment(&plot, &request).await.ok().unwrap();
            assert_eq!(points(&bytes), [0, 2]);
            assert_eq!(info.points, 2);
        }
        assert_eq!(fake.lock().unwrap().uploads, [("abc".to_owned(), 48)]);
    }

    #[tokio::test]
    async fn starts_preparing_a_plot_and_reads_the_progress() {
        let fake = Arc::new(Mutex::new(Fake::default()));
        let snap = Snap::new(&fake_service(Arc::clone(&fake)).await);
        let positions = Bytes::from(vec![0; 4 * 12]);
        let plot = PlotPoints {
            id: "abc",
            positions: &positions,
            point_count: 4,
        };
        let request = SegmentMapRequest {
            domain: SegmentDomain::Outdoor,
        };
        for _ in 0..2 {
            let map = snap.map(&plot, &request).await.ok().unwrap();
            assert_eq!(map.state, SegmentMapState::Building);
            assert_eq!((map.done, map.total, map.tiles.len()), (1, 2, 2));
        }
        // The positions went once, when the service didn't know the plot.
        assert_eq!(fake.lock().unwrap().uploads, [("abc".to_owned(), 48)]);
    }

    #[tokio::test]
    async fn reports_bad_clicks_bad_answers_and_a_missing_service() {
        let fake = Arc::new(Mutex::new(Fake {
            answer: vec![7],
            ..Fake::default()
        }));
        let snap = Snap::new(&fake_service(Arc::clone(&fake)).await);
        let positions = Bytes::from(vec![0; 4 * 12]);
        let plot = PlotPoints {
            id: "abc",
            positions: &positions,
            point_count: 4,
        };
        let request = |clicks: Vec<u32>| SegmentRequest {
            clicks,
            domain: SegmentDomain::Outdoor,
        };
        // The fake answers point 7, which a 4-point plot doesn't have.
        assert!(matches!(
            snap.segment(&plot, &request(vec![0])).await,
            Err(SegmentError::Failed(_))
        ));
        assert!(matches!(
            snap.segment(&plot, &request(vec![0, 1, 2])).await,
            Err(SegmentError::Invalid(message)) if message.contains("too far apart")
        ));
        // Nothing listens on port 9 of localhost.
        let missing = Snap::new("http://127.0.0.1:9");
        assert!(matches!(
            missing.segment(&plot, &request(vec![0])).await,
            Err(SegmentError::Unavailable)
        ));
        let status = missing.status().await;
        assert_eq!(status.state, SegmentServiceState::Off);
        assert!(status.error.unwrap().contains("doesn't answer"));
    }

    #[tokio::test]
    async fn tells_a_service_on_its_way_from_one_that_is_off() {
        // Nothing listens on port 9 of localhost.
        let snap = Snap::new("http://127.0.0.1:9");
        for launch in [Launch::Checking, Launch::Started] {
            snap.set_launch(launch);
            let status = snap.status().await;
            assert_eq!((status.state, status.error), (SegmentServiceState::Starting, None));
        }
        // Clones share what the server knows, as the server's handlers and the starter do.
        snap.clone().set_launch(Launch::Off("Not set up.".into()));
        let status = snap.status().await;
        assert_eq!(status.state, SegmentServiceState::Off);
        assert_eq!(status.error.as_deref(), Some("Not set up."));

        // A service that answers is ready, whatever the server did about it.
        let fake = Snap::new(&fake_service(Arc::default()).await);
        fake.set_launch(Launch::Off("Not set up.".into()));
        let status = fake.status().await;
        assert_eq!(status.state, SegmentServiceState::Ready);
        assert_eq!(status.device.as_deref(), Some("Fake GPU"));
    }

    #[test]
    fn validates_clicks() {
        let request = |clicks: Vec<u32>| SegmentRequest {
            clicks,
            domain: SegmentDomain::Outdoor,
        };
        assert!(validate(&request(vec![0, 9]), 10).is_ok());
        assert!(validate(&request(vec![]), 10).is_err());
        assert!(validate(&request(vec![10]), 10).is_err());
        assert!(validate(&request(vec![0; MAX_CLICKS + 1]), 10).is_err());
    }

    #[test]
    fn reads_the_service_info() {
        let info: SegmentInfo = serde_json::from_str(
            r#"{"score": 0.959, "points": 4178, "clicks": 1, "window": {"side": 100.0, "cells": 841763, "points": 5227305, "min": [-20, -20, -3], "max": [20, 20, 12]}, "waitSeconds": null, "segmentSeconds": 0.114}"#,
        )
        .unwrap();
        assert_eq!(info.points, 4178);
        assert!(info.wait_seconds.is_none());
    }
}
