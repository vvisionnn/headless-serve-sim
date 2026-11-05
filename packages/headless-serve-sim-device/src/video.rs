//! The device's screen stream. Runs only while someone is watching: the
//! displayservice session starts when the first viewer joins and stops a
//! moment after the last one leaves. Pictures are forwarded untouched —
//! Annex-B HEVC straight from the device's encoder to the viewer's decoder.

use std::time::{Duration, Instant};

use idevice::core_device::{
    CallInfoBlob, DisplayServiceClient, HevcDepacketizer, ReportBlock, RtpPacket, build_frame_ack,
    build_keyframe_request, build_liveness, build_rctl, build_screen_audio_offer, build_screen_video_offer,
    build_start_audio_parameters, build_start_video_parameters, is_rtcp,
};
use tokio::sync::watch;

use crate::{
    envelope, hevc,
    hub::Hub,
    link::Link,
    send_queue::{Bytes, Chunk},
};

/// Our controller feature mask; Device Hub sends 140 for screen sharing.
const CLIENT_SUPPORTED_FEATURES: u64 = 140;
const DEVICE_AUDIO_PORT: u16 = 50000;
const DEVICE_VIDEO_PORT: u16 = 50001;
/// Keep the session briefly after the last viewer leaves, so a page reload
/// or a quick tab switch does not pay the setup again.
const LINGER: Duration = Duration::from_secs(3);
/// The device does not always answer a keyframe request (and sends nothing
/// at all while its screen is still); a new session always opens with one.
const KEYFRAME_TIMEOUT: Duration = Duration::from_millis(400);
const RCTL_INTERVAL: Duration = Duration::from_millis(50);
const LIVENESS_INTERVAL: Duration = Duration::from_secs(1);
const RTP_CLOCK: u64 = 90_000;

/// What the stream reports about itself; feeds `/config`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct StreamInfo {
    pub width: u32,
    pub height: u32,
    pub codec: Option<String>,
}

impl StreamInfo {
    /// The turn from the buffer to the digitizer: a landscape buffer is a
    /// landscape panel, a quarter turn from the digitizer's portrait.
    pub fn base(&self) -> crate::geometry::Rotation {
        if self.width > self.height {
            crate::geometry::Rotation::R90
        } else {
            crate::geometry::Rotation::R0
        }
    }
}

#[derive(Default)]
pub struct Stats {
    pub frames: std::sync::atomic::AtomicU64,
    pub bytes: std::sync::atomic::AtomicU64,
    pub keyframes: std::sync::atomic::AtomicU64,
    pub keyframe_requests: std::sync::atomic::AtomicU64,
    pub sessions: std::sync::atomic::AtomicU64,
    pub cadence: std::sync::Mutex<crate::cadence::Cadence>,
}

pub async fn run(link: Link, hub: Hub, info: watch::Sender<StreamInfo>, stats: std::sync::Arc<Stats>) {
    // Touches and orientation need the buffer's shape before anyone watches
    // (an agent may never): a session with no viewer ends at its first picture.
    if let Err(e) = session(&link, &hub, &info, &stats).await {
        eprintln!("[video] could not read the display size: {e}");
    }
    hub.reset_codec();
    loop {
        while !hub.has_viewers() {
            hub.viewer_joined().await;
        }
        stats.sessions.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        if let Err(e) = session(&link, &hub, &info, &stats).await {
            eprintln!("[video] session ended: {e}");
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        hub.reset_codec();
    }
}

fn call_info() -> CallInfoBlob {
    // Values mirror a Device Hub offer the device accepts.
    CallInfoBlob {
        call_id: 0,
        client_version: 1,
        device_type: "Mac17,7".into(),
        framework_version: "2205.3.1".into(),
        os_version: "25F71".into(),
        device_name: None,
        audio_device_uid: None,
    }
}

fn new_call_id() -> String {
    uuid::Uuid::new_v4().to_string().to_uppercase()
}

async fn session(link: &Link, hub: &Hub, info: &watch::Sender<StreamInfo>, stats: &Stats) -> Result<(), String> {
    use std::sync::atomic::Ordering::Relaxed;
    let started = Instant::now();
    let mut client: DisplayServiceClient<Box<dyn idevice::ReadWrite + 'static>> = link.open().await?;
    let audio = link.adapter.bind_udp(0).await.map_err(|e| e.to_string())?;
    let video = link.adapter.bind_udp(0).await.map_err(|e| e.to_string())?;
    let receiver_ip = link.adapter.host_ip().to_string();
    let sender_ip = link.adapter.peer_ip().to_string();
    let session_id = uuid::Uuid::new_v4();
    let our_ssrc = uuid::Uuid::new_v4().as_u128() as u32;
    let ci = call_info();

    // Device Hub starts audio first to establish the screen-sharing session.
    let audio_offer = build_screen_audio_offer(&new_call_id(), &ci).map_err(|e| format!("{e:?}"))?;
    client
        .start_media_stream(build_start_audio_parameters(
            &receiver_ip,
            audio.local_port(),
            &sender_ip,
            DEVICE_AUDIO_PORT,
            audio_offer,
            CLIENT_SUPPORTED_FEATURES,
            session_id,
        ))
        .await
        .map_err(|e| format!("audio start: {e:?}"))?;
    let video_offer = build_screen_video_offer(&new_call_id(), &ci, our_ssrc).map_err(|e| format!("{e:?}"))?;
    client
        .start_media_stream(build_start_video_parameters(
            &receiver_ip,
            video.local_port(),
            &sender_ip,
            DEVICE_VIDEO_PORT,
            video_offer,
            CLIENT_SUPPORTED_FEATURES,
            1,
            session_id,
        ))
        .await
        .map_err(|e| format!("video start: {e:?}"))?;
    eprintln!("[video] stream started in {:?}", started.elapsed());
    stats.cadence.lock().unwrap().restart();

    let mut depack = HevcDepacketizer::new();
    let mut au: Vec<u8> = Vec::with_capacity(1 << 18);
    let mut media_ssrc: Option<u32> = None;
    let (mut base_seq, mut highest_seq) = (None::<u16>, 0u16);
    let mut frames: u16 = 0;
    let mut sequence: u64 = 0;
    let mut last_ts: Option<u32> = None;
    let mut fir_seq: u8 = 0;
    let mut want_keyframe = true;
    let mut announced: Option<String> = None;
    let mut idle_since: Option<Instant> = None;
    let mut keyframe_due: Option<tokio::time::Instant> = None;
    let mut rctl = tokio::time::interval(RCTL_INTERVAL);
    let mut liveness = tokio::time::interval(LIVENESS_INTERVAL);
    let clock = Instant::now();

    let mut watched = false;
    let result = loop {
        // Stop shortly after the last viewer leaves, or, when nobody has
        // watched, as soon as the picture's size is known.
        if hub.has_viewers() {
            watched = true;
            idle_since = None;
        } else if idle_since.get_or_insert_with(Instant::now).elapsed() >= LINGER
            || (!watched && info.borrow().width > 0)
        {
            break Ok(());
        }

        tokio::select! {
            dg = video.recv() => {
                let dg = match dg { Ok(d) => d, Err(e) => break Err(format!("video socket: {e}")) };
                if is_rtcp(&dg.data) { continue }
                let Some(pkt) = RtpPacket::parse(&dg.data) else { continue };
                media_ssrc.get_or_insert(pkt.ssrc);
                let base = *base_seq.get_or_insert(pkt.sequence_number);
                highest_seq = highest_seq.max(pkt.sequence_number.wrapping_sub(base));
                stats.bytes.fetch_add(dg.data.len() as u64, Relaxed);
                depack.push(pkt.sequence_number, pkt.timestamp, pkt.payload);
                au.extend_from_slice(&depack.take_output());
                if !pkt.marker || au.is_empty() { continue }

                // One complete picture.
                let unit = hevc::AccessUnit::scan(&au);
                if unit.keyframe {
                    keyframe_due = None;
                    stats.keyframes.fetch_add(1, Relaxed);
                    if let Some(sps) = unit.sps.clone().map(|r| &au[r]) {
                        let codec = hevc::codec_string(sps);
                        let (width, height) = hevc::display_size(sps).unwrap_or((0, 0));
                        info.send_if_modified(|cur| {
                            let next = StreamInfo { width, height, codec: codec.clone() };
                            let changed = *cur != next;
                            *cur = next;
                            changed
                        });
                        if codec.is_some() && codec != announced {
                            hub.broadcast_codec(Bytes::from(envelope::codec(codec.as_deref().unwrap())));
                            announced = codec;
                        }
                    }
                    want_keyframe = false;
                }
                if want_keyframe { au.clear(); continue }

                let duration_us = last_ts
                    .map(|t| pkt.timestamp.wrapping_sub(t) as u64 * 1_000_000 / RTP_CLOCK)
                    .unwrap_or(16_667);
                last_ts = Some(pkt.timestamp);
                sequence += 1;
                let mut chunk = envelope::timing(clock.elapsed().as_micros() as u64, duration_us, sequence);
                let tag = if unit.keyframe { envelope::TAG_KEYFRAME } else { envelope::TAG_DELTA };
                chunk.extend_from_slice(&envelope::wrap(tag, &au));
                let chunk = Bytes::from(chunk);
                hub.broadcast(if unit.keyframe { Chunk::Keyframe(chunk) } else { Chunk::Delta(chunk) });
                au.clear();

                frames = frames.wrapping_add(1);
                stats.frames.fetch_add(1, Relaxed);
                stats.cadence.lock().unwrap().record(Instant::now());
                let _ = video.send_to(DEVICE_VIDEO_PORT, build_frame_ack(our_ssrc, pkt.timestamp)).await;
            }
            _ = audio.recv() => {} // drained: the session needs it, nobody plays it
            _ = rctl.tick() => {
                if media_ssrc.is_some() {
                    let ms = clock.elapsed().as_millis() as u16;
                    let _ = video.send_to(DEVICE_VIDEO_PORT, build_rctl(our_ssrc, ms, frames, highest_seq)).await;
                }
            }
            _ = liveness.tick() => {
                if let Some(ssrc) = media_ssrc {
                    let _ = video.send_to(DEVICE_VIDEO_PORT, build_liveness(our_ssrc, "headless-serve-sim", &[block(ssrc, highest_seq)])).await;
                }
            }
            _ = hub.keyframe_wanted() => {
                if let Some(ssrc) = media_ssrc {
                    stats.keyframe_requests.fetch_add(1, Relaxed);
                    fir_seq = fir_seq.wrapping_add(1);
                    let req = build_keyframe_request(our_ssrc, "headless-serve-sim", ssrc, &[block(ssrc, highest_seq)], fir_seq);
                    let _ = video.send_to(DEVICE_VIDEO_PORT, req).await;
                    keyframe_due.get_or_insert_with(|| tokio::time::Instant::now() + KEYFRAME_TIMEOUT);
                }
            }
            _ = tokio::time::sleep_until(keyframe_due.unwrap_or_else(tokio::time::Instant::now)), if keyframe_due.is_some() => {
                eprintln!("[video] keyframe request unanswered; restarting the stream for one");
                break Ok(());
            }
            _ = tokio::time::sleep(Duration::from_millis(250)), if !hub.has_viewers() => {}
        }
    };
    let _ = client.stop_media_stream().await;
    eprintln!("[video] stream stopped");
    result
}

fn block(ssrc: u32, highest_seq: u16) -> ReportBlock {
    ReportBlock {
        source_ssrc: ssrc,
        fraction_lost: 0,
        cumulative_lost: 0,
        highest_seq: highest_seq as u32,
        jitter: 0,
        lsr: 0,
        dlsr: 0,
    }
}
