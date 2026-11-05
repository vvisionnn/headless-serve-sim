//! The helper's HTTP + WebSocket surface, matching the simulator helper's
//! contract so the server and viewers treat both the same way.

use std::{convert::Infallible, sync::Arc, sync::atomic::Ordering::Relaxed};

use axum::{
    Json, Router,
    body::Body,
    extract::{
        Query, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::{mpsc, watch};

use crate::{
    ax::{self, InputClock},
    geometry::Rotation,
    hub::Hub,
    protocol::{self, Input},
    video::{Stats, StreamInfo},
};

/// Server → viewer screen-config push, same tag as the simulator helper.
const WS_CONFIG: u8 = 0x82;

#[derive(Clone)]
pub struct AppState {
    pub udid: String,
    pub wired: bool,
    pub hub: Hub,
    pub inputs: mpsc::UnboundedSender<Input>,
    pub info: watch::Receiver<StreamInfo>,
    pub rotation: watch::Receiver<Rotation>,
    /// The interface orientation, in the simulator config's names.
    pub interface: watch::Receiver<&'static str>,
    pub hid_ready: watch::Receiver<bool>,
    pub stats: Arc<Stats>,
    pub ax: mpsc::UnboundedSender<ax::Query>,
    pub screenshots: mpsc::UnboundedSender<crate::screenshot::Request>,
    pub recording: Arc<tokio::sync::Mutex<Option<crate::record::Recording>>>,
    pub input_clock: Arc<InputClock>,
    /// Any use of the device (input, a tree, a screenshot).
    pub activity: Arc<InputClock>,
    /// Interface orientations to turn the device to.
    pub turns: mpsc::UnboundedSender<crate::protocol::Orientation>,
}

/// How long `/ax` waits for a fresh tree when the caller gives no bound.
const AX_DEFAULT_TIMEOUT_MS: u64 = 3000;

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/stream.avcc", get(stream))
        .route("/ws", get(ws))
        .route("/config", get(config))
        .route("/health", get(health))
        .route("/stream-metrics", get(metrics))
        .route("/ax", get(accessibility))
        .route("/screenshot", get(screenshot))
        .route("/record/start", get(record_start))
        .route("/record/stop", get(record_stop))
        .layer(axum::middleware::map_response(cors))
        .with_state(state)
}

async fn cors(mut res: Response) -> Response {
    let h = res.headers_mut();
    h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache, no-store"));
    res
}

fn config_json(s: &AppState) -> Value {
    let info = s.info.borrow().clone();
    let rot = *s.rotation.borrow();
    let orientation = *s.interface.borrow();
    json!({
        "width": info.width,
        "height": info.height,
        "orientation": orientation,
        "interfaceOrientation": orientation,
        "contentRotation": rot.degrees(),
        "codec": info.codec,
        "physical": true,
    })
}

async fn config(State(s): State<AppState>) -> Json<Value> {
    Json(config_json(&s))
}

async fn health(State(s): State<AppState>) -> Json<Value> {
    Json(json!({
        "status": "ok",
        "device": s.udid,
        "transport": if s.wired { "usb" } else { "network" },
        "inputReady": *s.hid_ready.borrow(),
    }))
}

async fn metrics(State(s): State<AppState>) -> Json<Value> {
    Json(json!({
        "frames": s.stats.frames.load(Relaxed),
        "bytes": s.stats.bytes.load(Relaxed),
        "keyframes": s.stats.keyframes.load(Relaxed),
        "keyframeRequests": s.stats.keyframe_requests.load(Relaxed),
        "droppedFrames": s.hub.dropped(),
        "sessions": s.stats.sessions.load(Relaxed),
        "viewers": s.hub.has_viewers(),
        "frameIntervalsMs": s.stats.cadence.lock().unwrap().summary(),
    }))
}

#[derive(serde::Deserialize)]
struct AxParams {
    #[serde(rename = "timeoutMs")]
    timeout_ms: Option<u64>,
    /// The screen changed by other means than this helper's input (an app
    /// launched through devicectl, say): don't answer from the current tree.
    fresh: Option<u8>,
}

/// The accessibility tree, in the simulator helper's `/ax` shape.
async fn accessibility(State(s): State<AppState>, Query(p): Query<AxParams>) -> Response {
    s.activity.touch();
    if p.fresh == Some(1) {
        s.input_clock.touch();
    }
    let timeout = std::time::Duration::from_millis(p.timeout_ms.unwrap_or(AX_DEFAULT_TIMEOUT_MS));
    let (reply, answer) = tokio::sync::oneshot::channel();
    let _ = s.ax.send(ax::Query {
        deadline: std::time::Instant::now() + timeout,
        reply,
    });
    match answer.await {
        Ok(Ok(tree)) => Json(tree).into_response(),
        Ok(Err(message)) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"error": "ax_unavailable", "message": message})),
        )
            .into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

/// The screen as PNG.
async fn screenshot(State(s): State<AppState>) -> Response {
    s.activity.touch();
    let (reply, answer) = tokio::sync::oneshot::channel();
    let _ = s.screenshots.send(reply);
    match answer.await {
        Ok(Ok(png)) => ([(header::CONTENT_TYPE, "image/png")], png).into_response(),
        Ok(Err(message)) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"error": "screenshot_failed", "message": message})),
        )
            .into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

#[derive(serde::Deserialize)]
struct RecordParams {
    path: String,
}

/// Start recording the screen to an MP4 at `path`.
async fn record_start(State(s): State<AppState>, Query(p): Query<RecordParams>) -> Response {
    let mut slot = s.recording.lock().await;
    if let Some(r) = slot.as_ref() {
        let busy = json!({"error": "already_recording", "path": r.path});
        return (StatusCode::CONFLICT, Json(busy)).into_response();
    }
    match crate::record::start(&s.hub, p.path.clone().into(), s.rotation.clone()) {
        Ok(r) => {
            *slot = Some(r);
            Json(json!({"recording": p.path})).into_response()
        }
        Err(message) => (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "record_failed", "message": message})),
        )
            .into_response(),
    }
}

async fn record_stop(State(s): State<AppState>) -> Response {
    let Some(r) = s.recording.lock().await.take() else {
        return (StatusCode::CONFLICT, Json(json!({"error": "not_recording"}))).into_response();
    };
    let path = r.path.clone();
    match r.finish().await {
        Ok(summary) => Json(json!({
            "path": path,
            "frames": summary.frames,
            "durationMs": summary.duration_us / 1000,
        }))
        .into_response(),
        Err(message) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"error": "record_failed", "message": message})),
        )
            .into_response(),
    }
}

async fn stream(State(s): State<AppState>) -> impl IntoResponse {
    let viewer = s.hub.join();
    let body = futures_util::stream::unfold(viewer, |v| async move {
        let chunk = v.next().await?;
        Some((Ok::<_, Infallible>(chunk), v))
    });
    (
        [(header::CONTENT_TYPE, "application/octet-stream")],
        Body::from_stream(body),
    )
}

async fn ws(State(s): State<AppState>, upgrade: WebSocketUpgrade) -> Response {
    upgrade.on_upgrade(move |socket| session(s, socket))
}

fn config_frame(s: &AppState) -> Message {
    let mut frame = vec![WS_CONFIG];
    frame.extend_from_slice(config_json(s).to_string().as_bytes());
    Message::Binary(frame.into())
}

async fn session(s: AppState, socket: WebSocket) {
    let (mut tx, mut rx) = socket.split();
    let mut info = s.info.clone();
    let mut rotation = s.rotation.clone();
    // Mark the current values seen, so only later changes push again.
    info.borrow_and_update();
    rotation.borrow_and_update();
    let mut interface = s.interface.clone();
    interface.borrow_and_update();
    if tx.send(config_frame(&s)).await.is_err() {
        return;
    }
    loop {
        tokio::select! {
            msg = rx.next() => match msg {
                Some(Ok(Message::Binary(data))) => {
                    if let Some(input) = protocol::decode(&data) {
                        if !matches!(input, Input::RequestKeyframe) {
                            s.input_clock.touch();
                            s.activity.touch();
                        }
                        match input {
                            Input::Orientation(o) => { let _ = s.turns.send(o); }
                            input => { let _ = s.inputs.send(input); }
                        }
                    }
                }
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => return,
                Some(Ok(_)) => {}
            },
            Ok(()) = info.changed() => {
                if tx.send(config_frame(&s)).await.is_err() { return }
            }
            Ok(()) = rotation.changed() => {
                if tx.send(config_frame(&s)).await.is_err() { return }
            }
            Ok(()) = interface.changed() => {
                if tx.send(config_frame(&s)).await.is_err() { return }
            }
        }
    }
}
