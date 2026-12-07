//! The Segment tool's link to the SNAP service (`sam/service.py`), a separate Python process
//! that runs the model on the GPU. The browser only talks to this server.

use std::time::Duration;

use axum::body::Bytes;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// At most this many clicks on one object.
pub const MAX_CLICKS: usize = 64;

/// How SNAP normalises a cloud, matching what it was trained on.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, TS)]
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

/// The tile around the clicks that the model saw.
#[derive(Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SegmentTile {
    /// Side of the square tile in metres.
    pub side: f64,
    /// Grid cells, the points the model works on.
    pub cells: u32,
    pub points: u32,
    /// The box the tile's points fill, in the coordinates of `positions`: the square clipped
    /// to the points, over their full height.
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
    pub tile: SegmentTile,
    /// Seconds spent preparing a new tile, if this request needed one.
    pub prepared_seconds: Option<f64>,
    pub segment_seconds: f64,
}

/// The answer of `GET /api/segment/status`.
#[derive(Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SegmentStatus {
    pub available: bool,
    /// The GPU the service runs on.
    pub device: Option<String>,
    /// Why the service can't be used.
    pub error: Option<String>,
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
    "The SNAP service isn't running. Start it with scripts/t3-dev.ps1 sam (see sam/README.md).";

/// What the service needs to know about a plot.
pub struct PlotPoints<'a> {
    /// The plot ID; the service keeps the positions under it.
    pub id: &'a str,
    /// `f32` x, y, z per point, as `GET /api/plots/{id}/positions` sends them.
    pub positions: &'a Bytes,
    pub point_count: usize,
}

pub struct Snap {
    client: reqwest::Client,
    base: String,
}

impl Snap {
    /// POINT_CLOUD_SAM_URL, else 127.0.0.1 at POINT_CLOUD_SAM_PORT, else POINT_CLOUD_PORT + 100,
    /// the same default as the service.
    pub fn from_env(server_port: u16) -> Self {
        let base = std::env::var("POINT_CLOUD_SAM_URL").unwrap_or_else(|_| {
            let port = std::env::var("POINT_CLOUD_SAM_PORT")
                .ok()
                .and_then(|value| value.parse::<u16>().ok())
                .unwrap_or(server_port.saturating_add(100));
            format!("http://127.0.0.1:{port}")
        });
        Self::new(&base)
    }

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
        }
    }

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
        match reply {
            Ok(response) if response.status().is_success() => {
                match read_json::<Reply>(response).await {
                    Ok(reply) => SegmentStatus {
                        available: true,
                        device: Some(reply.device),
                        error: None,
                    },
                    Err(error) => unavailable(format!("The SNAP service answered oddly: {error}")),
                }
            }
            Ok(response) => {
                unavailable(format!("The SNAP service answered {}.", response.status()))
            }
            Err(_) => unavailable(NOT_RUNNING.into()),
        }
    }

    /// The object's points as little-endian u32 indices, and the info for the response header.
    pub async fn segment(
        &self,
        plot: &PlotPoints<'_>,
        request: &SegmentRequest,
    ) -> Result<(Bytes, SegmentInfo), SegmentError> {
        let body =
            serde_json::to_vec(request).map_err(|error| SegmentError::Failed(error.to_string()))?;
        let url = format!("{}/clouds/{}/segment", self.base, plot.id);
        let mut response = self.post(&url, body.clone()).await?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            // The service doesn't have this plot yet, or has dropped it: send its positions.
            self.preload(plot).await?;
            response = self.post(&url, body).await?;
        }
        let status = response.status();
        if status == reqwest::StatusCode::BAD_REQUEST {
            return Err(SegmentError::Invalid(error_text(response).await));
        }
        if !status.is_success() {
            return Err(SegmentError::Failed(error_text(response).await));
        }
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

    /// Sends a plot's positions to the service ahead of the first click, if it is running.
    pub async fn preload(&self, plot: &PlotPoints<'_>) -> Result<(), SegmentError> {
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

    async fn post(&self, url: &str, body: Vec<u8>) -> Result<reqwest::Response, SegmentError> {
        self.client
            .post(url)
            .header("content-type", "application/json")
            .body(body)
            .send()
            .await
            .map_err(connection)
    }
}

async fn read_json<T: serde::de::DeserializeOwned>(
    response: reqwest::Response,
) -> Result<T, String> {
    let bytes = response.bytes().await.map_err(|error| error.to_string())?;
    serde_json::from_slice(&bytes).map_err(|error| error.to_string())
}

fn unavailable(error: String) -> SegmentStatus {
    SegmentStatus {
        available: false,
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
        routing::{post, put},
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
                            r#"{{"score": 0.9, "points": {}, "clicks": {}, "tile": {{"side": 10.0, "cells": 3, "points": 4, "min": [0, 0, 0], "max": [1, 1, 1]}}, "preparedSeconds": null, "segmentSeconds": 0.01}}"#,
                            fake.answer.len(),
                            request.clicks.len()
                        );
                        ([("x-snap", info)], points).into_response()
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
        assert!(!missing.status().await.available);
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
            r#"{"score": 0.959, "points": 4178, "clicks": 1, "tile": {"side": 100.0, "cells": 841763, "points": 5227305, "min": [-20, -20, -3], "max": [20, 20, 12]}, "preparedSeconds": null, "segmentSeconds": 0.114}"#,
        )
        .unwrap();
        assert_eq!(info.points, 4178);
        assert!(info.prepared_seconds.is_none());
    }
}
