//! headless-serve-sim-device: streams one physical iPhone/iPad and forwards
//! input to it, behind the same HTTP/WebSocket contract as the simulator
//! helper. Usage: `headless-serve-sim-device <udid> [--port 3100] [--host 127.0.0.1]`,
//! or `headless-serve-sim-device list` for the connected devices as JSON.

mod ax;
mod ax_tree;
mod buttons;
mod cadence;
mod coalesce;
mod devices;
mod dtx;
mod envelope;
mod geometry;
mod hevc;
mod hid;
mod hub;
mod keyed_archive;
mod link;
mod mp4;
mod orientation;
mod protocol;
mod record;
mod screenshot;
mod scroll;
mod send_queue;
mod server;
mod video;

use std::{future::IntoFuture, sync::Arc};

use tokio::sync::{mpsc, watch};

/// Per-viewer send backlog before deltas drop and a keyframe is requested.
const VIEWER_BACKLOG: usize = 2 * 1024 * 1024;

fn flag(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1))
        .cloned()
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("list") {
        if let Err(e) = devices::run().await {
            eprintln!("{e}");
            std::process::exit(1);
        }
        return;
    }
    let Some(udid) = args.get(1).filter(|a| !a.starts_with('-')).cloned() else {
        eprintln!("usage: headless-serve-sim-device <udid> [--port 3100] [--host 127.0.0.1] | list");
        std::process::exit(2);
    };
    let port: u16 = flag(&args, "--port").and_then(|p| p.parse().ok()).unwrap_or(3100);
    let host = flag(&args, "--host").unwrap_or_else(|| "127.0.0.1".into());

    eprintln!("[main] device {udid}");
    let link = match link::Link::connect(&udid).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("[main] {e}");
            std::process::exit(1);
        }
    };
    eprintln!(
        "[main] connected over {}",
        if link.wired { "USB" } else { "the network" }
    );

    let hub = hub::Hub::new(VIEWER_BACKLOG);
    let stats = Arc::new(video::Stats::default());
    let (info_tx, info_rx) = watch::channel(video::StreamInfo::default());
    // The device streams its panel; which way to turn it follows the
    // interface orientation (an iPad's landscape panel in portrait is a quarter turn).
    let (rotation_tx, rotation_rx) = watch::channel(geometry::Rotation::R0);
    let (interface_tx, interface_rx) = watch::channel("portrait");
    let (ready_tx, ready_rx) = watch::channel(false);
    let (input_tx, input_rx) = mpsc::unbounded_channel();
    let (ax_tx, ax_rx) = mpsc::unbounded_channel();
    let (shot_tx, shot_rx) = mpsc::unbounded_channel();
    let (turn_tx, turn_rx) = mpsc::unbounded_channel();
    let input_clock = ax::InputClock::new();
    let activity = ax::InputClock::new();

    // The device tasks hold idevice clients, whose futures are not `Send`;
    // they share one local set on this thread. HTTP runs on the workers.
    let local = tokio::task::LocalSet::new();
    local.spawn_local(video::run(link.clone(), hub.clone(), info_tx, stats.clone()));
    let kf_hub = hub.clone();
    local.spawn_local(screenshot::run(link.clone(), shot_rx));
    local.spawn_local(ax::run(
        link.clone(),
        ax_rx,
        input_clock.clone(),
        rotation_rx.clone(),
        info_rx.clone(),
    ));
    local.spawn_local(orientation::run(
        link.clone(),
        hub.clone(),
        activity.clone(),
        turn_rx,
        info_rx.clone(),
        rotation_tx,
        interface_tx,
    ));
    local.spawn_local(hid::run(
        link.clone(),
        input_rx,
        rotation_rx.clone(),
        info_rx.clone(),
        move || kf_hub.request_keyframe(),
        ready_tx,
    ));

    let state = server::AppState {
        udid,
        wired: link.wired,
        hub,
        inputs: input_tx,
        info: info_rx,
        rotation: rotation_rx,
        interface: interface_rx,
        hid_ready: ready_rx,
        stats,
        ax: ax_tx,
        screenshots: shot_tx,
        recording: Default::default(),
        input_clock,
        activity,
        turns: turn_tx,
    };
    let listener = match tokio::net::TcpListener::bind((host.as_str(), port)).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("[main] cannot listen on {host}:{port}: {e}");
            std::process::exit(1);
        }
    };
    eprintln!("[server] Listening on http://{host}:{port}");
    let recording = state.recording.clone();
    let shutdown = async {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).unwrap();
        tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = term.recv() => {} }
    };
    // Viewers hold their streams open indefinitely, so a graceful drain would
    // never finish: on a stop signal, close a recording properly and exit.
    let serve = axum::serve(listener, server::router(state)).into_future();
    local
        .run_until(async {
            tokio::select! {
                _ = serve => {}
                _ = shutdown => {
                    if let Some(r) = recording.lock().await.take() {
                        let _ = r.finish().await;
                    }
                }
            }
        })
        .await;
    eprintln!("[main] stopped");
}
