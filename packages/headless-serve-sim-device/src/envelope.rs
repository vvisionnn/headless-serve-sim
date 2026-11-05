//! The `/stream.avcc` wire envelope shared with the simulator helper:
//! `[len:u32 BE][tag:u8][payload]`, where `len` covers the tag and payload.

pub const TAG_KEYFRAME: u8 = 0x02;
pub const TAG_DELTA: u8 = 0x03;
pub const TAG_TIMING: u8 = 0x08;
/// Codec announcement: the payload is an RFC 6381 codec string, and the
/// pictures that follow are Annex-B with in-band parameter sets, so the
/// decoder is configured without a description record. Physical devices only.
pub const TAG_CODEC: u8 = 0x09;

pub fn wrap(tag: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(5 + payload.len());
    out.extend_from_slice(&(payload.len() as u32 + 1).to_be_bytes());
    out.push(tag);
    out.extend_from_slice(payload);
    out
}

pub fn codec(codec: &str) -> Vec<u8> {
    wrap(TAG_CODEC, codec.as_bytes())
}

/// Host-clock timestamp and nominal duration in microseconds, then the
/// encoded sequence number; queued immediately before its picture.
pub fn timing(timestamp_us: u64, duration_us: u64, sequence: u64) -> Vec<u8> {
    let mut payload = [0u8; 24];
    payload[..8].copy_from_slice(&timestamp_us.to_be_bytes());
    payload[8..16].copy_from_slice(&duration_us.to_be_bytes());
    payload[16..].copy_from_slice(&sequence.to_be_bytes());
    wrap(TAG_TIMING, &payload)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wraps_payload_with_length_covering_tag() {
        assert_eq!(wrap(TAG_KEYFRAME, &[0xaa, 0xbb]), vec![0, 0, 0, 3, 0x02, 0xaa, 0xbb]);
    }

    #[test]
    fn codec_announcement_carries_the_codec_string() {
        let chunk = codec("hvc1.1.6.L153.B0");
        assert_eq!(&chunk[..5], &[0, 0, 0, 17, TAG_CODEC]);
        assert_eq!(&chunk[5..], b"hvc1.1.6.L153.B0");
    }

    #[test]
    fn timing_is_three_big_endian_u64s() {
        let chunk = timing(1, 16_667, 7);
        assert_eq!(chunk.len(), 5 + 24);
        assert_eq!(chunk[4], TAG_TIMING);
        assert_eq!(&chunk[5..13], &1u64.to_be_bytes());
        assert_eq!(&chunk[13..21], &16_667u64.to_be_bytes());
        assert_eq!(&chunk[21..29], &7u64.to_be_bytes());
    }
}
