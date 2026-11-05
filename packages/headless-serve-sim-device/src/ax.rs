//! The accessibility tree of the device, from its remote accessibility
//! service. A new subscription makes the device dump the frontmost app's
//! tree — sparse first, then complete — and later pushes refresh parts of
//! it, but not reliably after navigation. So a tree is trusted only from a
//! subscription opened after the last input: while accessibility is in use
//! the helper re-subscribes as soon as input goes quiet, so a query that
//! follows an action finds the fresh tree already on its way. With nobody
//! asking for a while the subscription closes — an idle helper holds no
//! accessibility connection.
//!
//! Do not send the service requests (`processDataFromHost:`): asking it for a
//! tree crashes the device's axauditd. Subscribing is the only safe way in.

use std::{
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering::Relaxed},
    },
    time::{Duration, Instant},
};

use serde_json::Value;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::{mpsc, oneshot, watch},
};

use crate::{
    ax_tree::Tree,
    dtx,
    geometry::{Rotation, difference},
    keyed_archive::{self, Obj},
    link::Link,
    video::StreamInfo,
};

const SERVICE: &str = "com.apple.accessibility.axAuditDaemon.remoteAXService";
const PUSH_SELECTOR: &str = "processDataFromRemoteDevice:";
/// Input this recent may still be animating the screen; re-subscribing now
/// would capture a transition.
const INPUT_QUIET: Duration = Duration::from_millis(400);
/// Once the sparse tree is in, how long to wait for the full one.
const FULL_WAIT: Duration = Duration::from_millis(700);
/// A subscription made while the screen is changing can go unanswered; one
/// that has sent no tree in this long is replaced, waiting a little longer on
/// each try. A tree normally comes in one to two seconds.
const NO_TREE_RETRY: Duration = Duration::from_secs(2);
const NO_TREE_RETRY_STEP: Duration = Duration::from_secs(1);
const NO_TREE_RETRY_MAX: Duration = Duration::from_secs(6);
/// A healthy service answers a subscription within milliseconds; one silent
/// this long is wedged (seen when a subscription made during an app launch
/// never gets its tree) and only a restart brings it back. launchd
/// relaunches it on the next subscription, which answers in about a second.
const SILENT: Duration = Duration::from_millis(1500);
const RESTART_COOLDOWN: Duration = Duration::from_secs(10);
const APP_SERVICE: &str = "com.apple.coredevice.appservice";
const DAEMON: &str = "/axauditd";
const SIGKILL: u32 = 9;
/// Close the subscription after this long without a request.
const IDLE: Duration = Duration::from_secs(30);
/// How often the session re-checks while it has a reason to.
const TICK: Duration = Duration::from_millis(25);
const IDLE_TICK: Duration = Duration::from_millis(100);

/// Whether a subscription opened at `connected` reflects the screen after `input`.
fn current(input: Option<Instant>, connected: Instant) -> bool {
    input.is_none_or(|i| i < connected)
}

/// Whether to re-subscribe for a fresh tree. A subscription still building its
/// first tree is left alone: the device finishes an abandoned tree before
/// serving the next subscriber, so replacing it only delays the answer.
fn should_reconnect(now: Instant, input: Option<Instant>, connected: Instant, has_tree: bool) -> bool {
    match input {
        Some(i) if has_tree && !current(input, connected) => now.duration_since(i) >= INPUT_QUIET,
        _ => false,
    }
}

/// Whether a subscription opened at `connected`, after `retries` unanswered
/// ones, has gone without a tree too long.
fn unanswered(first_tree: Option<Instant>, connected: Instant, now: Instant, retries: u32) -> bool {
    let wait = (NO_TREE_RETRY + NO_TREE_RETRY_STEP * retries).min(NO_TREE_RETRY_MAX);
    first_tree.is_none() && now.duration_since(connected) >= wait
}

/// Whether the service behind a subscription opened at `connected`, which has
/// `heard` nothing, is wedged and due a restart (last one at `restarted`).
fn wedged(heard: bool, connected: Instant, now: Instant, restarted: Option<Instant>) -> bool {
    !heard
        && now.duration_since(connected) >= SILENT
        && restarted.is_none_or(|r| now.duration_since(r) >= RESTART_COOLDOWN)
}

/// Kill the device's accessibility daemon so launchd starts a fresh one.
async fn restart_daemon(link: &Link) -> Result<(), String> {
    let stream = link.connect_service(APP_SERVICE).await?;
    let mut apps = idevice::core_device::AppServiceClient::new(stream)
        .await
        .map_err(|e| format!("app service: {e:?}"))?;
    let processes = apps
        .list_processes()
        .await
        .map_err(|e| format!("list processes: {e:?}"))?;
    let daemon = processes
        .iter()
        .find(|p| p.executable_url.as_ref().is_some_and(|u| u.relative.ends_with(DAEMON)))
        .ok_or("the accessibility daemon is not running")?;
    apps.send_signal(daemon.pid, SIGKILL)
        .await
        .map_err(|e| format!("signal: {e:?}"))?;
    Ok(())
}

/// Whether a current subscription's tree can answer: complete, or sparse
/// (first renderable at `first_tree`) with the full dump overdue.
fn ready(complete: bool, first_tree: Option<Instant>, now: Instant) -> bool {
    complete || first_tree.is_some_and(|t| now.duration_since(t) >= FULL_WAIT)
}

/// When something last happened (input reached the device, say), shared
/// across tasks; a waiter can be woken by it.
pub struct InputClock {
    epoch: Instant,
    last_ms: AtomicU64,
    touched: tokio::sync::Notify,
}

impl InputClock {
    pub fn new() -> Arc<Self> {
        Arc::new(InputClock {
            epoch: Instant::now(),
            last_ms: AtomicU64::new(0),
            touched: tokio::sync::Notify::new(),
        })
    }

    pub fn touch(&self) {
        self.last_ms.store(self.epoch.elapsed().as_millis() as u64 + 1, Relaxed);
        self.touched.notify_one();
    }

    /// Resolves at the next touch (at once if one came since the last wait).
    pub async fn touched(&self) {
        self.touched.notified().await
    }

    pub fn last(&self) -> Option<Instant> {
        match self.last_ms.load(Relaxed) {
            0 => None,
            ms => Some(self.epoch + Duration::from_millis(ms - 1)),
        }
    }
}

pub struct Query {
    pub deadline: Instant,
    pub reply: oneshot::Sender<Result<Vec<Value>, String>>,
}

struct Session {
    stream: idevice::tcp::handle::StreamHandle,
    decoder: dtx::Decoder,
    tree: Tree,
    connected: Instant,
    first_tree: Option<Instant>,
    /// The device has sent anything at all.
    heard: bool,
}

async fn subscribe(link: &Link) -> Result<Session, String> {
    let connected = Instant::now();
    let mut stream = link.connect_service(SERVICE).await?;
    let caps = keyed_archive::encode_int_dict(&[
        ("com.apple.private.DTXBlockCompression", 0),
        ("com.apple.private.DTXConnection", 1),
    ]);
    let mut hello = dtx::call(
        1,
        &keyed_archive::encode_str("_notifyOfPublishedCapabilities:"),
        &[caps],
        false,
    );
    hello.extend(dtx::call(
        2,
        &keyed_archive::encode_str("clientNeedsAccessibility:"),
        &[keyed_archive::encode_bool(true)],
        true,
    ));
    stream
        .write_all(&hello)
        .await
        .map_err(|e| format!("accessibility subscribe failed: {e}"))?;
    Ok(Session {
        stream,
        decoder: dtx::Decoder::default(),
        tree: Tree::default(),
        connected,
        first_tree: None,
        heard: false,
    })
}

/// The pushed `AXPTranslatorResponse`, if `m` is a tree push.
fn pushed_response(m: &dtx::Message) -> Option<Obj> {
    let selector = keyed_archive::decode(&m.data).ok()?;
    if selector.as_str() != Some(PUSH_SELECTOR) {
        return None;
    }
    let wrapped = keyed_archive::decode(m.aux.first()?).ok()?;
    keyed_archive::decode(wrapped.as_data()?).ok()
}

impl Session {
    /// Take bytes the device sent: acknowledge its calls and fold in dumps.
    async fn ingest(&mut self, bytes: &[u8]) -> Result<(), String> {
        self.decoder.push(bytes);
        while let Some(m) = self.decoder.next() {
            let m = m?;
            self.heard = true;
            if std::env::var_os("HSS_DEBUG_AX").is_some() {
                let selector = keyed_archive::decode(&m.data)
                    .ok()
                    .and_then(|o| o.as_str().map(str::to_string));
                eprintln!(
                    "[ax] msg id {} conv {} type {} reply {} aux {:?} data {}B {:?}",
                    m.id,
                    m.conv,
                    m.msg_type,
                    m.expects_reply,
                    m.aux.iter().map(Vec::len).collect::<Vec<_>>(),
                    m.data.len(),
                    selector
                );
            }
            if m.expects_reply {
                self.stream
                    .write_all(&dtx::ack(&m))
                    .await
                    .map_err(|e| format!("accessibility ack failed: {e}"))?;
            }
            if let Some(response) = pushed_response(&m) {
                self.tree.merge(&response);
                if std::env::var_os("HSS_DEBUG_AX").is_some() && !self.tree.renderable() {
                    let text = format!("{response:?}");
                    eprintln!("[ax] non-tree push: {}", &text[..text.len().min(900)]);
                }
                if std::env::var_os("HSS_DEBUG_AX").is_some() {
                    eprintln!(
                        "[ax] push after {} ms: {} nodes, renderable {}, complete {}",
                        self.connected.elapsed().as_millis(),
                        self.tree.len(),
                        self.tree.renderable(),
                        self.tree.complete()
                    );
                }
                if self.first_tree.is_none() && self.tree.renderable() {
                    self.first_tree = Some(Instant::now());
                    eprintln!("[ax] first tree after {} ms", self.connected.elapsed().as_millis());
                }
            }
        }
        Ok(())
    }
}

/// Answer pending queries: with a current, complete tree, or with whatever
/// there is once a query's time runs out.
fn answer(pending: &mut Vec<Query>, session: Option<&Session>, input: Option<Instant>, turn: Rotation) {
    let now = Instant::now();
    let fresh = session.is_some_and(|s| current(input, s.connected) && ready(s.tree.complete(), s.first_tree, now));
    let mut i = 0;
    while i < pending.len() {
        if fresh || now >= pending[i].deadline {
            let q = pending.swap_remove(i);
            let tree = session
                .and_then(|s| s.tree.render(turn))
                .ok_or_else(|| "the accessibility tree is not available yet".to_string());
            let _ = q.reply.send(tree);
        } else {
            i += 1;
        }
    }
}

fn fail(pending: &mut Vec<Query>, e: &str) {
    eprintln!("[ax] {e}");
    for q in pending.drain(..) {
        let _ = q.reply.send(Err(e.to_string()));
    }
}

/// Element frames come in digitizer points; `rotation` (the buffer's turn to
/// the interface) and the buffer's shape give the interface's turn from it.
pub async fn run(
    link: Link,
    mut queries: mpsc::UnboundedReceiver<Query>,
    input: Arc<InputClock>,
    rotation: watch::Receiver<Rotation>,
    info: watch::Receiver<StreamInfo>,
) {
    let turn = || difference(*rotation.borrow(), info.borrow().base());
    let mut buf = vec![0u8; 64 * 1024];
    let mut restarted: Option<Instant> = None;
    // Idle: no connection until someone asks.
    while let Some(first) = queries.recv().await {
        let mut pending = vec![first];
        let mut session: Option<Session> = None;
        let mut retries = 0u32;
        let mut last_query = Instant::now();
        loop {
            let now = Instant::now();
            let last_input = input.last();
            if session
                .as_ref()
                .is_some_and(|s| wedged(s.heard, s.connected, now, restarted))
            {
                eprintln!("[ax] the accessibility service is not answering; restarting it");
                restarted = Some(now);
                drop(session.take());
                retries = 0;
                if let Err(e) = restart_daemon(&link).await {
                    eprintln!("[ax] restart failed: {e}");
                }
            }
            let stale = session.as_ref().is_none_or(|s| {
                should_reconnect(now, last_input, s.connected, s.first_tree.is_some())
                    || unanswered(s.first_tree, s.connected, now, retries)
            });
            if stale && (session.is_none() || !pending.is_empty() || last_query.elapsed() < IDLE) {
                let reason = match &session {
                    None => "first request",
                    Some(s) if s.first_tree.is_none() => "no tree from the last subscription",
                    Some(_) => "input changed the screen",
                };
                retries = match &session {
                    Some(s) if s.first_tree.is_none() => retries + 1,
                    _ => 0,
                };
                drop(session.take()); // close the old subscription before opening the next
                match subscribe(&link).await {
                    Ok(s) => {
                        eprintln!("[ax] subscribed ({reason})");
                        session = Some(s);
                    }
                    Err(e) => {
                        fail(&mut pending, &e);
                        break;
                    }
                }
            }
            answer(&mut pending, session.as_ref(), last_input, turn());
            if pending.is_empty() && last_query.elapsed() >= IDLE {
                eprintln!("[ax] idle, unsubscribed");
                break;
            }
            let Some(s) = session.as_mut() else { break };
            let tick = if pending.is_empty() { IDLE_TICK } else { TICK };
            tokio::select! {
                q = queries.recv() => match q {
                    Some(q) => {
                        last_query = Instant::now();
                        pending.push(q);
                    }
                    None => return,
                },
                // Only the read sits in the select: it is cancel-safe, the
                // acknowledgements written while ingesting are not.
                r = s.stream.read(&mut buf) => {
                    let result = match r {
                        Ok(0) => Err("accessibility connection closed".to_string()),
                        Ok(n) => s.ingest(&buf[..n]).await,
                        Err(e) => Err(format!("accessibility connection lost: {e}")),
                    };
                    if let Err(e) = result {
                        fail(&mut pending, &e);
                        break;
                    }
                }
                _ = tokio::time::sleep(tick) => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(base: Instant, ms: u64) -> Instant {
        base + Duration::from_millis(ms)
    }

    #[test]
    fn a_connection_opened_after_the_last_input_is_current() {
        let t = Instant::now();
        assert!(current(None, t));
        assert!(current(Some(t), at(t, 1)));
        assert!(!current(Some(at(t, 1)), t));
    }

    #[test]
    fn a_stale_connection_is_replaced_once_input_goes_quiet() {
        let t = Instant::now();
        let connected = t;
        let input = Some(at(t, 1000));
        assert!(
            !should_reconnect(at(t, 1200), input, connected, true),
            "the screen may still be animating"
        );
        assert!(should_reconnect(at(t, 1400), input, connected, true));
    }

    #[test]
    fn a_subscription_still_building_its_tree_is_not_interrupted() {
        // The device finishes an abandoned tree before serving the next
        // subscriber, so replacing it only delays the answer.
        let t = Instant::now();
        assert!(!should_reconnect(at(t, 1400), Some(at(t, 1000)), t, false));
    }

    #[test]
    fn a_sparse_tree_is_served_when_the_full_dump_is_late() {
        let t = Instant::now();
        assert!(!ready(false, None, at(t, 5000)));
        assert!(!ready(false, Some(t), at(t, 300)));
        assert!(ready(false, Some(t), at(t, 700)));
        assert!(ready(true, Some(t), t));
    }

    #[test]
    fn a_subscription_that_never_dumps_is_retried_with_backoff() {
        // A subscription made while the screen is changing can go unanswered.
        let t = Instant::now();
        assert!(!unanswered(None, t, at(t, 1900), 0));
        assert!(unanswered(None, t, at(t, 2100), 0));
        assert!(!unanswered(None, t, at(t, 2100), 1), "the second try waits longer");
        assert!(unanswered(None, t, at(t, 3100), 1));
        assert!(!unanswered(None, t, at(t, 5900), 9), "never longer than the cap");
        assert!(unanswered(None, t, at(t, 6100), 9));
        assert!(!unanswered(Some(at(t, 900)), t, at(t, 9000), 0));
    }

    #[test]
    fn a_silent_service_is_restarted_at_most_every_ten_seconds() {
        // A healthy service answers the subscription at once; a wedged one
        // says nothing (seen after a subscription opened during an app launch).
        let t = Instant::now();
        assert!(!wedged(false, t, at(t, 1400), None));
        assert!(wedged(false, t, at(t, 1600), None));
        assert!(!wedged(true, t, at(t, 9000), None), "it answered, it is just slow");
        assert!(
            !wedged(false, at(t, 5000), at(t, 6600), Some(t)),
            "restarted too recently"
        );
        assert!(wedged(false, at(t, 10_000), at(t, 11_600), Some(t)));
    }

    #[test]
    fn a_current_connection_is_kept() {
        let t = Instant::now();
        assert!(!should_reconnect(at(t, 5000), Some(t), at(t, 10), true));
        assert!(!should_reconnect(at(t, 5000), None, t, true));
    }
}
