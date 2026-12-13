use futures_util::{SinkExt, StreamExt};
use mdns_sd::{ServiceDaemon, ServiceEvent, ServiceInfo};
use rand::{rngs::OsRng, Rng};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr},
    sync::{Arc, Mutex},
};
use tauri::{AppHandle, Emitter};
use tokio::{net::TcpListener, sync::mpsc};
use tokio_tungstenite::{accept_async, tungstenite::Message};

#[derive(Debug, Clone, Serialize)]
pub struct LocalPeerInfo {
    pub name: String,
    pub ip: String,
    pub ws_port: u16,
    pub ws_url: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct LanPeer {
    pub id: String,
    pub name: String,
    pub ip: String,
    pub ws_port: u16,
    pub ws_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WsSignalEvent {
    pub session_id: String,
    pub payload: serde_json::Value,
}

pub struct LanState {
    peer_name: String,
    local_info: Mutex<Option<LocalPeerInfo>>,
    ws_sessions: Arc<Mutex<HashMap<String, mpsc::UnboundedSender<String>>>>,
}

impl LanState {
    pub fn new() -> Self {
        let suffix: u16 = rand::thread_rng().gen_range(1000..9999);
        Self {
            peer_name: format!("Ghost-{}", suffix),
            local_info: Mutex::new(None),
            ws_sessions: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn clear_sessions(&self) {
        let mut sessions = self.ws_sessions.lock().unwrap();
        sessions.clear();
    }

    pub fn send_ws_signal(&self, session_id: &str, message: String) -> Result<(), String> {
        let sessions = self.ws_sessions.lock().unwrap();
        if let Some(tx) = sessions.get(session_id) {
            tx.send(message)
                .map_err(|e| format!("Failed to send WS signal: {}", e))
        } else {
            Err(format!("WebSocket session '{}' not found", session_id))
        }
    }

    pub async fn start_discovery(&self, app: AppHandle) -> Result<LocalPeerInfo, String> {
        if let Some(existing) = self.local_info.lock().unwrap().clone() {
            return Ok(existing);
        }

        let ws_port = start_ws_signaling_server(app.clone(), self.ws_sessions.clone()).await?;
        let local_ip = detect_local_ip();
        let local_ip_str = local_ip.to_string();
        let instance_name = self.peer_name.clone();
        let local_info = LocalPeerInfo {
            name: instance_name.clone(),
            ip: local_ip_str.clone(),
            ws_port,
            ws_url: format_ws_url(&local_ip_str, ws_port),
        };

        *self.local_info.lock().unwrap() = Some(local_info.clone());

        let my_name = instance_name;
        let my_ip = local_ip_str;
        std::thread::spawn(move || {
            let mdns = match ServiceDaemon::new() {
                Ok(d) => d,
                Err(_) => return,
            };
            let service_type = "_ghostmeet._udp.local.";
            let host_name = format!("{}.local.", my_name);

            let mut properties = HashMap::new();
            properties.insert("ws_port".to_string(), ws_port.to_string());
            properties.insert("name".to_string(), my_name.clone());

            if let Ok(my_service) = ServiceInfo::new(
                service_type,
                &my_name,
                &host_name,
                &my_ip,
                ws_port,
                Some(properties),
            ) {
                let _ = mdns.register(my_service);
            }

            if let Ok(receiver) = mdns.browse(service_type) {
                while let Ok(event) = receiver.recv() {
                    match event {
                        ServiceEvent::ServiceResolved(info) => {
                            let fullname = info.get_fullname().to_string();
                            let peer_name = info
                                .get_property_val_str("name")
                                .map(|s| s.to_string())
                                .unwrap_or_else(|| {
                                    fullname
                                        .split('.')
                                        .next()
                                        .unwrap_or(&fullname)
                                        .to_string()
                                });

                            if peer_name == my_name {
                                continue;
                            }

                            let peer_port = info
                                .get_property_val_str("ws_port")
                                .and_then(|p| p.parse::<u16>().ok())
                                .unwrap_or_else(|| info.get_port());

                            let peer_ip = info
                                .get_addresses_v4()
                                .into_iter()
                                .next()
                                .map(|ip| ip.to_string())
                                .or_else(|| {
                                    info.get_addresses()
                                        .iter()
                                        .next()
                                        .map(|ip| ip.to_string())
                                });

                            if let Some(ip) = peer_ip {
                                let peer = LanPeer {
                                    id: fullname,
                                    name: peer_name,
                                    ws_url: format_ws_url(&ip, peer_port),
                                    ip,
                                    ws_port: peer_port,
                                };
                                let _ = app.emit("lan-peer-found", peer);
                            }
                        }
                        ServiceEvent::ServiceRemoved(_, fullname) => {
                            let _ = app.emit("lan-peer-removed", fullname);
                        }
                        _ => {}
                    }
                }
            }
        });

        Ok(local_info)
    }
}

fn detect_local_ip() -> IpAddr {
    local_ip_address::local_ip().unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST))
}

fn format_ws_url(ip_str: &str, port: u16) -> String {
    if ip_str.contains(':') && !ip_str.starts_with('[') {
        format!("ws://[{}]:{}", ip_str, port)
    } else {
        format!("ws://{}:{}", ip_str, port)
    }
}

async fn start_ws_signaling_server(
    app: AppHandle,
    sessions: Arc<Mutex<HashMap<String, mpsc::UnboundedSender<String>>>>,
) -> Result<u16, String> {
    let listener = match TcpListener::bind("0.0.0.0:5201").await {
        Ok(l) => l,
        Err(_) => TcpListener::bind("0.0.0.0:0")
            .await
            .map_err(|e| format!("Failed to bind LAN WebSocket server: {}", e))?,
    };

    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to inspect LAN WebSocket port: {}", e))?
        .port();

    tauri::async_runtime::spawn(async move {
        while let Ok((stream, peer_addr)) = listener.accept().await {
            let app_clone = app.clone();
            let sessions_clone = sessions.clone();
            let session_id = format!(
                "ws-{}-{}",
                peer_addr.port(),
                OsRng.gen_range(10000..99999)
            );

            tauri::async_runtime::spawn(async move {
                let ws_stream = match accept_async(stream).await {
                    Ok(ws) => ws,
                    Err(_) => return,
                };

                let (mut ws_write, mut ws_read) = ws_stream.split();
                let (tx, mut rx) = mpsc::unbounded_channel::<String>();

                {
                    let mut map = sessions_clone.lock().unwrap();
                    map.insert(session_id.clone(), tx);
                }

                let writer_task = tauri::async_runtime::spawn(async move {
                    while let Some(msg) = rx.recv().await {
                        if ws_write.send(Message::Text(msg)).await.is_err() {
                            break;
                        }
                    }
                });

                while let Some(Ok(msg)) = ws_read.next().await {
                    if let Message::Text(text) = msg {
                        if let Ok(payload) = serde_json::from_str::<serde_json::Value>(&text) {
                            let _ = app_clone.emit(
                                "ws-signal-received",
                                WsSignalEvent {
                                    session_id: session_id.clone(),
                                    payload,
                                },
                            );
                        }
                    } else if matches!(msg, Message::Close(_)) {
                        break;
                    }
                }

                writer_task.abort();
                let mut map = sessions_clone.lock().unwrap();
                map.remove(&session_id);
            });
        }
    });

    Ok(port)
}
