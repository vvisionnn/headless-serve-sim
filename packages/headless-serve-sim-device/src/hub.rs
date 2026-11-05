//! Fan-out from the single device video session to every viewer. Each viewer
//! owns a bounded [`SendQueue`]; the hub also tells the session when a fresh
//! keyframe is needed and whether anyone is watching at all.

use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicU64, Ordering},
};

use tokio::sync::Notify;

use crate::send_queue::{Admission, Bytes, Chunk, SendQueue};

struct Shared {
    limit: usize,
    viewers: Mutex<Vec<Arc<Slot>>>,
    codec: Mutex<Option<Bytes>>,
    keyframe: Notify,
    joined: Notify,
    /// Frames dropped for viewers that have left.
    dropped_by_departed: AtomicU64,
}

struct Slot {
    queue: Mutex<SendQueue>,
    ready: Notify,
}

#[derive(Clone)]
pub struct Hub(Arc<Shared>);

impl Hub {
    pub fn new(per_viewer_limit: usize) -> Self {
        Hub(Arc::new(Shared {
            limit: per_viewer_limit,
            viewers: Mutex::default(),
            codec: Mutex::default(),
            keyframe: Notify::new(),
            joined: Notify::new(),
            dropped_by_departed: AtomicU64::new(0),
        }))
    }

    pub fn has_viewers(&self) -> bool {
        !self.0.viewers.lock().unwrap().is_empty()
    }

    /// Pictures dropped for slow viewers since start.
    pub fn dropped(&self) -> u64 {
        let live: u64 = self
            .0
            .viewers
            .lock()
            .unwrap()
            .iter()
            .map(|s| s.queue.lock().unwrap().dropped())
            .sum();
        live + self.0.dropped_by_departed.load(Ordering::Relaxed)
    }

    /// Resolves once a viewer joins (immediately if one joined since the last wait).
    pub async fn viewer_joined(&self) {
        self.0.joined.notified().await
    }

    /// Resolves when some viewer needs a keyframe.
    pub fn keyframe_wanted(&self) -> impl Future<Output = ()> + '_ {
        self.0.keyframe.notified()
    }

    pub fn request_keyframe(&self) {
        self.0.keyframe.notify_one();
    }

    pub fn join(&self) -> Viewer {
        let slot = Arc::new(Slot {
            queue: Mutex::new(SendQueue::new(self.0.limit)),
            ready: Notify::new(),
        });
        if let Some(codec) = self.0.codec.lock().unwrap().clone() {
            slot.queue.lock().unwrap().push(Chunk::Codec(codec));
        }
        self.0.viewers.lock().unwrap().push(slot.clone());
        self.0.keyframe.notify_one();
        self.0.joined.notify_one();
        Viewer {
            hub: self.0.clone(),
            slot,
            done: AtomicBool::new(false),
        }
    }

    pub fn broadcast_codec(&self, codec: Bytes) {
        *self.0.codec.lock().unwrap() = Some(codec.clone());
        self.broadcast(Chunk::Codec(codec));
    }

    /// Forget the codec when the device session ends; the next one announces anew.
    pub fn reset_codec(&self) {
        *self.0.codec.lock().unwrap() = None;
    }

    pub fn broadcast(&self, chunk: Chunk) {
        let mut want_keyframe = false;
        for slot in self.0.viewers.lock().unwrap().iter() {
            match slot.queue.lock().unwrap().push(chunk.clone()) {
                Admission::Queued => slot.ready.notify_one(),
                Admission::DroppedNeedsKeyframe => want_keyframe = true,
                Admission::Dropped => {}
            }
        }
        if want_keyframe {
            self.0.keyframe.notify_one();
        }
    }
}

/// One viewer's end of the hub. Dropping it leaves the hub.
pub struct Viewer {
    hub: Arc<Shared>,
    slot: Arc<Slot>,
    done: AtomicBool,
}

impl Viewer {
    /// The next chunk to write. Calling again marks the previous one written,
    /// so pressure accounting follows the socket, not the queue.
    pub fn try_next(&self) -> Option<Bytes> {
        let mut q = self.slot.queue.lock().unwrap();
        q.write_done();
        q.next_write()
    }

    pub async fn next(&self) -> Option<Bytes> {
        loop {
            if self.done.load(Ordering::Relaxed) {
                return None;
            }
            let ready = self.slot.ready.notified();
            if let Some(b) = self.try_next() {
                return Some(b);
            }
            ready.await;
        }
    }
}

impl Drop for Viewer {
    fn drop(&mut self) {
        self.hub.viewers.lock().unwrap().retain(|s| !Arc::ptr_eq(s, &self.slot));
        let dropped = self.slot.queue.lock().unwrap().dropped();
        self.hub.dropped_by_departed.fetch_add(dropped, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn late_joiner_gets_codec_first_and_triggers_a_keyframe() {
        let hub = Hub::new(1 << 20);
        hub.broadcast_codec(Bytes::from_static(b"codec"));
        hub.broadcast(Chunk::Keyframe(Bytes::from_static(b"old-idr")));
        let kf = hub.keyframe_wanted();
        let viewer = hub.join();
        tokio::time::timeout(std::time::Duration::from_millis(50), kf)
            .await
            .expect("keyframe requested");
        assert_eq!(viewer.try_next().as_deref(), Some(&b"codec"[..]));
        // The old IDR is not replayed; the viewer waits for the requested one.
        assert!(viewer.try_next().is_none());
        hub.broadcast(Chunk::Keyframe(Bytes::from_static(b"new-idr")));
        assert_eq!(viewer.try_next().as_deref(), Some(&b"new-idr"[..]));
    }

    #[tokio::test]
    async fn a_backed_up_viewer_asks_for_a_keyframe_without_affecting_others() {
        let hub = Hub::new(8);
        let slow = hub.join();
        let fast = hub.join();
        hub.broadcast(Chunk::Keyframe(Bytes::from(vec![0; 6])));
        assert!(fast.try_next().is_some());
        // The fast socket flushed and polls again; the slow one never does.
        assert!(fast.try_next().is_none());
        let kf = hub.keyframe_wanted();
        hub.broadcast(Chunk::Delta(Bytes::from(vec![0; 6])));
        tokio::time::timeout(std::time::Duration::from_millis(50), kf)
            .await
            .expect("keyframe requested");
        assert!(fast.try_next().is_some(), "fast viewer still receives the delta");
        assert!(fast.try_next().is_none());
        // The second delta is dropped too, while the slow viewer waits for a keyframe.
        hub.broadcast(Chunk::Delta(Bytes::from(vec![0; 6])));
        assert_eq!(hub.dropped(), 2);
        drop(slow);
    }

    #[test]
    fn tracks_whether_anyone_is_watching() {
        let hub = Hub::new(64);
        assert!(!hub.has_viewers());
        let v = hub.join();
        assert!(hub.has_viewers());
        drop(v);
        assert!(!hub.has_viewers());
    }
}
