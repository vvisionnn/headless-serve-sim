//! Screen recording from the helper's own stream: the recorder is one more
//! viewer of the hub, writing each picture into an MP4 as it arrives. The
//! device's own recording capability is not available on every device.

use std::{fs::File, io::BufWriter, path::PathBuf};

use tokio::{
    sync::{oneshot, watch},
    task::JoinHandle,
};

use crate::{
    envelope::{TAG_DELTA, TAG_KEYFRAME, TAG_TIMING},
    geometry::Rotation,
    hub::Hub,
    mp4::{Mp4Writer, Summary},
};

pub struct Recording {
    pub path: PathBuf,
    stop: oneshot::Sender<()>,
    done: JoinHandle<Result<Summary, String>>,
}

/// `(tag, payload)` for each envelope in a hub chunk.
fn envelopes(chunk: &[u8]) -> impl Iterator<Item = (u8, &[u8])> {
    let mut rest = chunk;
    std::iter::from_fn(move || {
        if rest.len() < 5 {
            return None;
        }
        let len = u32::from_be_bytes(rest[..4].try_into().unwrap()) as usize;
        let body = rest.get(4..4 + len)?;
        rest = &rest[4 + len..];
        Some((body[0], &body[1..]))
    })
}

pub fn start(hub: &Hub, path: PathBuf, rotation: watch::Receiver<Rotation>) -> Result<Recording, String> {
    let file = File::create(&path).map_err(|e| format!("cannot write {}: {e}", path.display()))?;
    let mut writer = Mp4Writer::new(BufWriter::new(file), 0).map_err(|e| e.to_string())?;
    let viewer = hub.join();
    let (stop, mut stopped) = oneshot::channel();
    let done = tokio::spawn(async move {
        let mut timestamp = 0u64;
        loop {
            let chunk = tokio::select! {
                biased;
                _ = &mut stopped => break,
                chunk = viewer.next() => match chunk {
                    Some(c) => c,
                    None => break,
                },
            };
            for (tag, payload) in envelopes(&chunk) {
                match tag {
                    TAG_TIMING if payload.len() >= 8 => {
                        timestamp = u64::from_be_bytes(payload[..8].try_into().unwrap())
                    }
                    TAG_KEYFRAME | TAG_DELTA => {
                        writer
                            .push(payload, timestamp, tag == TAG_KEYFRAME)
                            .map_err(|e| e.to_string())?;
                    }
                    _ => {}
                }
            }
        }
        writer.set_rotation(u32::from(rotation.borrow().degrees()));
        writer.finish().map(|(_, summary)| summary).map_err(|e| e.to_string())
    });
    Ok(Recording { path, stop, done })
}

impl Recording {
    pub async fn finish(self) -> Result<Summary, String> {
        let _ = self.stop.send(());
        self.done.await.map_err(|e| e.to_string())?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_a_chunk_into_its_envelopes() {
        let mut chunk = crate::envelope::timing(42, 16_667, 7);
        chunk.extend(crate::envelope::wrap(TAG_DELTA, &[1, 2, 3]));
        let got: Vec<_> = envelopes(&chunk).map(|(t, p)| (t, p.len())).collect();
        assert_eq!(got, vec![(TAG_TIMING, 24), (TAG_DELTA, 3)]);
    }
}
