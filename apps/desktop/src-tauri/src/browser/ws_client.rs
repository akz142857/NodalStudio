//! Minimal zero-unsafe RFC 6455 loopback `WebSocket` client for Chrome `DevTools` Protocol (`CDP`).
//!
//! Uses only workspace-existing crates (`tokio`, `ring`, `base64`, `reqwest::Url`) so no new
//! third-party dependency or `Cargo.lock` change is required.

use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use ring::digest::{SHA1_FOR_LEGACY_USE_ONLY, digest};
use ring::rand::{SecureRandom, SystemRandom};
use tokio::io::{AsyncReadExt, AsyncWriteExt, ReadHalf, WriteHalf};
use tokio::net::TcpStream;

use super::url_policy::is_loopback_host;

const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME_BYTES: usize = 32 * 1024 * 1024;
const MAX_HANDSHAKE_BYTES: usize = 16 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum WsMessage {
    Text(String),
    Binary(Vec<u8>),
    Ping(Vec<u8>),
    Pong(Vec<u8>),
    Close,
}

pub(crate) struct WsReadHalf {
    reader: ReadHalf<TcpStream>,
    fragmented_opcode: Option<u8>,
    assembled: Vec<u8>,
}

pub(crate) struct WsWriteHalf {
    writer: WriteHalf<TcpStream>,
    rng: SystemRandom,
}

fn compute_accept_key(sec_websocket_key: &str) -> String {
    let mut input = String::with_capacity(sec_websocket_key.len() + WS_GUID.len());
    input.push_str(sec_websocket_key);
    input.push_str(WS_GUID);
    let hash = digest(&SHA1_FOR_LEGACY_USE_ONLY, input.as_bytes());
    BASE64_STANDARD.encode(hash.as_ref())
}

/// Connects to a loopback `ws://` `WebSocket` endpoint and completes the RFC 6455 HTTP upgrade.
#[allow(clippy::too_many_lines)]
pub(crate) async fn connect_loopback_ws(ws_url: &str) -> Result<(WsReadHalf, WsWriteHalf), String> {
    let parsed = reqwest::Url::parse(ws_url)
        .map_err(|e| format!("cdp_ws_invalid_url::Invalid WebSocket URL: {e}"))?;
    if parsed.scheme() != "ws" {
        return Err("cdp_ws_blocked::Only loopback ws:// CDP connections are permitted.".into());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "cdp_ws_invalid_url::WebSocket URL missing host.".to_string())?;
    if !is_loopback_host(host) {
        return Err("cdp_ws_blocked::Refusing non-loopback CDP WebSocket connection.".into());
    }
    let port = parsed
        .port()
        .ok_or_else(|| "cdp_ws_invalid_url::WebSocket URL missing port.".to_string())?;
    let mut path_and_query = parsed.path().to_string();
    if path_and_query.is_empty() {
        path_and_query.push('/');
    }
    if let Some(q) = parsed.query() {
        path_and_query.push('?');
        path_and_query.push_str(q);
    }

    let connect_host = if host.eq_ignore_ascii_case("localhost") {
        "127.0.0.1"
    } else {
        host.trim_start_matches('[').trim_end_matches(']')
    };
    let mut stream =
        tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect((connect_host, port)))
            .await
            .map_err(|_| {
                "cdp_ws_timeout::Timed out connecting to Chrome DevTools WebSocket.".to_string()
            })?
            .map_err(|e| {
                format!("cdp_ws_connect::Failed to connect to Chrome DevTools WebSocket: {e}")
            })?;
    let _ = stream.set_nodelay(true);

    let rng = SystemRandom::new();
    let mut nonce = [0u8; 16];
    rng.fill(&mut nonce)
        .map_err(|_| "cdp_ws_rng::Failed to generate WebSocket handshake nonce.".to_string())?;
    let key = BASE64_STANDARD.encode(nonce);
    let expected_accept = compute_accept_key(&key);

    let request = format!(
        "GET {path_and_query} HTTP/1.1\r\n\
         Host: 127.0.0.1:{port}\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Key: {key}\r\n\
         Sec-WebSocket-Version: 13\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .await
        .map_err(|e| format!("cdp_ws_handshake::Failed to send WebSocket upgrade request: {e}"))?;
    stream
        .flush()
        .await
        .map_err(|e| format!("cdp_ws_handshake::Failed to flush WebSocket upgrade request: {e}"))?;

    let mut header_buf = Vec::with_capacity(512);
    let mut byte = [0u8; 1];
    tokio::time::timeout(CONNECT_TIMEOUT, async {
        loop {
            let n = stream
                .read(&mut byte)
                .await
                .map_err(|e| format!("cdp_ws_handshake::Failed reading upgrade response: {e}"))?;
            if n == 0 {
                return Err("cdp_ws_handshake::EOF during WebSocket handshake.".to_string());
            }
            header_buf.push(byte[0]);
            if header_buf.len() > MAX_HANDSHAKE_BYTES {
                return Err(
                    "cdp_ws_handshake::Upgrade response headers exceeded limit.".to_string()
                );
            }
            if header_buf.ends_with(b"\r\n\r\n") {
                return Ok(());
            }
        }
    })
    .await
    .map_err(|_| {
        "cdp_ws_timeout::Timed out waiting for WebSocket upgrade response.".to_string()
    })??;

    let response_text = std::str::from_utf8(&header_buf)
        .map_err(|_| "cdp_ws_handshake::Non-UTF-8 WebSocket upgrade headers.".to_string())?;
    let mut lines = response_text.split("\r\n");
    let status_line = lines.next().unwrap_or_default();
    if !status_line.starts_with("HTTP/1.1 101") && !status_line.starts_with("HTTP/1.0 101") {
        return Err(format!(
            "cdp_ws_handshake::Unexpected WebSocket upgrade status: {status_line}"
        ));
    }
    let mut accept_matched = false;
    for line in lines {
        if let Some((name, value)) = line.split_once(':')
            && name.trim().eq_ignore_ascii_case("sec-websocket-accept")
            && value.trim() == expected_accept
        {
            accept_matched = true;
        }
    }
    if !accept_matched {
        return Err("cdp_ws_handshake::Invalid Sec-WebSocket-Accept header.".into());
    }

    let (reader, writer) = tokio::io::split(stream);
    Ok((
        WsReadHalf {
            reader,
            fragmented_opcode: None,
            assembled: Vec::new(),
        },
        WsWriteHalf { writer, rng },
    ))
}

impl WsWriteHalf {
    pub(crate) async fn send_text(&mut self, text: &str) -> Result<(), String> {
        self.send_frame(0x1, text.as_bytes()).await
    }

    pub(crate) async fn send_pong(&mut self, payload: &[u8]) -> Result<(), String> {
        self.send_frame(0xA, payload).await
    }

    pub(crate) async fn send_close(&mut self) -> Result<(), String> {
        self.send_frame(0x8, &[]).await
    }

    async fn send_frame(&mut self, opcode: u8, payload: &[u8]) -> Result<(), String> {
        if payload.len() > MAX_FRAME_BYTES {
            return Err("cdp_ws_frame::Outgoing WebSocket frame exceeds size limit.".into());
        }
        let mut mask = [0u8; 4];
        self.rng
            .fill(&mut mask)
            .map_err(|_| "cdp_ws_rng::Failed to generate WebSocket frame mask.".to_string())?;

        let mut header = Vec::with_capacity(14);
        header.push(0x80 | (opcode & 0x0f));
        let len = payload.len();
        if len <= 125 {
            #[allow(clippy::cast_possible_truncation)]
            header.push(0x80 | (len as u8));
        } else if let Ok(len16) = u16::try_from(len) {
            header.push(0x80 | 0x7e);
            header.extend_from_slice(&len16.to_be_bytes());
        } else {
            header.push(0x80 | 0x7f);
            header.extend_from_slice(&(len as u64).to_be_bytes());
        }
        header.extend_from_slice(&mask);

        let mut masked = Vec::with_capacity(len);
        for (i, b) in payload.iter().enumerate() {
            masked.push(b ^ mask[i & 3]);
        }

        self.writer
            .write_all(&header)
            .await
            .map_err(|e| format!("cdp_ws_write::Failed writing WebSocket header: {e}"))?;
        if !masked.is_empty() {
            self.writer
                .write_all(&masked)
                .await
                .map_err(|e| format!("cdp_ws_write::Failed writing WebSocket payload: {e}"))?;
        }
        self.writer
            .flush()
            .await
            .map_err(|e| format!("cdp_ws_write::Failed flushing WebSocket frame: {e}"))?;
        Ok(())
    }
}

impl WsReadHalf {
    /// Reads the next complete RFC 6455 message, reassembling fragmented continuation frames
    /// safely even when control frames (`Ping` / `Pong`) arrive between fragments.
    #[allow(clippy::too_many_lines)]
    pub(crate) async fn read_message(&mut self) -> Result<Option<WsMessage>, String> {
        loop {
            let mut head = [0u8; 2];
            if let Err(err) = self.reader.read_exact(&mut head).await {
                if err.kind() == std::io::ErrorKind::UnexpectedEof {
                    return Ok(None);
                }
                return Err(format!(
                    "cdp_ws_read::Failed reading WebSocket header: {err}"
                ));
            }
            let fin = (head[0] & 0x80) != 0;
            let opcode = head[0] & 0x0f;
            let masked = (head[1] & 0x80) != 0;
            let len_code = head[1] & 0x7f;

            let payload_len: usize = match len_code {
                0..=125 => usize::from(len_code),
                126 => {
                    let mut ext = [0u8; 2];
                    self.reader
                        .read_exact(&mut ext)
                        .await
                        .map_err(|e| format!("cdp_ws_read::Failed reading 16-bit length: {e}"))?;
                    usize::from(u16::from_be_bytes(ext))
                }
                127 => {
                    let mut ext = [0u8; 8];
                    self.reader
                        .read_exact(&mut ext)
                        .await
                        .map_err(|e| format!("cdp_ws_read::Failed reading 64-bit length: {e}"))?;
                    let raw = u64::from_be_bytes(ext);
                    usize::try_from(raw)
                        .map_err(|_| "cdp_ws_frame::Frame length overflow.".to_string())?
                }
                _ => return Err("cdp_ws_frame::Invalid WebSocket frame length indicator.".into()),
            };

            if payload_len > MAX_FRAME_BYTES
                || self.assembled.len().saturating_add(payload_len) > MAX_FRAME_BYTES
            {
                self.fragmented_opcode = None;
                self.assembled.clear();
                return Err("cdp_ws_frame::Incoming WebSocket message exceeds 32 MiB cap.".into());
            }

            let mask_key = if masked {
                let mut m = [0u8; 4];
                self.reader
                    .read_exact(&mut m)
                    .await
                    .map_err(|e| format!("cdp_ws_read::Failed reading mask key: {e}"))?;
                Some(m)
            } else {
                None
            };

            let mut payload = vec![0u8; payload_len];
            if payload_len > 0 {
                self.reader
                    .read_exact(&mut payload)
                    .await
                    .map_err(|e| format!("cdp_ws_read::Failed reading frame payload: {e}"))?;
            }
            if let Some(m) = mask_key {
                for (i, b) in payload.iter_mut().enumerate() {
                    *b ^= m[i & 3];
                }
            }

            match opcode {
                // Control frames may be interleaved between fragments without resetting state.
                0x8 => return Ok(Some(WsMessage::Close)),
                0x9 => return Ok(Some(WsMessage::Ping(payload))),
                0xA => return Ok(Some(WsMessage::Pong(payload))),
                0x1 | 0x2 => {
                    if self.fragmented_opcode.is_some() {
                        self.fragmented_opcode = None;
                        self.assembled.clear();
                        return Err(
                            "cdp_ws_frame::New data frame arrived while fragmented message was incomplete."
                                .into(),
                        );
                    }
                    if fin {
                        return if opcode == 0x1 {
                            let text = String::from_utf8(payload).map_err(|_| {
                                "cdp_ws_frame::Invalid UTF-8 in WebSocket text frame.".to_string()
                            })?;
                            Ok(Some(WsMessage::Text(text)))
                        } else {
                            Ok(Some(WsMessage::Binary(payload)))
                        };
                    }
                    self.fragmented_opcode = Some(opcode);
                    self.assembled.extend_from_slice(&payload);
                }
                0x0 => {
                    if self.fragmented_opcode.is_none() {
                        return Err("cdp_ws_frame::Unexpected continuation frame.".into());
                    }
                    self.assembled.extend_from_slice(&payload);
                    if fin {
                        let initial = self.fragmented_opcode.take().unwrap_or(0x1);
                        let data = std::mem::take(&mut self.assembled);
                        return if initial == 0x1 {
                            let text = String::from_utf8(data).map_err(|_| {
                                "cdp_ws_frame::Invalid UTF-8 in fragmented text frame.".to_string()
                            })?;
                            Ok(Some(WsMessage::Text(text)))
                        } else {
                            Ok(Some(WsMessage::Binary(data)))
                        };
                    }
                }
                other => {
                    return Err(format!(
                        "cdp_ws_frame::Unsupported WebSocket opcode {other}."
                    ));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn loopback_ws_roundtrip_and_fragmentation() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = Vec::new();
            let mut b = [0u8; 1];
            while !buf.ends_with(b"\r\n\r\n") {
                sock.read_exact(&mut b).await.unwrap();
                buf.push(b[0]);
            }
            let req = String::from_utf8(buf).unwrap();
            let key = req
                .lines()
                .find_map(|line| {
                    let (k, v) = line.split_once(':')?;
                    if k.trim().eq_ignore_ascii_case("sec-websocket-key") {
                        Some(v.trim().to_string())
                    } else {
                        None
                    }
                })
                .unwrap();
            let accept = compute_accept_key(&key);
            let resp = format!(
                "HTTP/1.1 101 Switching Protocols\r\n\
                 Upgrade: websocket\r\n\
                 Connection: Upgrade\r\n\
                 Sec-WebSocket-Accept: {accept}\r\n\r\n"
            );
            sock.write_all(resp.as_bytes()).await.unwrap();

            // Read one masked text frame from client.
            let mut head = [0u8; 2];
            sock.read_exact(&mut head).await.unwrap();
            let len = usize::from(head[1] & 0x7f);
            let mut mask = [0u8; 4];
            sock.read_exact(&mut mask).await.unwrap();
            let mut payload = vec![0u8; len];
            sock.read_exact(&mut payload).await.unwrap();
            for (i, byte) in payload.iter_mut().enumerate() {
                *byte ^= mask[i & 3];
            }
            assert_eq!(String::from_utf8(payload).unwrap(), r#"{"id":1}"#);

            // Reply with a 2-fragment text frame with an interleaved Ping control frame in the middle.
            let part1 = b"{\"id\":1,";
            let part2 = b"\"result\":{}}";
            let mut f1 = vec![0x01, u8::try_from(part1.len()).unwrap()];
            f1.extend_from_slice(part1);
            let ping_frame = vec![0x89, 0x02, b'h', b'i'];
            let mut f2 = vec![0x80, u8::try_from(part2.len()).unwrap()];
            f2.extend_from_slice(part2);
            sock.write_all(&f1).await.unwrap();
            sock.write_all(&ping_frame).await.unwrap();
            sock.write_all(&f2).await.unwrap();
            sock.flush().await.unwrap();
        });

        let (mut rx, mut tx) =
            connect_loopback_ws(&format!("ws://127.0.0.1:{port}/devtools/page/1"))
                .await
                .unwrap();
        tx.send_text(r#"{"id":1}"#).await.unwrap();
        let ping = rx.read_message().await.unwrap();
        assert_eq!(ping, Some(WsMessage::Ping(b"hi".to_vec())));
        let msg = rx.read_message().await.unwrap();
        assert_eq!(msg, Some(WsMessage::Text(r#"{"id":1,"result":{}}"#.into())));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn rejects_non_loopback_ws_urls() {
        let err = connect_loopback_ws("ws://example.com:9222/devtools/browser")
            .await
            .err()
            .unwrap();
        assert!(err.contains("cdp_ws_blocked"));
    }
}
