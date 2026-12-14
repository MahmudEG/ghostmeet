#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod lan;
mod mcp;
mod ollama;
mod p2p;
mod state;

use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};

#[tauri::command]
fn generate_invite_code() -> String {
    p2p::generate_code()
}

#[tauri::command]
fn start_host_session(
    app: AppHandle,
    state: State<'_, Arc<state::AppState>>,
    code: String,
    offer_sdp: String,
    ttl_secs: Option<u64>,
) -> Result<(), String> {
    p2p::start_host_session(app, state.inner().clone(), code, offer_sdp, ttl_secs)
}

#[tauri::command]
fn join_with_code(
    app: AppHandle,
    state: State<'_, Arc<state::AppState>>,
    code: String,
) -> Result<(), String> {
    p2p::start_guest_session(app, state.inner().clone(), code)
}

#[tauri::command]
fn publish_guest_answer(
    state: State<'_, Arc<state::AppState>>,
    answer_sdp: String,
) -> Result<(), String> {
    state.p2p.send_guest_answer(answer_sdp)
}

#[tauri::command]
fn send_p2p_ice(
    state: State<'_, Arc<state::AppState>>,
    candidates_json: String,
) -> Result<(), String> {
    state.p2p.send_ice_candidates(candidates_json)
}

#[tauri::command]
fn send_lan_invite(
    state: State<'_, Arc<state::AppState>>,
    peer_id: String,
    room_name: String,
    is_group: bool,
    offer_sdp: String,
) -> Result<String, String> {
    state.lan.send_invite(peer_id, room_name, is_group, offer_sdp)
}

#[tauri::command]
fn accept_lan_invite(
    state: State<'_, Arc<state::AppState>>,
    invite_id: String,
    answer_sdp: String,
) -> Result<(), String> {
    state.lan.accept_invite(invite_id, answer_sdp)
}

#[tauri::command]
fn decline_lan_invite(
    state: State<'_, Arc<state::AppState>>,
    invite_id: String,
) -> Result<(), String> {
    state.lan.decline_invite(invite_id)
}

#[tauri::command]
fn cancel_lan_invite(
    state: State<'_, Arc<state::AppState>>,
    invite_id: String,
) -> Result<(), String> {
    state.lan.cancel_invite(invite_id)
}

#[tauri::command]
fn send_lan_ice(
    state: State<'_, Arc<state::AppState>>,
    invite_id: String,
    candidate_json: String,
) -> Result<(), String> {
    state.lan.send_invite_ice(invite_id, candidate_json)
}

#[tauri::command]
fn lock_and_close_discovery(state: State<'_, Arc<state::AppState>>) -> Result<(), String> {
    state.p2p.lock_and_close();
    state.set_invite_countdown(false, 0, None);
    Ok(())
}

#[tauri::command]
async fn start_lan_discovery(
    app: AppHandle,
    state: State<'_, Arc<state::AppState>>,
) -> Result<lan::LocalPeerInfo, String> {
    state.lan.start_discovery(app).await
}

#[tauri::command]
fn get_lan_peers(state: State<'_, Arc<state::AppState>>) -> Vec<lan::LanPeer> {
    state.lan.get_peers()
}

#[tauri::command]
fn rescan_lan(app: AppHandle, state: State<'_, Arc<state::AppState>>) -> Vec<lan::LanPeer> {
    state.lan.rescan(&app)
}

#[tauri::command]
fn set_lan_display_name(state: State<'_, Arc<state::AppState>>, name: String) -> Result<(), String> {
    state.lan.set_display_name(name);
    Ok(())
}

#[tauri::command]
fn send_ws_signal(
    state: State<'_, Arc<state::AppState>>,
    session_id: String,
    message: String,
) -> Result<(), String> {
    state.lan.send_ws_signal(&session_id, message)
}

#[tauri::command]
fn get_mcp_info(state: State<'_, Arc<state::AppState>>) -> mcp::McpServerInfo {
    let port_opt = *state.mcp_port.lock().unwrap();
    let port = port_opt.unwrap_or(43110);
    mcp::McpServerInfo {
        running: port_opt.is_some(),
        port,
        http_endpoint: format!("http://127.0.0.1:{}/mcp", port),
        sse_endpoint: format!("http://127.0.0.1:{}/sse", port),
    }
}

#[tauri::command]
fn sync_call_status(
    state: State<'_, Arc<state::AppState>>,
    status: state::CallStatusInput,
) -> Result<(), String> {
    state.update_call_status(status);
    Ok(())
}

#[tauri::command]
fn append_transcript_line(
    state: State<'_, Arc<state::AppState>>,
    speaker: String,
    text: String,
    ts: u64,
) -> Result<(), String> {
    state.append_transcript(speaker, text, ts);
    Ok(())
}

#[tauri::command]
async fn summarize_with_ollama(
    state: State<'_, Arc<state::AppState>>,
    model: String,
    transcript_override: Option<String>,
) -> Result<String, String> {
    let transcript = match transcript_override {
        Some(t) if !t.trim().is_empty() => t,
        _ => state.formatted_transcript(),
    };
    let summary = ollama::summarize_transcript(model, transcript).await?;
    state.set_ai_summary(&summary);
    Ok(summary)
}

#[tauri::command]
async fn list_ollama_models() -> Result<Vec<String>, String> {
    ollama::list_models().await
}

#[tauri::command]
fn wipe_all_state(state: State<'_, Arc<state::AppState>>) -> Result<(), String> {
    state.wipe_all();
    Ok(())
}

fn main() {
    let app_state = Arc::new(state::AppState::new());

    if std::env::args().any(|arg| arg == "--mcp-stdio") {
        let rt = tokio::runtime::Runtime::new().expect("Failed to initialize Tokio runtime");
        rt.block_on(mcp::run_stdio_server(app_state));
        return;
    }

    tauri::Builder::default()
        .manage(app_state)
        .setup(|app| {
            let app_handle = app.handle().clone();
            let state_clone = app.state::<Arc<state::AppState>>().inner().clone();

            // Pre-warm Mainline DHT immediately at startup for fast online invites/joins
            state_clone.p2p.warm_up();

            tauri::async_runtime::spawn(async move {
                if let Ok(port) = mcp::start_http_sse_server(app_handle.clone(), state_clone).await {
                    let info = mcp::McpServerInfo {
                        running: true,
                        port,
                        http_endpoint: format!("http://127.0.0.1:{}/mcp", port),
                        sse_endpoint: format!("http://127.0.0.1:{}/sse", port),
                    };
                    let _ = app_handle.emit("mcp-ready", info);
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { .. } = event {
                if let Some(state) = window.try_state::<Arc<state::AppState>>() {
                    state.wipe_all();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            generate_invite_code,
            start_host_session,
            join_with_code,
            publish_guest_answer,
            send_p2p_ice,
            send_lan_invite,
            accept_lan_invite,
            decline_lan_invite,
            cancel_lan_invite,
            send_lan_ice,
            lock_and_close_discovery,
            start_lan_discovery,
            get_lan_peers,
            rescan_lan,
            set_lan_display_name,
            send_ws_signal,
            get_mcp_info,
            sync_call_status,
            append_transcript_line,
            summarize_with_ollama,
            list_ollama_models,
            wipe_all_state
        ])
        .run(tauri::generate_context!())
        .expect("error while running GhostMeet application");
}
