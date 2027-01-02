//! Frames: four bytes of little-endian length, then that many bytes of UTF-8 JSON.
//! A frame is bad (the program stops reading and exits with 2) when its length is
//! out of range, its bytes are not JSON, its `t` is unknown, its `id` is not an
//! integer from 1 to 2^53-1, or its `id` is not past the one before it (the
//! reader in `server` keeps that one). Anything wrong with a request's method or
//! parameters is merely answered with `bad-request`.

use serde::Serialize;
use serde_json::Value;

use crate::server::Detail;

/// Largest JSON body of one frame, either way.
pub const FRAME_MAX: usize = 64 * 1024 * 1024;
const ID_MAX: u64 = (1u64 << 53) - 1;

/// What the host writes: the hello, parts and the end of a request, and pong.
#[derive(Serialize)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum Frame {
    Hello {
        protocol: &'static str,
        version: &'static str,
        methods: &'static [&'static str],
    },
    Part {
        id: u64,
        value: Value,
    },
    Done {
        id: u64,
        value: Value,
    },
    Error {
        id: u64,
        error: Detail,
    },
    Pong {
        id: u64,
    },
}

#[derive(Debug)]
pub struct TooLarge;

/// The frame on the wire, or nothing when its body would exceed the limit.
pub fn encode(frame: &Frame) -> Result<Vec<u8>, TooLarge> {
    let body = serde_json::to_vec(frame).expect("a frame is always serializable");
    if body.len() > FRAME_MAX {
        return Err(TooLarge);
    }
    let mut wire = Vec::with_capacity(4 + body.len());
    wire.extend_from_slice(&(body.len() as u32).to_le_bytes());
    wire.extend_from_slice(&body);
    Ok(wire)
}

pub enum ReadOutcome {
    Frame(Vec<u8>),
    /// End of input between two frames.
    Eof,
    /// End of input inside a frame, or a frame that is not one.
    BadFrame,
}

/// Reads one frame. A read error is the pipe gone, which is the end of input.
pub fn read_frame(input: &mut dyn std::io::Read) -> ReadOutcome {
    let mut header = [0u8; 4];
    let mut got = 0;
    while got < 4 {
        match input.read(&mut header[got..]) {
            Ok(0) => {
                return if got == 0 {
                    ReadOutcome::Eof
                } else {
                    ReadOutcome::BadFrame
                }
            }
            Ok(count) => got += count,
            Err(_) => {
                return if got == 0 {
                    ReadOutcome::Eof
                } else {
                    ReadOutcome::BadFrame
                }
            }
        }
    }
    let length = u32::from_le_bytes(header) as usize;
    if length == 0 || length > FRAME_MAX {
        return ReadOutcome::BadFrame;
    }
    let mut body = vec![0u8; length];
    match input.read_exact(&mut body) {
        Ok(()) => ReadOutcome::Frame(body),
        Err(_) => ReadOutcome::BadFrame,
    }
}

/// A frame whose shape is sound: `id` is in range and `t` is known. The method and
/// parameters of a request are judged afterwards, with `bad-request` and not a bad
/// frame, so they come through as they are.
pub struct Envelope {
    pub id: u64,
    pub kind: Kind,
}

pub enum Kind {
    Ping,
    Req { method: Value, params: Value },
}

/// A frame that is not one: see the module.
#[derive(Debug)]
pub struct BadFrame;

pub fn parse_envelope(body: &[u8]) -> Result<Envelope, BadFrame> {
    // serde_json refuses invalid UTF-8 and lone surrogates, as the protocol does.
    let value: Value = serde_json::from_slice(body).map_err(|_| BadFrame)?;
    let object = value.as_object().ok_or(BadFrame)?;
    let id = match object.get("id") {
        Some(Value::Number(number))
            if number.is_u64() && number.as_u64().is_some_and(|id| (1..=ID_MAX).contains(&id)) =>
        {
            number.as_u64().ok_or(BadFrame)?
        }
        _ => return Err(BadFrame),
    };
    let kind = match object.get("t").and_then(Value::as_str) {
        Some("ping") => Kind::Ping,
        Some("req") => Kind::Req {
            method: object.get("method").cloned().ok_or(BadFrame)?,
            params: object.get("params").cloned().ok_or(BadFrame)?,
        },
        _ => return Err(BadFrame),
    };
    Ok(Envelope { id, kind })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::Detail;
    use serde_json::json;

    #[test]
    fn encodes_a_frame_with_its_length() {
        let wire = encode(&Frame::Pong { id: 7 }).ok().unwrap();
        assert_eq!(wire, b"\x13\x00\x00\x00{\"t\":\"pong\",\"id\":7}");
        let error = Frame::Error {
            id: 1,
            error: Detail::TooLarge,
        };
        assert_eq!(
            &encode(&error).ok().unwrap()[4..],
            &br#"{"t":"error","id":1,"error":{"kind":"too-large"}}"#[..]
        );
    }

    #[test]
    fn refuses_an_oversized_frame() {
        let huge = json!({ "t": "done", "id": 1, "value": { "x": "a".repeat(FRAME_MAX) } });
        assert!(encode(&Frame::Done { id: 1, value: huge }).is_err());
    }

    #[test]
    fn reads_frames_and_tells_the_ends_apart() {
        let mut input = &b"\x02\x00\x00\x00{}"[..];
        assert!(matches!(read_frame(&mut input), ReadOutcome::Frame(body) if body == b"{}"));
        assert!(matches!(read_frame(&mut input), ReadOutcome::Eof));
        let mut input = &b"\x05\x00\x00\x00{}}"[..];
        assert!(matches!(read_frame(&mut input), ReadOutcome::BadFrame));
        let mut input = &b"\x05\x00"[..];
        assert!(matches!(read_frame(&mut input), ReadOutcome::BadFrame));
        let mut input = &b"\x00\x00\x00\x00"[..];
        assert!(matches!(read_frame(&mut input), ReadOutcome::BadFrame));
        let mut input = &b"\xff\xff\xff\xff"[..];
        assert!(matches!(read_frame(&mut input), ReadOutcome::BadFrame));
    }

    #[test]
    fn judges_the_envelope() {
        let parse = |body: &str| parse_envelope(body.as_bytes());
        assert!(matches!(
            parse(r#"{"t":"ping","id":1}"#),
            Ok(Envelope {
                id: 1,
                kind: Kind::Ping
            })
        ));
        assert!(matches!(
            parse(r#"{"t":"req","id":2,"method":"x","params":{}}"#),
            Ok(Envelope {
                id: 2,
                kind: Kind::Req { .. }
            })
        ));
        assert!(parse(r#"{"t":"req","id":2,"params":{}}"#).is_err());
        assert!(parse(r#"{"t":"pong","id":2}"#).is_err());
        assert!(parse(r#"{"t":"ping"}"#).is_err());
        assert!(parse(r#"{"t":"ping","id":0}"#).is_err());
        assert!(parse(r#"{"t":"ping","id":-1}"#).is_err());
        assert!(parse(r#"{"t":"ping","id":1.0}"#).is_err());
        assert!(parse(r#"{"t":"ping","id":9007199254740992}"#).is_err());
        assert!(parse(r#"{"t":"ping","id":"1"}"#).is_err());
        assert!(parse(r#"["ping",1]"#).is_err());
        assert!(parse(r#"{bad}"#).is_err());
        assert!(parse(r#"{"t":"ping","id":1,"x":"\ud800"}"#).is_err());
        assert!(parse(&format!(r#"{{"t":"ping","id":{}}}"#, (1u64 << 53) - 1)).is_ok());
    }
}
