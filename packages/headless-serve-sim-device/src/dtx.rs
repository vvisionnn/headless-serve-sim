//! DTX, the framing behind the device's instruments-style services: a
//! 32-byte message header, a 16-byte payload header, an "aux" argument list
//! and an archived payload (the selector of a call).

use std::collections::HashMap;

use bytes::{Buf, BytesMut};

const MAGIC: u32 = 0x1F3D5B79;
const HEADER: usize = 32;
const PAYLOAD_HEADER: usize = 16;
/// A method invocation whose payload is the archived selector.
const TYPE_CALL: u32 = 2;
/// Aux list entry types.
const AUX_SEPARATOR: u32 = 0x0A;
const AUX_OBJECT: u32 = 2;
const AUX_U32: u32 = 3;
const AUX_I64: u32 = 4;
const AUX_U64: u32 = 6;

#[derive(Debug, Clone, PartialEq)]
pub struct Message {
    pub id: u32,
    pub conv: u32,
    pub channel: i32,
    pub expects_reply: bool,
    pub msg_type: u32,
    /// The archived (object) arguments, in order.
    pub aux: Vec<Vec<u8>>,
    pub data: Vec<u8>,
}

fn frame(id: u32, conv: u32, channel: i32, expects_reply: bool, msg_type: u32, aux: &[u8], data: &[u8]) -> Vec<u8> {
    let payload_len = PAYLOAD_HEADER + aux.len() + data.len();
    let mut out = Vec::with_capacity(HEADER + payload_len);
    for v in [MAGIC, HEADER as u32] {
        out.extend(v.to_le_bytes());
    }
    out.extend(0u16.to_le_bytes()); // fragment index
    out.extend(1u16.to_le_bytes()); // fragment count
    for v in [payload_len as u32, id, conv] {
        out.extend(v.to_le_bytes());
    }
    out.extend(channel.to_le_bytes());
    out.extend(u32::from(expects_reply).to_le_bytes());
    out.extend(msg_type.to_le_bytes());
    out.extend((aux.len() as u32).to_le_bytes());
    out.extend(((aux.len() + data.len()) as u64).to_le_bytes());
    out.extend_from_slice(aux);
    out.extend_from_slice(data);
    out
}

/// A method call on the root channel: `selector` and each argument are
/// already-archived objects.
pub fn call(id: u32, selector: &[u8], args: &[Vec<u8>], expects_reply: bool) -> Vec<u8> {
    let mut aux = Vec::new();
    if !args.is_empty() {
        let mut body = Vec::new();
        for a in args {
            for v in [AUX_SEPARATOR, AUX_OBJECT, a.len() as u32] {
                body.extend(v.to_le_bytes());
            }
            body.extend_from_slice(a);
        }
        for v in [0x1F0u32, 0, body.len() as u32, 0] {
            aux.extend(v.to_le_bytes());
        }
        aux.extend(body);
    }
    frame(id, 0, 0, expects_reply, TYPE_CALL, &aux, selector)
}

/// The empty reply that acknowledges a call the device made.
pub fn ack(m: &Message) -> Vec<u8> {
    frame(m.id, m.conv + 1, m.channel, false, 0, &[], &[])
}

fn u32_at(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(b[at..at + 4].try_into().unwrap())
}

fn parse_aux(b: &[u8]) -> Vec<Vec<u8>> {
    let mut out = Vec::new();
    let mut i = 16; // aux header
    while i + 4 <= b.len() {
        let t = u32_at(b, i);
        i += 4;
        let skip = match t {
            AUX_SEPARATOR => 0,
            AUX_OBJECT if i + 4 <= b.len() => {
                let n = u32_at(b, i) as usize;
                let Some(obj) = b.get(i + 4..i + 4 + n) else { break };
                out.push(obj.to_vec());
                4 + n
            }
            AUX_U32 => 4,
            AUX_I64 | AUX_U64 => 8,
            _ => break,
        };
        i += skip;
    }
    out
}

/// Turns a byte stream into messages, reassembling fragmented ones.
#[derive(Default)]
pub struct Decoder {
    buf: BytesMut,
    fragments: HashMap<u32, Vec<u8>>,
}

impl Decoder {
    pub fn push(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
    }

    pub fn next(&mut self) -> Option<Result<Message, String>> {
        loop {
            if self.buf.len() < HEADER {
                return None;
            }
            let h = &self.buf[..HEADER];
            if u32_at(h, 0) != MAGIC {
                self.buf.clear();
                return Some(Err("stream lost DTX framing".into()));
            }
            let header_len = (u32_at(h, 4) as usize).max(HEADER);
            let index = u16::from_le_bytes([h[8], h[9]]);
            let count = u16::from_le_bytes([h[10], h[11]]);
            let len = u32_at(h, 12) as usize;
            let (id, conv) = (u32_at(h, 16), u32_at(h, 20));
            let channel = u32_at(h, 24) as i32;
            let expects_reply = u32_at(h, 28) != 0;
            if count > 1 && index == 0 {
                // Header-only first fragment; its length is the whole message.
                self.buf.advance(header_len);
                self.fragments.insert(id, Vec::with_capacity(len));
                continue;
            }
            if self.buf.len() < header_len + len {
                return None;
            }
            self.buf.advance(header_len);
            let chunk = self.buf.split_to(len);
            let body = if count > 1 {
                let whole = self.fragments.entry(id).or_default();
                whole.extend_from_slice(&chunk);
                if index + 1 < count {
                    continue;
                }
                self.fragments.remove(&id).unwrap_or_default()
            } else {
                chunk.to_vec()
            };
            let (msg_type, aux, data) = if body.len() >= PAYLOAD_HEADER {
                let aux_len = (u32_at(&body, 4) as usize).min(body.len() - PAYLOAD_HEADER);
                let aux = &body[PAYLOAD_HEADER..PAYLOAD_HEADER + aux_len];
                (
                    u32_at(&body, 0),
                    parse_aux(aux),
                    body[PAYLOAD_HEADER + aux_len..].to_vec(),
                )
            } else {
                (0, Vec::new(), Vec::new())
            };
            return Some(Ok(Message {
                id,
                conv,
                channel,
                expects_reply,
                msg_type,
                aux,
                data,
            }));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode_all(bytes: &[u8]) -> Vec<Message> {
        let mut d = Decoder::default();
        d.push(bytes);
        std::iter::from_fn(|| d.next()).map(Result::unwrap).collect()
    }

    #[test]
    fn a_call_decodes_to_its_selector_arguments_and_header() {
        let bytes = call(
            7,
            b"selector-archive",
            &[b"arg-one".to_vec(), b"arg-two".to_vec()],
            true,
        );
        let msgs = decode_all(&bytes);
        assert_eq!(msgs.len(), 1);
        let m = &msgs[0];
        assert_eq!((m.id, m.conv, m.channel, m.expects_reply), (7, 0, 0, true));
        assert_eq!(m.data, b"selector-archive");
        assert_eq!(m.aux, vec![b"arg-one".to_vec(), b"arg-two".to_vec()]);
    }

    #[test]
    fn a_message_split_across_reads_decodes_once_complete() {
        let bytes = call(1, b"sel", &[b"x".to_vec()], false);
        let mut d = Decoder::default();
        for b in &bytes[..bytes.len() - 1] {
            d.push(std::slice::from_ref(b));
            assert!(d.next().is_none());
        }
        d.push(&bytes[bytes.len() - 1..]);
        assert_eq!(d.next().unwrap().unwrap().data, b"sel");
    }

    /// Re-frame a single-fragment message as the device does for large ones:
    /// a header-only first fragment carrying the total length, then chunks.
    fn fragment(bytes: &[u8], chunk: usize) -> Vec<u8> {
        let header = &bytes[..32];
        let body = &bytes[32..];
        let parts: Vec<&[u8]> = body.chunks(chunk).collect();
        let count = parts.len() as u16 + 1;
        let with = |index: u16, len: usize| {
            let mut h = header.to_vec();
            h[8..10].copy_from_slice(&index.to_le_bytes());
            h[10..12].copy_from_slice(&count.to_le_bytes());
            h[12..16].copy_from_slice(&(len as u32).to_le_bytes());
            h
        };
        let mut out = with(0, body.len());
        for (i, p) in parts.iter().enumerate() {
            out.extend(with(i as u16 + 1, p.len()));
            out.extend_from_slice(p);
        }
        out
    }

    #[test]
    fn a_fragmented_message_reassembles() {
        let big = vec![0xAB; 3000];
        let bytes = fragment(&call(9, b"sel", &[big.clone()], true), 1024);
        let msgs = decode_all(&bytes);
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].aux, vec![big]);
    }

    #[test]
    fn an_ack_answers_the_call_in_the_next_conversation_step() {
        let m = &decode_all(&call(5, b"sel", &[], true))[0];
        let a = &decode_all(&ack(m))[0];
        assert_eq!((a.id, a.conv, a.channel, a.expects_reply), (5, 1, 0, false));
        assert!(a.data.is_empty() && a.aux.is_empty());
    }

    #[test]
    fn bytes_without_the_magic_are_an_error() {
        let mut d = Decoder::default();
        d.push(&[0u8; 64]);
        assert!(d.next().unwrap().is_err());
    }
}
