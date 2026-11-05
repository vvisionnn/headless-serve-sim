//! One viewer's bounded outbound queue. A slow socket only ever stalls its own
//! viewer: when the backlog passes the limit, deltas are dropped and a fresh
//! keyframe is requested, so the stream falls behind in quality, never in
//! liveness. Mirrors the simulator helper's AVCCSendQueue policy.

use std::collections::VecDeque;

pub use bytes::Bytes;

/// An enveloped wire chunk. Pictures carry their timing envelope in the same
/// buffer so a drop can never separate them.
#[derive(Debug, Clone)]
pub enum Chunk {
    Codec(Bytes),
    Keyframe(Bytes),
    Delta(Bytes),
}

impl Chunk {
    fn bytes(&self) -> &Bytes {
        match self {
            Chunk::Codec(b) | Chunk::Keyframe(b) | Chunk::Delta(b) => b,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Admission {
    Queued,
    Dropped,
    /// Dropped, and the viewer now needs a keyframe to resync.
    DroppedNeedsKeyframe,
}

pub struct SendQueue {
    limit: usize,
    codec: Option<Bytes>,
    pending: VecDeque<Chunk>,
    queued: usize,
    in_flight: usize,
    need_keyframe: bool,
    dropped: u64,
}

impl SendQueue {
    pub fn new(limit: usize) -> Self {
        SendQueue {
            limit,
            codec: None,
            pending: VecDeque::new(),
            queued: 0,
            in_flight: 0,
            need_keyframe: false,
            dropped: 0,
        }
    }

    fn pressure(&self) -> usize {
        self.queued + self.in_flight
    }

    fn discard_pending(&mut self) {
        self.dropped += self.pending.len() as u64;
        self.pending.clear();
        self.queued = 0;
    }

    fn append(&mut self, chunk: Chunk) {
        self.queued += chunk.bytes().len();
        self.pending.push_back(chunk);
    }

    pub fn push(&mut self, chunk: Chunk) -> Admission {
        let len = chunk.bytes().len();
        match chunk {
            Chunk::Codec(b) => {
                // A new decoder configuration cannot decode older pictures.
                self.discard_pending();
                self.codec = Some(b);
                self.need_keyframe = true;
                Admission::Queued
            }
            Chunk::Keyframe(_) => {
                if self.need_keyframe || self.pressure() + len > self.limit {
                    self.discard_pending();
                }
                self.need_keyframe = false;
                self.append(chunk);
                Admission::Queued
            }
            Chunk::Delta(_) => {
                if self.need_keyframe || self.pressure() + len > self.limit {
                    self.dropped += 1;
                    let first = !self.need_keyframe;
                    self.need_keyframe = true;
                    return if first {
                        Admission::DroppedNeedsKeyframe
                    } else {
                        Admission::Dropped
                    };
                }
                self.append(chunk);
                Admission::Queued
            }
        }
    }

    /// Take exactly one chunk to write; it counts as in flight until
    /// [`write_done`](Self::write_done).
    pub fn next_write(&mut self) -> Option<Bytes> {
        debug_assert_eq!(self.in_flight, 0);
        let next = match self.codec.take() {
            Some(c) => Some(c),
            None => self.pending.pop_front().map(|c| {
                let b = c.bytes().clone();
                self.queued -= b.len();
                b
            }),
        };
        self.in_flight = next.as_ref().map_or(0, |b| b.len());
        next
    }

    pub fn write_done(&mut self) {
        self.in_flight = 0;
    }

    pub fn dropped(&self) -> u64 {
        self.dropped
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn b(n: usize) -> Bytes {
        Bytes::from(vec![0u8; n])
    }

    #[test]
    fn delivers_pictures_in_order_under_the_limit() {
        let mut q = SendQueue::new(100);
        assert_eq!(q.push(Chunk::Keyframe(b(10))), Admission::Queued);
        assert_eq!(q.push(Chunk::Delta(b(10))), Admission::Queued);
        assert_eq!(q.next_write().map(|c| c.len()), Some(10));
        q.write_done();
        assert_eq!(q.next_write().map(|c| c.len()), Some(10));
        q.write_done();
        assert!(q.next_write().is_none());
    }

    #[test]
    fn overflow_drops_deltas_and_asks_for_one_keyframe() {
        let mut q = SendQueue::new(25);
        q.push(Chunk::Keyframe(b(20)));
        assert_eq!(q.push(Chunk::Delta(b(10))), Admission::DroppedNeedsKeyframe);
        // Already waiting for a keyframe: later deltas drop without re-asking.
        assert_eq!(q.push(Chunk::Delta(b(1))), Admission::Dropped);
        assert_eq!(q.dropped(), 2);
    }

    #[test]
    fn keyframe_after_overflow_replaces_the_backlog() {
        let mut q = SendQueue::new(25);
        q.push(Chunk::Keyframe(b(20)));
        q.push(Chunk::Delta(b(10)));
        assert_eq!(q.push(Chunk::Keyframe(b(15))), Admission::Queued);
        assert_eq!(q.next_write().map(|c| c.len()), Some(15));
        q.write_done();
        assert!(q.next_write().is_none());
    }

    #[test]
    fn codec_goes_first_and_waits_for_a_keyframe() {
        let mut q = SendQueue::new(100);
        q.push(Chunk::Delta(b(5)));
        q.push(Chunk::Codec(b(3)));
        assert_eq!(q.push(Chunk::Delta(b(5))), Admission::Dropped);
        q.push(Chunk::Keyframe(b(7)));
        assert_eq!(q.next_write().map(|c| c.len()), Some(3));
        q.write_done();
        assert_eq!(q.next_write().map(|c| c.len()), Some(7));
    }

    #[test]
    fn in_flight_bytes_count_toward_pressure() {
        let mut q = SendQueue::new(25);
        q.push(Chunk::Keyframe(b(20)));
        let _writing = q.next_write();
        // 20 bytes still on the wire: a 10-byte delta would exceed the limit.
        assert_eq!(q.push(Chunk::Delta(b(10))), Admission::DroppedNeedsKeyframe);
    }
}
