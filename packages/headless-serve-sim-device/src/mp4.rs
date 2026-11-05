//! A minimal MP4 writer for the device's HEVC stream: samples are appended to
//! `mdat` as they arrive and the index (`moov`) is written on finish, so a
//! recording costs no memory beyond a few numbers per frame.

use std::io::{self, Seek, SeekFrom, Write};

use crate::hevc;

const NAL_VPS: u8 = 32;
const NAL_SPS: u8 = 33;
const NAL_PPS: u8 = 34;
/// Sample times are kept in microseconds.
const TIMESCALE: u32 = 1_000_000;
const MOVIE_TIMESCALE: u32 = 1000;
/// The last frame has no successor to measure against: one 60 Hz frame.
pub const LAST_FRAME_US: u32 = 16_667;

pub struct Summary {
    pub frames: usize,
    pub duration_us: u64,
}

struct Params {
    vps: Vec<u8>,
    sps: Vec<u8>,
    pps: Vec<u8>,
}

pub struct Mp4Writer<W: Write + Seek> {
    out: W,
    mdat_at: u64,
    mdat_len: u64,
    rotation: u32,
    params: Option<Params>,
    sizes: Vec<u32>,
    times: Vec<u64>,
    keyframes: Vec<u32>,
}

fn nal_type(nal: &[u8]) -> u8 {
    nal.first().map_or(0, |h| (h >> 1) & 0x3f)
}

fn boxed(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
    let mut b = Vec::with_capacity(8 + body.len());
    b.extend_from_slice(&(8 + body.len() as u32).to_be_bytes());
    b.extend_from_slice(kind);
    b.extend_from_slice(body);
    b
}

fn full(kind: &[u8; 4], version_flags: u32, body: &[u8]) -> Vec<u8> {
    boxed(kind, &[&version_flags.to_be_bytes()[..], body].concat())
}

fn be32(v: u32) -> [u8; 4] {
    v.to_be_bytes()
}

impl<W: Write + Seek> Mp4Writer<W> {
    /// `rotation` is the clockwise turn, in degrees, that shows the picture upright.
    pub fn new(mut out: W, rotation: u32) -> io::Result<Self> {
        let ftyp = boxed(b"ftyp", &[&b"isom"[..], &be32(0x200), b"isomiso2mp41"].concat());
        out.write_all(&ftyp)?;
        let mdat_at = ftyp.len() as u64;
        out.write_all(&[0, 0, 0, 8])?;
        out.write_all(b"mdat")?;
        Ok(Mp4Writer {
            out,
            mdat_at,
            mdat_len: 8,
            rotation,
            params: None,
            sizes: Vec::new(),
            times: Vec::new(),
            keyframes: Vec::new(),
        })
    }

    /// Append one Annex-B access unit taken at `timestamp_us`. Recording starts
    /// at the first keyframe that carries its parameter sets.
    pub fn push(&mut self, au: &[u8], timestamp_us: u64, keyframe: bool) -> io::Result<()> {
        let nals: Vec<&[u8]> = hevc::nal_ranges(au).map(|r| &au[r]).collect();
        if self.params.is_none() {
            let get = |t| nals.iter().find(|n| nal_type(n) == t).map(|n| n.to_vec());
            match (keyframe, get(NAL_VPS), get(NAL_SPS), get(NAL_PPS)) {
                (true, Some(vps), Some(sps), Some(pps)) => self.params = Some(Params { vps, sps, pps }),
                _ => return Ok(()),
            }
        }
        let mut size = 0u32;
        for nal in nals
            .iter()
            .filter(|n| !matches!(nal_type(n), NAL_VPS | NAL_SPS | NAL_PPS))
        {
            self.out.write_all(&be32(nal.len() as u32))?;
            self.out.write_all(nal)?;
            size += 4 + nal.len() as u32;
        }
        self.mdat_len += size as u64;
        self.sizes.push(size);
        self.times.push(timestamp_us);
        if keyframe {
            self.keyframes.push(self.sizes.len() as u32);
        }
        Ok(())
    }

    fn durations(&self) -> Vec<u32> {
        let mut d: Vec<u32> = self
            .times
            .windows(2)
            .map(|w| w[1].saturating_sub(w[0]).max(1) as u32)
            .collect();
        if !self.times.is_empty() {
            d.push(LAST_FRAME_US);
        }
        d
    }

    /// The turn is known only once the stream has described its picture.
    pub fn set_rotation(&mut self, rotation: u32) {
        self.rotation = rotation;
    }

    /// Close `mdat` and write the index. A recording with no keyframe has no video.
    pub fn finish(mut self) -> io::Result<(W, Summary)> {
        let end = self.out.stream_position()?;
        self.out.seek(SeekFrom::Start(self.mdat_at))?;
        self.out.write_all(&be32(self.mdat_len as u32))?;
        self.out.seek(SeekFrom::Start(end))?;
        let durations = self.durations();
        let total: u64 = durations.iter().map(|&d| d as u64).sum();
        if let Some(params) = &self.params {
            let moov = self.moov(params, &durations, total);
            self.out.write_all(&moov)?;
        }
        self.out.flush()?;
        Ok((
            self.out,
            Summary {
                frames: self.sizes.len(),
                duration_us: total,
            },
        ))
    }

    fn matrix(&self, width: u32, height: u32) -> Vec<u8> {
        const ONE: u32 = 0x0001_0000;
        const MINUS_ONE: u32 = 0xFFFF_0000;
        let (a, b, c, d, tx, ty) = match self.rotation {
            90 => (0, ONE, MINUS_ONE, 0, height << 16, 0),
            180 => (MINUS_ONE, 0, 0, MINUS_ONE, width << 16, height << 16),
            270 => (0, MINUS_ONE, ONE, 0, 0, width << 16),
            _ => (ONE, 0, 0, ONE, 0, 0),
        };
        [a, b, 0, c, d, 0, tx, ty, 0x4000_0000]
            .iter()
            .flat_map(|v| be32(*v))
            .collect()
    }

    fn moov(&self, p: &Params, durations: &[u32], total_us: u64) -> Vec<u8> {
        let (width, height) = hevc::display_size(&p.sps).unwrap_or((0, 0));
        let movie_duration = (total_us * MOVIE_TIMESCALE as u64 / TIMESCALE as u64) as u32;
        let n = self.sizes.len() as u32;

        let mut mvhd = Vec::new();
        mvhd.extend_from_slice(&[0; 8]); // creation, modification
        mvhd.extend_from_slice(&be32(MOVIE_TIMESCALE));
        mvhd.extend_from_slice(&be32(movie_duration));
        mvhd.extend_from_slice(&be32(0x0001_0000)); // rate
        mvhd.extend_from_slice(&[0x01, 0x00, 0, 0]); // volume, reserved
        mvhd.extend_from_slice(&[0; 8]);
        [0x0001_0000u32, 0, 0, 0, 0x0001_0000, 0, 0, 0, 0x4000_0000]
            .iter()
            .for_each(|v| mvhd.extend_from_slice(&be32(*v)));
        mvhd.extend_from_slice(&[0; 24]); // pre_defined
        mvhd.extend_from_slice(&be32(2)); // next track id

        let mut tkhd = Vec::new();
        tkhd.extend_from_slice(&[0; 8]);
        tkhd.extend_from_slice(&be32(1)); // track id
        tkhd.extend_from_slice(&[0; 4]);
        tkhd.extend_from_slice(&be32(movie_duration));
        tkhd.extend_from_slice(&[0; 8]);
        tkhd.extend_from_slice(&[0; 8]); // layer, alternate group, volume, reserved
        tkhd.extend_from_slice(&self.matrix(width, height));
        tkhd.extend_from_slice(&be32(width << 16));
        tkhd.extend_from_slice(&be32(height << 16));

        let mut mdhd = Vec::new();
        mdhd.extend_from_slice(&[0; 8]);
        mdhd.extend_from_slice(&be32(TIMESCALE));
        mdhd.extend_from_slice(&be32(total_us as u32));
        mdhd.extend_from_slice(&[0x55, 0xc4, 0, 0]); // language "und"

        let hdlr = [&[0u8; 4][..], b"vide", &[0; 12], b"Video\0"].concat();
        let vmhd = [0u8; 8];
        let dref = full(b"dref", 0, &[&be32(1)[..], &full(b"url ", 1, &[])].concat());

        let mut runs: Vec<(u32, u32)> = Vec::new();
        for &d in durations {
            match runs.last_mut() {
                Some((count, delta)) if *delta == d => *count += 1,
                _ => runs.push((1, d)),
            }
        }
        let mut stts = be32(runs.len() as u32).to_vec();
        for (count, delta) in &runs {
            stts.extend_from_slice(&be32(*count));
            stts.extend_from_slice(&be32(*delta));
        }

        let mut stss = be32(self.keyframes.len() as u32).to_vec();
        self.keyframes.iter().for_each(|k| stss.extend_from_slice(&be32(*k)));
        let mut stsz = [be32(0), be32(n)].concat();
        self.sizes.iter().for_each(|s| stsz.extend_from_slice(&be32(*s)));
        let stsc = [be32(1), be32(1), be32(n), be32(1)].concat();
        let stco = [be32(1), be32(self.mdat_at as u32 + 8)].concat();

        let stbl = [
            full(
                b"stsd",
                0,
                &[&be32(1)[..], &self.sample_entry(p, width, height)].concat(),
            ),
            full(b"stts", 0, &stts),
            full(b"stss", 0, &stss),
            full(b"stsc", 0, &stsc),
            full(b"stsz", 0, &stsz),
            full(b"stco", 0, &stco),
        ]
        .concat();
        let minf = [full(b"vmhd", 1, &vmhd), boxed(b"dinf", &dref), boxed(b"stbl", &stbl)].concat();
        let mdia = [full(b"mdhd", 0, &mdhd), full(b"hdlr", 0, &hdlr), boxed(b"minf", &minf)].concat();
        let trak = [full(b"tkhd", 3, &tkhd), boxed(b"mdia", &mdia)].concat();
        boxed(b"moov", &[full(b"mvhd", 0, &mvhd), boxed(b"trak", &trak)].concat())
    }

    fn sample_entry(&self, p: &Params, width: u32, height: u32) -> Vec<u8> {
        let mut e = Vec::new();
        e.extend_from_slice(&[0; 6]);
        e.extend_from_slice(&1u16.to_be_bytes()); // data reference index
        e.extend_from_slice(&[0; 16]);
        e.extend_from_slice(&(width as u16).to_be_bytes());
        e.extend_from_slice(&(height as u16).to_be_bytes());
        e.extend_from_slice(&be32(0x0048_0000));
        e.extend_from_slice(&be32(0x0048_0000));
        e.extend_from_slice(&[0; 4]);
        e.extend_from_slice(&1u16.to_be_bytes()); // frame count
        e.extend_from_slice(&[0; 32]); // compressor name
        e.extend_from_slice(&0x0018u16.to_be_bytes()); // depth
        e.extend_from_slice(&0xFFFFu16.to_be_bytes());
        e.extend_from_slice(&boxed(b"hvcC", &hvcc(p)));
        boxed(b"hvc1", &e)
    }
}

/// HEVCDecoderConfigurationRecord (ISO/IEC 14496-15 §8.3.3) for an 8-bit
/// 4:2:0 stream, its profile copied from the SPS.
fn hvcc(p: &Params) -> Vec<u8> {
    let sps = hevc::rbsp(&p.sps);
    // NAL header (2), then vps id / max sub layers / nesting (1), then the general PTL (12).
    let ptl = sps.get(3..15).map(<[u8]>::to_vec).unwrap_or_else(|| vec![0; 12]);
    let mut c = vec![1];
    c.extend_from_slice(&ptl[..12]); // profile byte, 4 compat, 6 constraint, level
    c.extend_from_slice(&[0xF0, 0x00]); // min_spatial_segmentation_idc
    c.push(0xFC); // parallelismType
    c.push(0xFD); // chroma_format_idc 1
    c.push(0xF8); // bit_depth_luma_minus8 0
    c.push(0xF8); // bit_depth_chroma_minus8 0
    c.extend_from_slice(&[0, 0]); // avgFrameRate
    c.push(0x0F); // numTemporalLayers 1, nested, 4-byte lengths
    c.push(3);
    for nal in [&p.vps, &p.sps, &p.pps] {
        c.push(0x80 | nal_type(nal));
        c.extend_from_slice(&1u16.to_be_bytes());
        c.extend_from_slice(&(nal.len() as u16).to_be_bytes());
        c.extend_from_slice(nal);
    }
    c
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    const IPAD_SPS: &str =
        "420101016000000300b00000030000030099a0015c2007a162023b914842e7f13f0bfa1bf50ffaa08fd54a6e04040401";
    const VPS: &[u8] = &[0x40, 0x01, 0x0c, 0x01];
    const PPS: &[u8] = &[0x44, 0x01, 0xc1, 0x72];

    fn hex(s: &str) -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }

    fn annexb(nals: &[&[u8]]) -> Vec<u8> {
        nals.iter().flat_map(|n| [&[0, 0, 0, 1][..], n].concat()).collect()
    }

    fn idr() -> Vec<u8> {
        annexb(&[VPS, &hex(IPAD_SPS), PPS, &[0x26, 0x01, 0xaa, 0xbb]])
    }

    fn delta() -> Vec<u8> {
        annexb(&[&[0x02, 0x01, 0xcc]])
    }

    /// Top-level and nested boxes by path, e.g. "moov/trak/mdia/minf/stbl/stsz".
    fn find<'a>(mut data: &'a [u8], path: &str) -> Option<&'a [u8]> {
        const CONTAINERS: [&str; 6] = ["moov", "trak", "mdia", "minf", "stbl", "dinf"];
        let mut parts = path.split('/').peekable();
        while let Some(want) = parts.next() {
            let mut found = None;
            let mut rest = data;
            while rest.len() >= 8 {
                let size = u32::from_be_bytes(rest[..4].try_into().unwrap()) as usize;
                let kind = std::str::from_utf8(&rest[4..8]).unwrap_or("");
                if kind == want {
                    found = Some(&rest[8..size]);
                    break;
                }
                rest = &rest[size..];
            }
            let body = found?;
            if parts.peek().is_none() {
                return Some(body);
            }
            assert!(CONTAINERS.contains(&want));
            data = body;
        }
        None
    }

    fn u32_at(b: &[u8], i: usize) -> u32 {
        u32::from_be_bytes(b[i..i + 4].try_into().unwrap())
    }

    fn record(frames: &[(Vec<u8>, u64, bool)]) -> (Vec<u8>, Summary) {
        let mut w = Mp4Writer::new(Cursor::new(Vec::new()), 90).unwrap();
        for (au, ts, key) in frames {
            w.push(au, *ts, *key).unwrap();
        }
        let (out, summary) = w.finish().unwrap();
        (out.into_inner(), summary)
    }

    #[test]
    fn frames_before_the_first_keyframe_are_dropped() {
        let (_, summary) = record(&[(delta(), 0, false), (idr(), 16_000, true), (delta(), 32_000, false)]);
        assert_eq!(summary.frames, 2);
    }

    #[test]
    fn samples_are_length_prefixed_without_parameter_sets() {
        let (mp4, _) = record(&[(idr(), 0, true), (delta(), 16_667, false)]);
        let stsz = find(&mp4, "moov/trak/mdia/minf/stbl/stsz").unwrap();
        assert_eq!(u32_at(stsz, 8), 2, "sample count");
        assert_eq!(u32_at(stsz, 12), 4 + 4, "the IDR slice alone");
        assert_eq!(u32_at(stsz, 16), 4 + 3);
        let mdat = find(&mp4, "mdat").unwrap();
        assert_eq!(
            mdat,
            [
                &[0, 0, 0, 4, 0x26, 0x01, 0xaa, 0xbb][..],
                &[0, 0, 0, 3, 0x02, 0x01, 0xcc]
            ]
            .concat()
        );
    }

    #[test]
    fn parameter_sets_and_profile_go_in_the_sample_entry() {
        let (mp4, _) = record(&[(idr(), 0, true)]);
        let stsd = find(&mp4, "moov/trak/mdia/minf/stbl/stsd").unwrap();
        let hvc1 = &stsd[8..];
        assert_eq!(&hvc1[4..8], b"hvc1");
        assert_eq!(u16::from_be_bytes([hvc1[8 + 24], hvc1[8 + 25]]), 2784, "coded width");
        let hvcc = &hvc1[8 + 78..];
        assert_eq!(&hvcc[4..8], b"hvcC");
        let c = &hvcc[8..];
        assert_eq!(c[0], 1, "configuration version");
        assert_eq!(c[1] & 0x1f, 1, "Main profile");
        assert_eq!(c[12], 153, "level 5.1");
        assert_eq!(c[22], 3, "VPS, SPS and PPS arrays");
        assert_eq!(c[23] & 0x3f, 32);
        assert_eq!(&c[26..28], &[0, VPS.len() as u8]);
        assert_eq!(&c[28..32], VPS);
    }

    #[test]
    fn durations_follow_timestamps_and_keyframes_are_indexed() {
        let (mp4, summary) = record(&[(idr(), 0, true), (delta(), 20_000, false), (idr(), 50_000, true)]);
        let stts = find(&mp4, "moov/trak/mdia/minf/stbl/stts").unwrap();
        // (count, delta) runs in microseconds: 20 ms, 30 ms, then a nominal last frame.
        assert_eq!(u32_at(stts, 4), 3);
        assert_eq!((u32_at(stts, 8), u32_at(stts, 12)), (1, 20_000));
        assert_eq!((u32_at(stts, 16), u32_at(stts, 20)), (1, 30_000));
        let stss = find(&mp4, "moov/trak/mdia/minf/stbl/stss").unwrap();
        assert_eq!((u32_at(stss, 4), u32_at(stss, 8), u32_at(stss, 12)), (2, 1, 3));
        assert_eq!(summary.duration_us, 50_000 + LAST_FRAME_US as u64);
    }

    #[test]
    fn a_quarter_turn_is_recorded_as_the_display_matrix() {
        let (mp4, _) = record(&[(idr(), 0, true)]);
        let tkhd = find(&mp4, "moov/trak/tkhd").unwrap();
        let m = &tkhd[40..76];
        assert_eq!(u32_at(m, 4), 0x0001_0000, "b");
        assert_eq!(u32_at(m, 12), 0xFFFF_0000, "c");
        assert_eq!(u32_at(m, 24), 1952 << 16, "tx = coded height");
    }

    #[test]
    fn the_turn_can_be_settled_when_finishing() {
        let mut w = Mp4Writer::new(Cursor::new(Vec::new()), 0).unwrap();
        w.push(&idr(), 0, true).unwrap();
        w.set_rotation(90);
        let mp4 = w.finish().unwrap().0.into_inner();
        let tkhd = find(&mp4, "moov/trak/tkhd").unwrap();
        assert_eq!(u32_at(&tkhd[40..76], 4), 0x0001_0000);
    }

    #[test]
    fn mdat_size_covers_its_samples() {
        let (mp4, _) = record(&[(idr(), 0, true), (delta(), 16_000, false)]);
        let ftyp_size = u32_at(&mp4, 0) as usize;
        assert_eq!(&mp4[4..8], b"ftyp");
        assert_eq!(&mp4[ftyp_size + 4..ftyp_size + 8], b"mdat");
        assert_eq!(u32_at(&mp4, ftyp_size) as usize, 8 + 8 + 7);
    }
}
