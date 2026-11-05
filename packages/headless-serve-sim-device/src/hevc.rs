//! HEVC bitstream helpers for passing the device's Annex-B stream straight
//! to WebCodecs: NAL classification and the RFC 6381 codec string.

use std::ops::Range;

const NAL_SPS: u8 = 33;

/// What the forwarding path needs to know about one Annex-B access unit.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct AccessUnit {
    /// Contains an IRAP picture (BLA/IDR/CRA): a decoder can start here.
    pub keyframe: bool,
    /// Byte range of the SPS NAL (header included, start code excluded).
    pub sps: Option<Range<usize>>,
}

impl AccessUnit {
    pub fn scan(au: &[u8]) -> Self {
        let mut info = AccessUnit::default();
        for nal in nal_ranges(au) {
            let Some(&head) = au.get(nal.start) else { continue };
            match (head >> 1) & 0x3f {
                16..=21 => info.keyframe = true,
                NAL_SPS if info.sps.is_none() => info.sps = Some(nal),
                _ => {}
            }
        }
        info
    }
}

/// NAL payload ranges of an Annex-B buffer (3- or 4-byte start codes).
pub(crate) fn nal_ranges(buf: &[u8]) -> impl Iterator<Item = Range<usize>> + '_ {
    let mut starts = Vec::new();
    let mut i = 0;
    while i + 3 <= buf.len() {
        if buf[i] == 0 && buf[i + 1] == 0 && buf[i + 2] == 1 {
            starts.push(i + 3);
            i += 3;
        } else {
            i += 1;
        }
    }
    let ends: Vec<usize> = starts
        .iter()
        .skip(1)
        .map(|&s| {
            let mut e = s - 3;
            // A 4-byte start code's leading zero belongs to it, not the payload.
            if e > 0 && buf[e - 1] == 0 {
                e -= 1;
            }
            e
        })
        .chain(std::iter::once(buf.len()))
        .collect();
    starts.into_iter().zip(ends).map(|(s, e)| s..e)
}

/// RBSP of a NAL unit: the payload with emulation-prevention bytes removed.
pub(crate) fn rbsp(nal: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(nal.len());
    let mut zeros = 0;
    for &b in nal {
        if zeros >= 2 && b == 0x03 {
            zeros = 0;
            continue;
        }
        zeros = if b == 0 { zeros + 1 } else { 0 };
        out.push(b);
    }
    out
}

struct Bits<'a> {
    data: &'a [u8],
    pos: usize,
}

impl Bits<'_> {
    fn bit(&mut self) -> Option<u32> {
        let byte = *self.data.get(self.pos / 8)?;
        let v = (byte >> (7 - self.pos % 8)) & 1;
        self.pos += 1;
        Some(v as u32)
    }

    fn bits(&mut self, n: u32) -> Option<u32> {
        (0..n).try_fold(0, |acc, _| Some(acc << 1 | self.bit()?))
    }

    /// Exp-Golomb unsigned.
    fn ue(&mut self) -> Option<u32> {
        let mut zeros = 0;
        while self.bit()? == 0 {
            zeros += 1;
            if zeros > 31 {
                return None;
            }
        }
        Some((1 << zeros) - 1 + self.bits(zeros)?)
    }
}

/// Displayed picture size (conformance window applied) from an SPS NAL.
/// Only single-sub-layer streams, which is what the device sends.
pub fn display_size(sps: &[u8]) -> Option<(u32, u32)> {
    let p = rbsp(sps);
    let max_sub_layers_minus1 = (p.get(2)? >> 1) & 0x7;
    if max_sub_layers_minus1 != 0 {
        return None;
    }
    let mut r = Bits { data: &p, pos: 15 * 8 };
    r.ue()?; // sps_seq_parameter_set_id
    let chroma_format_idc = r.ue()?;
    if chroma_format_idc == 3 {
        r.bit()?; // separate_colour_plane_flag
    }
    let (mut w, mut h) = (r.ue()?, r.ue()?);
    if r.bit()? == 1 {
        let (sub_w, sub_h) = match chroma_format_idc {
            1 => (2, 2),
            2 => (2, 1),
            _ => (1, 1),
        };
        let (left, right, top, bottom) = (r.ue()?, r.ue()?, r.ue()?, r.ue()?);
        w = w.checked_sub((left + right) * sub_w)?;
        h = h.checked_sub((top + bottom) * sub_h)?;
    }
    Some((w, h))
}

/// The `hvc1.…` codec string (ISO/IEC 14496-15 Annex E) WebCodecs needs to
/// configure a decoder, read from the general profile_tier_level of an SPS NAL
/// (including its two-byte NAL header).
pub fn codec_string(sps: &[u8]) -> Option<String> {
    let p = rbsp(sps);
    // NAL header (2) + vps id / max sub layers / nesting (1) + general PTL (12).
    let ptl = p.get(3..15)?;
    let profile_space = ptl[0] >> 6;
    let tier_high = ptl[0] & 0x20 != 0;
    let profile_idc = ptl[0] & 0x1f;
    let compat = u32::from_be_bytes([ptl[1], ptl[2], ptl[3], ptl[4]]).reverse_bits();
    let constraints = &ptl[5..11];
    let level_idc = ptl[11];

    let space = match profile_space {
        0 => "",
        1 => "A",
        2 => "B",
        _ => "C",
    };
    let mut s = format!(
        "hvc1.{space}{profile_idc}.{compat:X}.{}{level_idc}",
        if tier_high { 'H' } else { 'L' }
    );
    let used = constraints.iter().rposition(|&b| b != 0).map_or(0, |i| i + 1);
    for b in &constraints[..used] {
        s.push_str(&format!(".{b:X}"));
    }
    Some(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The SPS an iPad Pro 11" (iPadOS 27.2) sent over displayservice.
    const IPAD_SPS: &str =
        "420101016000000300b00000030000030099a0015c2007a162023b914842e7f13f0bfa1bf50ffaa08fd54a6e04040401";

    fn hex(s: &str) -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }

    fn annexb(nals: &[&[u8]]) -> Vec<u8> {
        let mut out = Vec::new();
        for n in nals {
            out.extend_from_slice(&[0, 0, 0, 1]);
            out.extend_from_slice(n);
        }
        out
    }

    #[test]
    fn keyframe_access_unit_exposes_its_sps() {
        let sps = hex(IPAD_SPS);
        // AUD(35), VPS(32), SPS(33), PPS(34), IDR_N_LP(20)
        let au = annexb(&[
            &[0x46, 0x01, 0x10],
            &[0x40, 0x01, 0x0c],
            &sps,
            &[0x44, 0x01, 0xc0],
            &[0x28, 0x01, 0xaf],
        ]);
        let info = AccessUnit::scan(&au);
        assert!(info.keyframe);
        assert_eq!(info.sps.map(|r| &au[r]), Some(&sps[..]));
    }

    #[test]
    fn trailing_picture_is_a_delta() {
        // AUD(35), TRAIL_R(1) behind a three-byte start code
        let au = [0, 0, 0, 1, 0x46, 0x01, 0x10, 0, 0, 1, 0x02, 0x01, 0xd0];
        let info = AccessUnit::scan(&au);
        assert!(!info.keyframe);
        assert!(info.sps.is_none());
    }

    #[test]
    fn display_size_from_sps() {
        assert_eq!(display_size(&hex(IPAD_SPS)), Some((2784, 1952)));
    }

    #[test]
    fn codec_string_from_main_profile_sps() {
        assert_eq!(codec_string(&hex(IPAD_SPS)).unwrap(), "hvc1.1.6.L153.B0");
    }
}
