use crate::{p2p, state::AppState};
use rand::{rngs::OsRng, Rng};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{AppHandle, Emitter};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    sync::mpsc,
};

#[derive(Debug, Clone, Serialize)]
pub struct McpServerInfo {
    pub running: bool,
    pub port: u16,
    pub http_endpoint: String,
    pub sse_endpoint: String,
}

#[derive(Deserialize)]
struct JsonRpcRequest {
    #[allow(dead_code)]
    jsonrpc: Option<String>,
    id: Option<Value>,
    method: String,
    params: Option<Value>,
}

type SseClients = Arc<Mutex<HashMap<String, mpsc::UnboundedSender<String>>>>;

fn jsonrpc_ok(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result
    })
}

fn jsonrpc_err(id: Value, code: i64, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message
        }
    })
}

fn tools_schema() -> Value {
    json!({
        "tools": [
            {
                "name": "create_ephemeral_room",
                "description": "Starts an ephemeral GhostMeet room and returns a single-use 60-second invite code (ghostmeet://GM-XXXX-XXXX).",
                "inputSchema": {
                    "type": "object",
                    "properties": {},
                    "additionalProperties": false
                }
            },
            {
                "name": "get_call_status",
                "description": "Returns the current GhostMeet connection state, transport mode, duration, and active invite countdown from volatile RAM.",
                "inputSchema": {
                    "type": "object",
                    "properties": {},
                    "additionalProperties": false
                }
            },
            {
                "name": "get_ephemeral_notes",
                "description": "Retrieves the volatile RAM-only meeting transcript and Ollama AI summary before the call is wiped on disconnect.",
                "inputSchema": {
                    "type": "object",
                    "properties": {},
                    "additionalProperties": false
                }
            }
        ]
    })
}

fn handle_jsonrpc(raw: &str, app: Option<&AppHandle>, state: &Arc<AppState>) -> Option<Value> {
    let req: JsonRpcRequest = match serde_json::from_str(raw) {
        Ok(r) => r,
        Err(e) => return Some(jsonrpc_err(Value::Null, -32700, &format!("Parse error: {}", e))),
    };

    // Notifications have no id and expect no JSON-RPC response object.
    let id = match req.id {
        Some(id_val) => id_val,
        None => return None,
    };

    match req.method.as_str() {
        "initialize" => Some(jsonrpc_ok(
            id,
            json!({
                "protocolVersion": "2024-11-05",
                "capabilities": {
                    "tools": {
                        "listChanged": false
                    }
                },
                "serverInfo": {
                    "name": "ghostmeet-mcp",
                    "version": env!("CARGO_PKG_VERSION")
                }
            }),
        )),
        "ping" => Some(jsonrpc_ok(id, json!({}))),
        "tools/list" => Some(jsonrpc_ok(id, tools_schema())),
        "tools/call" => {
            let params = req.params.unwrap_or_else(|| json!({}));
            let tool_name = params
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or_default();

            let result_payload = match tool_name {
                "create_ephemeral_room" => {
                    let code = p2p::generate_code();
                    state.set_invite_countdown(true, p2p::INVITE_TTL_SECS, Some(&code));
                    if let Some(handle) = app {
                        let _ = handle.emit("mcp-create-room", code.clone());
                    }
                    json!({
                        "invite_code": code,
                        "ttl_seconds": p2p::INVITE_TTL_SECS,
                        "ram_only": true,
                        "status": if app.is_some() { "hosting_initiated" } else { "code_generated_headless" }
                    })
                }
                "get_call_status" => state.get_call_status_json(),
                "get_ephemeral_notes" => state.get_ephemeral_notes_json(),
                other => {
                    return Some(jsonrpc_err(
                        id,
                        -32601,
                        &format!("Unknown MCP tool '{}'", other),
                    ));
                }
            };

            let pretty = serde_json::to_string_pretty(&result_payload)
                .unwrap_or_else(|_| result_payload.to_string());
            Some(jsonrpc_ok(
                id,
                json!({
                    "content": [
                        {
                            "type": "text",
                            "text": pretty
                        }
                    ],
                    "isError": false
                }),
            ))
        }
        other => Some(jsonrpc_err(
            id,
            -32601,
            &format!("Method not found: {}", other),
        )),
    }
}

pub async fn start_http_sse_server(app: AppHandle, state: Arc<AppState>) -> Result<u16, String> {
    let listener = match TcpListener::bind("127.0.0.1:43110").await {
        Ok(l) => l,
        Err(_) => TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("Failed to bind local MCP server: {}", e))?,
    };

    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to inspect MCP server port: {}", e))?
        .port();

    *state.mcp_port.lock().unwrap() = Some(port);

    let sse_clients: SseClients = Arc::new(Mutex::new(HashMap::new()));

    tauri::async_runtime::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let app_clone = app.clone();
            let state_clone = state.clone();
            let clients_clone = sse_clients.clone();
            tauri::async_runtime::spawn(async move {
                let _ = handle_http_connection(stream, port, app_clone, state_clone, clients_clone).await;
            });
        }
    });

    Ok(port)
}

async fn handle_http_connection(
    mut stream: TcpStream,
    port: u16,
    app: AppHandle,
    state: Arc<AppState>,
    sse_clients: SseClients,
) -> std::io::Result<()> {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 2048];
    let header_end;

    loop {
        let n = stream.read(&mut tmp).await?;
        if n == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            header_end = pos + 4;
            break;
        }
        if buf.len() > 65_536 {
            return Ok(());
        }
    }

    let (method, full_target, content_length) = {
        let headers_text = String::from_utf8_lossy(&buf[..header_end]);
        let mut lines = headers_text.split("\r\n");
        let request_line = lines.next().unwrap_or_default();
        let mut req_parts = request_line.split_whitespace();
        let method = req_parts.next().unwrap_or_default().to_string();
        let full_target = req_parts.next().unwrap_or("/").to_string();

        let mut content_length: usize = 0;
        for line in lines {
            if let Some((name, val)) = line.split_once(':') {
                if name.trim().eq_ignore_ascii_case("content-length") {
                    content_length = val.trim().parse::<usize>().unwrap_or(0);
                }
            }
        }
        (method, full_target, content_length)
    };

    while buf.len() < header_end + content_length {
        let n = stream.read(&mut tmp).await?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
    }

    let body_slice = &buf[header_end..buf.len().min(header_end + content_length)];
    let (path, query) = match full_target.as_str().split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (full_target.as_str(), None),
    };

    if method.eq_ignore_ascii_case("OPTIONS") {
        let resp = "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type\r\nContent-Length: 0\r\n\r\n";
        stream.write_all(resp.as_bytes()).await?;
        return Ok(());
    }

    if method.eq_ignore_ascii_case("GET") && path == "/health" {
        let body = json!({
            "status": "ok",
            "server": "ghostmeet-mcp",
            "port": port,
            "ram_only": true
        })
        .to_string();
        write_http_json(&mut stream, "200 OK", &body).await?;
        return Ok(());
    }

    if method.eq_ignore_ascii_case("GET") && path == "/sse" {
        let session_id = format!(
            "gm-sse-{}",
            OsRng.gen_range(100_000..999_999)
        );
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        {
            let mut map = sse_clients.lock().unwrap();
            map.insert(session_id.clone(), tx);
        }

        let init_frame = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\nAccess-Control-Allow-Origin: *\r\n\r\nevent: endpoint\r\ndata: /message?sessionId={}\r\n\r\n",
            session_id
        );
        if stream.write_all(init_frame.as_bytes()).await.is_err() {
            sse_clients.lock().unwrap().remove(&session_id);
            return Ok(());
        }

        let mut keepalive = tokio::time::interval(Duration::from_secs(25));
        loop {
            tokio::select! {
                _ = keepalive.tick() => {
                    if stream.write_all(b": keepalive\n\n").await.is_err() {
                        break;
                    }
                }
                maybe_msg = rx.recv() => {
                    match maybe_msg {
                        Some(msg) => {
                            let event_frame = format!("event: message\ndata: {}\n\n", msg);
                            if stream.write_all(event_frame.as_bytes()).await.is_err() {
                                break;
                            }
                        }
                        None => break,
                    }
                }
            }
        }

        sse_clients.lock().unwrap().remove(&session_id);
        return Ok(());
    }

    if method.eq_ignore_ascii_case("POST") && (path == "/mcp" || path == "/message") {
        let body_str = String::from_utf8_lossy(body_slice);
        let maybe_response = handle_jsonrpc(&body_str, Some(&app), &state);

        if let Some(session_id) = extract_query_param(query, "sessionId") {
            if let Some(resp_val) = maybe_response {
                let tx_opt = sse_clients.lock().unwrap().get(&session_id).cloned();
                if let Some(tx) = tx_opt {
                    let _ = tx.send(resp_val.to_string());
                    write_http_json(&mut stream, "202 Accepted", "{}").await?;
                    return Ok(());
                }
                write_http_json(&mut stream, "200 OK", &resp_val.to_string()).await?;
                return Ok(());
            }
            write_http_json(&mut stream, "202 Accepted", "{}").await?;
            return Ok(());
        }

        match maybe_response {
            Some(resp_val) => {
                write_http_json(&mut stream, "200 OK", &resp_val.to_string()).await?;
            }
            None => {
                write_http_json(&mut stream, "202 Accepted", "{}").await?;
            }
        }
        return Ok(());
    }

    write_http_json(
        &mut stream,
        "404 Not Found",
        &json!({ "error": "Not found" }).to_string(),
    )
    .await?;
    Ok(())
}

fn extract_query_param(query: Option<&str>, target: &str) -> Option<String> {
    let q = query?;
    for pair in q.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == target && !v.is_empty() {
                return Some(v.to_string());
            }
        }
    }
    None
}

async fn write_http_json(stream: &mut TcpStream, status: &str, body: &str) -> std::io::Result<()> {
    let header = format!(
        "HTTP/1.1 {}\r\nContent-Type: application/json\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        status,
        body.len()
    );
    stream.write_all(header.as_bytes()).await?;
    stream.write_all(body.as_bytes()).await?;
    stream.flush().await
}

/// Optional stdio JSON-RPC 2.0 loop for AI agent launchers invoking `--mcp-stdio`.
pub async fn run_stdio_server(state: Arc<AppState>) {
    let stdin = tokio::io::stdin();
    let mut stdout = tokio::io::stdout();
    let mut reader = BufReader::new(stdin).lines();

    while let Ok(Some(line)) = reader.next_line().await {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(resp) = handle_jsonrpc(trimmed, None, &state) {
            let out = format!("{}\n", resp);
            if stdout.write_all(out.as_bytes()).await.is_err() {
                break;
            }
            let _ = stdout.flush().await;
        }
    }
}
