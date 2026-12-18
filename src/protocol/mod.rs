//! One binary WebSocket message per frame. Controls are UTF-8 JSON objects.
//! Data starts with a kind byte and a big-endian u32 stream ID. For WS
//! messages zero or more *More fragments precede the final Text/Binary.
mod flow;
use bytes::{BufMut, Bytes, BytesMut};
pub use flow::{flow, Inbox, Outbox, Route};
use serde::{Deserialize, Serialize};

pub const RESUME_GRACE: std::time::Duration = std::time::Duration::from_secs(15);
pub const MAX_FRAME: usize = 256 * 1024;

pub fn header_pairs(headers: &axum::http::HeaderMap) -> Vec<(String, String)> {
    headers
        .iter()
        .map(|(name, value)| {
            (
                name.to_string(),
                String::from_utf8_lossy(value.as_bytes()).into_owned(),
            )
        })
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Kind {
    Body = 0,
    Text,
    Binary,
    TextMore,
    BinaryMore,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", content = "payload", rename_all = "snake_case")]
pub enum Frame {
    #[serde(rename = "hello_v2")]
    Hello {
        resume: Option<String>,
    },
    Ready {
        id: String,
        resume: String,
    },
    Goodbye,
    Ping,
    Pong,
    Request {
        stream: u32,
        method: String,
        path: String,
        headers: Vec<(String, String)>,
        ws: bool,
    },
    Response {
        stream: u32,
        status: u16,
        headers: Vec<(String, String)>,
    },
    #[serde(skip)]
    Data(u32, Kind, Bytes),
    End {
        stream: u32,
        code: Option<u16>,
        reason: String,
    },
    WindowUpdate {
        stream: u32,
    },
    Cancel {
        stream: u32,
    },
}

impl Frame {
    pub fn stream(&self) -> Option<u32> {
        match self {
            Self::Request { stream, .. }
            | Self::Response { stream, .. }
            | Self::End { stream, .. }
            | Self::WindowUpdate { stream }
            | Self::Cancel { stream }
            | Self::Data(stream, ..) => Some(*stream),
            _ => None,
        }
    }
    pub fn data(stream: u32, kind: Kind, bytes: Bytes) -> impl Iterator<Item = Frame> {
        const SIZE: usize = MAX_FRAME - 5;
        (0..bytes.len().max(1)).step_by(SIZE).map(move |start| {
            let end = (start + SIZE).min(bytes.len());
            let tag = match (kind, end < bytes.len()) {
                (Kind::Text, true) => Kind::TextMore,
                (Kind::Binary, true) => Kind::BinaryMore,
                _ => kind,
            };
            Self::Data(stream, tag, bytes.slice(start..end))
        })
    }
    pub fn encode(&self) -> Result<Bytes, String> {
        let bytes = if let Self::Data(stream, kind, data) = self {
            let mut buf = BytesMut::with_capacity(5 + data.len());
            buf.put_u8(*kind as u8);
            buf.put_u32(*stream);
            buf.extend_from_slice(data);
            buf.freeze()
        } else {
            Bytes::from(serde_json::to_vec(self).map_err(|e| e.to_string())?)
        };
        if bytes.len() > MAX_FRAME {
            return Err("oversized frame".into());
        }
        Ok(bytes)
    }
    pub fn decode(bytes: Bytes) -> Result<Self, String> {
        if bytes.len() > MAX_FRAME {
            return Err("oversized frame".into());
        }
        if bytes.first() == Some(&b'{') {
            return serde_json::from_slice(&bytes).map_err(|e| e.to_string());
        }
        let [tag, a, b, c, d, ..] = *bytes else {
            return Err("short frame".into());
        };
        use Kind::*;
        let kind = *[Body, Text, Binary, TextMore, BinaryMore]
            .get(tag as usize)
            .ok_or("invalid data kind")?;
        Ok(Self::Data(
            u32::from_be_bytes([a, b, c, d]),
            kind,
            bytes.slice(5..),
        ))
    }
}

/// Reassemble one browser WS message, independently for each stream.
/// A UTF-8 character can straddle chunks. Decode only after the final chunk.
#[derive(Default)]
pub struct Fragments {
    bytes: BytesMut,
    text: Option<bool>,
}

impl Fragments {
    pub fn push(&mut self, kind: Kind, bytes: Bytes) -> Result<Option<Bytes>, String> {
        let text = matches!(kind, Kind::Text | Kind::TextMore);
        if kind == Kind::Body || self.text.is_some_and(|prev| prev != text) {
            return Err("invalid WebSocket fragments".into());
        }
        if self.bytes.len() + bytes.len() > 64 * 1024 * 1024 {
            return Err("WebSocket message too large".into());
        }
        if matches!(kind, Kind::TextMore | Kind::BinaryMore) {
            self.text = Some(text);
            self.bytes.extend_from_slice(&bytes);
            return Ok(None);
        }
        if self.text.take().is_none() {
            return Ok(Some(bytes));
        }
        self.bytes.extend_from_slice(&bytes);
        Ok(Some(self.bytes.split().freeze()))
    }
}

#[test]
fn fragments_preserve_message_boundaries() {
    for size in [0, MAX_FRAME - 5, MAX_FRAME * 2] {
        let data = Bytes::from(vec![42; size]);
        let mut fragments = Fragments::default();
        let mut output = None;
        for frame in Frame::data(42, Kind::Text, data.clone()) {
            assert!(output.is_none());
            let encoded = frame.encode().unwrap();
            assert!(encoded.len() <= MAX_FRAME);
            let Frame::Data(42, kind, chunk) = Frame::decode(encoded).unwrap() else {
                panic!()
            };
            output = fragments.push(kind, chunk).unwrap();
        }
        assert_eq!(output, Some(data));
    }
}
