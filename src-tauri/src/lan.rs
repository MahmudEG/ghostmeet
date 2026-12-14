use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use flate2::{
    read::DeflateDecoder,
    write::DeflateEncoder,
    Compression,
};
use futures_util::{SinkExt, StreamExt};
use mdns_sd::{ServiceDaemon, ServiceEvent, ServiceInfo};
use rand::{rngs::OsRng, Rng};
use serde::{Deserialize, Serialize};
use socket2::{Domain, Protocol, Socket, Type};
use std::{
    collections::{HashMap, HashSet},
    io::{Read, Write},
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};
use tokio::{
    net::{TcpListener, UdpSocket},
    sync::{mpsc, oneshot},
};
use tokio_tungstenite::{accept_async, connect_async, tungstenite::Message};

const LAN_UDP_PORT: u16 = 5202;
const LAN_MULTICAST_V4: Ipv4Addr = Ipv4Addr::new(239, 255, 42, 99);
const PEER_STALE_AFTER: Duration = Duration::from_secs(8);

#[derive(Debug, Clone, Serialize)]
pub struct LocalPeerInfo {
    pub peer_id: String,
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

#[derive(Debug, Clone, Serialize)]
pub struct LanInviteEvent {
    pub invite_id: String,
    pub from_peer_id: String,
    pub from_name: String,
    pub room_name: String,
    pub is_group: bool,
    pub offer_sdp: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct LanInviteAcceptedEvent {
    pub invite_id: String,
    pub from_name: String,
    pub answer_sdp: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct LanInviteDeclinedEvent {
    pub invite_id: String,
    pub from_name: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct LanInviteIceEvent {
    pub invite_id: String,
    pub candidate_json: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind")]
enum LanPacket {
    #[serde(rename = "ghostmeet-beacon")]
    Beacon {
        peer_id: String,
        name: String,
        ws_port: u16,
    },
    #[serde(rename = "ghostmeet-probe")]
    Probe { peer_id: String },
    #[serde(rename = "code-query")]
    CodeQuery { hash: String },
    #[serde(rename = "code-offer")]
    CodeOffer { hash: String, data: String },
    #[serde(rename = "code-answer")]
    CodeAnswer { hash: String, data: String },
    #[serde(rename = "code-ice")]
    CodeIce {
        hash: String,
        from_host: bool,
        data: String,
    },
    #[serde(rename = "invite-request")]
    InviteRequest {
        invite_id: String,
        from_peer_id: String,
        from_name: String,
        room_name: String,
        is_group: bool,
        offer_sdp_b64: String,
        reply_ws_port: u16,
    },
    #[serde(rename = "invite-ack")]
    InviteAck { invite_id: String },
    #[serde(rename = "invite-accept")]
    InviteAccept {
        invite_id: String,
        from_peer_id: String,
        from_name: String,
        answer_sdp_b64: String,
    },
    #[serde(rename = "invite-accept-ack")]
    InviteAcceptAck { invite_id: String },
    #[serde(rename = "invite-decline")]
    InviteDecline { invite_id: String, from_name: String },
    #[serde(rename = "invite-cancel")]
    InviteCancel { invite_id: String },
    #[serde(rename = "invite-ice")]
    InviteIce {
        invite_id: String,
        candidate_json: String,
    },
}

struct OutgoingInvite {
    peer_udp_addr: Option<SocketAddr>,
    peer_ws_url: Option<String>,
    acked: bool,
    accepted: bool,
    done: bool,
    seen_ice: HashSet<String>,
}

struct IncomingInviteMeta {
    from_udp_addr: Option<SocketAddr>,
    from_ws_url: Option<String>,
    accept_acked: bool,
    seen_ice: HashSet<String>,
}

type CodeIceWaiterMap = HashMap<String, mpsc::UnboundedSender<(bool, Vec<u8>)>>;

pub struct LanState {
    peer_id: String,
    display_name: Arc<Mutex<String>>,
    local_info: Arc<Mutex<Option<LocalPeerInfo>>>,
    app_handle: Arc<Mutex<Option<AppHandle>>>,
    ws_sessions: Arc<Mutex<HashMap<String, mpsc::UnboundedSender<String>>>>,
    discovered_peers: Arc<Mutex<HashMap<String, (LanPeer, Instant)>>>,
    peer_addrs: Arc<Mutex<HashMap<String, SocketAddr>>>,
    udp_socket: Arc<Mutex<Option<Arc<UdpSocket>>>>,
    code_offers: Arc<Mutex<HashMap<String, Vec<u8>>>>,
    code_offer_waiters: Arc<Mutex<HashMap<String, mpsc::UnboundedSender<(SocketAddr, Vec<u8>)>>>>,
    code_answer_waiters: Arc<Mutex<HashMap<String, oneshot::Sender<Vec<u8>>>>>,
    code_ice_waiters: Arc<Mutex<CodeIceWaiterMap>>,
    outgoing_invites: Arc<Mutex<HashMap<String, OutgoingInvite>>>,
    incoming_invites: Arc<Mutex<HashMap<String, IncomingInviteMeta>>>,
}

impl LanState {
    pub fn new() -> Self {
        let suffix: u16 = OsRng.gen_range(1000..9999);
        let peer_id = format!("gm-{}-{}", std::process::id(), OsRng.gen_range(10000..99999));
        Self {
            peer_id,
            display_name: Arc::new(Mutex::new(format!("Ghost-{}", suffix))),
            local_info: Arc::new(Mutex::new(None)),
            app_handle: Arc::new(Mutex::new(None)),
            ws_sessions: Arc::new(Mutex::new(HashMap::new())),
            discovered_peers: Arc::new(Mutex::new(HashMap::new())),
            peer_addrs: Arc::new(Mutex::new(HashMap::new())),
            udp_socket: Arc::new(Mutex::new(None)),
            code_offers: Arc::new(Mutex::new(HashMap::new())),
            code_offer_waiters: Arc::new(Mutex::new(HashMap::new())),
            code_answer_waiters: Arc::new(Mutex::new(HashMap::new())),
            code_ice_waiters: Arc::new(Mutex::new(HashMap::new())),
            outgoing_invites: Arc::new(Mutex::new(HashMap::new())),
            incoming_invites: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn set_display_name(&self, name: String) {
        let clean = name.trim();
        if !clean.is_empty() {
            *self.display_name.lock().unwrap() = clean.to_string();
            if let Some(ref mut info) = *self.local_info.lock().unwrap() {
                info.name = clean.to_string();
            }
            self.send_probe_and_beacon();
        }
    }

    pub fn clear_sessions(&self) {
        self.ws_sessions.lock().unwrap().clear();
        self.code_offers.lock().unwrap().clear();
        self.code_offer_waiters.lock().unwrap().clear();
        self.code_answer_waiters.lock().unwrap().clear();
        self.code_ice_waiters.lock().unwrap().clear();
        self.outgoing_invites.lock().unwrap().clear();
        self.incoming_invites.lock().unwrap().clear();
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

    pub fn get_peers(&self) -> Vec<LanPeer> {
        let map = self.discovered_peers.lock().unwrap();
        let mut peers: Vec<LanPeer> = map
            .values()
            .filter(|(_, seen)| seen.elapsed() <= PEER_STALE_AFTER)
            .map(|(p, _)| p.clone())
            .collect();
        peers.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.ip.cmp(&b.ip)));
        peers
    }

    pub fn rescan(&self, app: &AppHandle) -> Vec<LanPeer> {
        self.send_probe_and_beacon();
        let peers = self.get_peers();
        for peer in &peers {
            let _ = app.emit("lan-peer-found", peer.clone());
        }
        peers
    }

    fn send_probe_and_beacon(&self) {
        let sock_opt = self.udp_socket.lock().unwrap().clone();
        let info_opt = self.local_info.lock().unwrap().clone();
        let name = self.display_name.lock().unwrap().clone();
        let peer_id = self.peer_id.clone();

        if let (Some(sock), Some(info)) = (sock_opt, info_opt) {
            tauri::async_runtime::spawn(async move {
                let probe = serde_json::to_vec(&LanPacket::Probe {
                    peer_id: peer_id.clone(),
                })
                .unwrap_or_default();
                let beacon = serde_json::to_vec(&LanPacket::Beacon {
                    peer_id,
                    name,
                    ws_port: info.ws_port,
                })
                .unwrap_or_default();

                for target in compute_broadcast_targets() {
                    let _ = sock.send_to(&probe, target).await;
                    let _ = sock.send_to(&beacon, target).await;
                }
            });
        }
    }

    fn resolve_peer_targets(&self, peer_id: &str) -> (Option<SocketAddr>, Option<String>) {
        let udp_direct = self.peer_addrs.lock().unwrap().get(peer_id).copied();
        let peer_opt = self
            .discovered_peers
            .lock()
            .unwrap()
            .get(peer_id)
            .map(|(p, _)| p.clone());

        let ws_url = peer_opt.as_ref().map(|p| p.ws_url.clone());
        let udp_addr = udp_direct.or_else(|| {
            peer_opt
                .and_then(|p| p.ip.parse::<IpAddr>().ok())
                .map(|ip| SocketAddr::new(ip, LAN_UDP_PORT))
        });

        (udp_addr, ws_url)
    }

    pub fn send_invite(
        &self,
        peer_id: String,
        room_name: String,
        is_group: bool,
        offer_sdp: String,
    ) -> Result<String, String> {
        let (udp_addr, ws_url) = self.resolve_peer_targets(&peer_id);
        if udp_addr.is_none() && ws_url.is_none() {
            return Err("LAN peer is no longer reachable. Click Rescan and try again.".into());
        }

        let invite_id = format!("inv-{}-{}", OsRng.gen_range(100000..999999), std::process::id());
        let offer_sdp_b64 = compress_str(&offer_sdp)?;
        let from_name = self.display_name.lock().unwrap().clone();
        let reply_ws_port = self
            .local_info
            .lock()
            .unwrap()
            .as_ref()
            .map(|i| i.ws_port)
            .unwrap_or(5201);

        {
            let mut map = self.outgoing_invites.lock().unwrap();
            map.insert(
                invite_id.clone(),
                OutgoingInvite {
                    peer_udp_addr: udp_addr,
                    peer_ws_url: ws_url.clone(),
                    acked: false,
                    accepted: false,
                    done: false,
                    seen_ice: HashSet::new(),
                },
            );
        }

        let pkt_bytes = serde_json::to_vec(&LanPacket::InviteRequest {
            invite_id: invite_id.clone(),
            from_peer_id: self.peer_id.clone(),
            from_name,
            room_name,
            is_group,
            offer_sdp_b64,
            reply_ws_port,
        })
        .map_err(|e| e.to_string())?;

        let udp_sock = self.udp_socket.lock().unwrap().clone();
        let outgoing_ref = self.outgoing_invites.clone();
        let id_clone = invite_id.clone();

        tauri::async_runtime::spawn(async move {
            for attempt in 0..28 {
                let should_stop = {
                    let guard = outgoing_ref.lock().unwrap();
                    match guard.get(&id_clone) {
                        Some(entry) => entry.acked || entry.done,
                        None => true,
                    }
                };
                if should_stop {
                    break;
                }

                // Send over both UDP + WebSocket on attempt 0; retry UDP every 700ms and WS every ~2.1s until ACK.
                let ws_this = if attempt % 3 == 0 {
                    ws_url.clone()
                } else {
                    None
                };
                deliver_lan_packet(udp_sock.clone(), udp_addr, ws_this, pkt_bytes.clone()).await;
                tokio::time::sleep(Duration::from_millis(700)).await;
            }
        });

        Ok(invite_id)
    }

    pub fn accept_invite(&self, invite_id: String, answer_sdp: String) -> Result<(), String> {
        let (udp_addr, ws_url) = {
            let guard = self.incoming_invites.lock().unwrap();
            let meta = guard
                .get(&invite_id)
                .ok_or_else(|| "LAN invite is no longer active".to_string())?;
            (meta.from_udp_addr, meta.from_ws_url.clone())
        };

        let answer_sdp_b64 = compress_str(&answer_sdp)?;
        let from_name = self.display_name.lock().unwrap().clone();
        let pkt_bytes = serde_json::to_vec(&LanPacket::InviteAccept {
            invite_id: invite_id.clone(),
            from_peer_id: self.peer_id.clone(),
            from_name,
            answer_sdp_b64,
        })
        .map_err(|e| e.to_string())?;

        let udp_sock = self.udp_socket.lock().unwrap().clone();
        let incoming_ref = self.incoming_invites.clone();
        let id_clone = invite_id;

        tauri::async_runtime::spawn(async move {
            for attempt in 0..16 {
                let should_stop = {
                    let guard = incoming_ref.lock().unwrap();
                    match guard.get(&id_clone) {
                        Some(meta) => meta.accept_acked,
                        None => true,
                    }
                };
                if should_stop {
                    break;
                }

                let ws_this = if attempt % 2 == 0 {
                    ws_url.clone()
                } else {
                    None
                };
                deliver_lan_packet(udp_sock.clone(), udp_addr, ws_this, pkt_bytes.clone()).await;
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        });

        Ok(())
    }

    pub fn decline_invite(&self, invite_id: String) -> Result<(), String> {
        let removed = self.incoming_invites.lock().unwrap().remove(&invite_id);
        let Some(meta) = removed else {
            return Ok(());
        };
        let from_name = self.display_name.lock().unwrap().clone();
        let pkt_bytes = serde_json::to_vec(&LanPacket::InviteDecline {
            invite_id,
            from_name,
        })
        .map_err(|e| e.to_string())?;
        let udp_sock = self.udp_socket.lock().unwrap().clone();

        tauri::async_runtime::spawn(async move {
            deliver_lan_packet(udp_sock, meta.from_udp_addr, meta.from_ws_url, pkt_bytes).await;
        });

        Ok(())
    }

    pub fn cancel_invite(&self, invite_id: String) -> Result<(), String> {
        let removed = self.outgoing_invites.lock().unwrap().remove(&invite_id);
        let Some(entry) = removed else {
            return Ok(());
        };
        let pkt_bytes = serde_json::to_vec(&LanPacket::InviteCancel { invite_id })
            .map_err(|e| e.to_string())?;
        let udp_sock = self.udp_socket.lock().unwrap().clone();

        tauri::async_runtime::spawn(async move {
            deliver_lan_packet(udp_sock, entry.peer_udp_addr, entry.peer_ws_url, pkt_bytes).await;
        });

        Ok(())
    }

    pub fn send_invite_ice(&self, invite_id: String, candidate_json: String) -> Result<(), String> {
        let (udp_addr, ws_url) = {
            if let Some(out) = self.outgoing_invites.lock().unwrap().get(&invite_id) {
                (out.peer_udp_addr, out.peer_ws_url.clone())
            } else if let Some(inc) = self.incoming_invites.lock().unwrap().get(&invite_id) {
                (inc.from_udp_addr, inc.from_ws_url.clone())
            } else {
                return Ok(());
            }
        };

        let pkt_bytes = serde_json::to_vec(&LanPacket::InviteIce {
            invite_id,
            candidate_json,
        })
        .map_err(|e| e.to_string())?;
        let udp_sock = self.udp_socket.lock().unwrap().clone();

        tauri::async_runtime::spawn(async move {
            deliver_lan_packet(udp_sock, udp_addr, ws_url, pkt_bytes).await;
        });

        Ok(())
    }

    pub fn register_code_offer(
        &self,
        hash: &str,
        encrypted_offer: Vec<u8>,
        answer_tx: oneshot::Sender<Vec<u8>>,
    ) {
        self.code_offers
            .lock()
            .unwrap()
            .insert(hash.to_string(), encrypted_offer);
        self.code_answer_waiters
            .lock()
            .unwrap()
            .insert(hash.to_string(), answer_tx);
    }

    pub fn clear_code_offer(&self, hash: &str) {
        self.code_offers.lock().unwrap().remove(hash);
        self.code_answer_waiters.lock().unwrap().remove(hash);
    }

    pub fn register_code_ice_waiter(
        &self,
        hash: &str,
        tx: mpsc::UnboundedSender<(bool, Vec<u8>)>,
    ) {
        self.code_ice_waiters
            .lock()
            .unwrap()
            .insert(hash.to_string(), tx);
    }

    pub fn clear_code_ice_waiter(&self, hash: &str) {
        self.code_ice_waiters.lock().unwrap().remove(hash);
    }

    pub async fn send_lan_code_ice(
        &self,
        peer_addr: Option<SocketAddr>,
        hash: &str,
        from_host: bool,
        encrypted_ice: &[u8],
    ) {
        let Some(sock) = self.udp_socket.lock().unwrap().clone() else {
            return;
        };
        let Ok(bytes) = serde_json::to_vec(&LanPacket::CodeIce {
            hash: hash.to_string(),
            from_host,
            data: B64.encode(encrypted_ice),
        }) else {
            return;
        };

        if let Some(addr) = peer_addr {
            let _ = sock.send_to(&bytes, addr).await;
            let _ = sock.send_to(&bytes, SocketAddr::new(addr.ip(), LAN_UDP_PORT)).await;
        } else {
            for target in compute_broadcast_targets() {
                let _ = sock.send_to(&bytes, target).await;
            }
        }
    }

    pub async fn query_lan_code(
        &self,
        hash: &str,
        timeout: Duration,
    ) -> Option<(SocketAddr, Vec<u8>)> {
        let sock = self.udp_socket.lock().unwrap().clone()?;
        let (tx, mut rx) = mpsc::unbounded_channel::<(SocketAddr, Vec<u8>)>();
        self.code_offer_waiters
            .lock()
            .unwrap()
            .insert(hash.to_string(), tx);

        let query_bytes = serde_json::to_vec(&LanPacket::CodeQuery {
            hash: hash.to_string(),
        })
        .ok()?;

        for target in compute_broadcast_targets() {
            let _ = sock.send_to(&query_bytes, target).await;
        }

        let res = tokio::time::timeout(timeout, rx.recv()).await.ok().flatten();
        self.code_offer_waiters.lock().unwrap().remove(hash);
        res
    }

    pub async fn send_lan_code_answer(
        &self,
        host_addr: SocketAddr,
        hash: &str,
        encrypted_answer: &[u8],
    ) {
        let sock_opt = self.udp_socket.lock().unwrap().clone();
        if let Some(sock) = sock_opt {
            if let Ok(bytes) = serde_json::to_vec(&LanPacket::CodeAnswer {
                hash: hash.to_string(),
                data: B64.encode(encrypted_answer),
            }) {
                let _ = sock.send_to(&bytes, host_addr).await;
                let _ = sock
                    .send_to(&bytes, SocketAddr::new(host_addr.ip(), LAN_UDP_PORT))
                    .await;
            }
        }
    }

    pub async fn start_discovery(&self, app: AppHandle) -> Result<LocalPeerInfo, String> {
        *self.app_handle.lock().unwrap() = Some(app.clone());

        if let Some(existing) = self.local_info.lock().unwrap().clone() {
            self.rescan(&app);
            return Ok(existing);
        }

        let ws_port = start_ws_signaling_server(
            app.clone(),
            self.peer_id.clone(),
            self.display_name.clone(),
            self.ws_sessions.clone(),
            self.discovered_peers.clone(),
            self.peer_addrs.clone(),
            self.udp_socket.clone(),
            self.code_offers.clone(),
            self.code_offer_waiters.clone(),
            self.code_answer_waiters.clone(),
            self.code_ice_waiters.clone(),
            self.outgoing_invites.clone(),
            self.incoming_invites.clone(),
        )
        .await?;

        let local_ip = detect_local_ip();
        let local_ip_str = local_ip.to_string();
        let instance_name = self.display_name.lock().unwrap().clone();
        let local_info = LocalPeerInfo {
            peer_id: self.peer_id.clone(),
            name: instance_name.clone(),
            ip: local_ip_str.clone(),
            ws_port,
            ws_url: format_ws_url(&local_ip_str, ws_port),
        };

        *self.local_info.lock().unwrap() = Some(local_info.clone());

        // Engine 1: Fast UDP broadcast + multicast beacon & invite transport
        if let Ok(udp) = bind_lan_udp_socket() {
            let udp_arc = Arc::new(udp);
            *self.udp_socket.lock().unwrap() = Some(udp_arc.clone());

            spawn_udp_discovery_loop(
                app.clone(),
                udp_arc,
                self.peer_id.clone(),
                self.display_name.clone(),
                ws_port,
                self.discovered_peers.clone(),
                self.peer_addrs.clone(),
                self.code_offers.clone(),
                self.code_offer_waiters.clone(),
                self.code_answer_waiters.clone(),
                self.code_ice_waiters.clone(),
                self.outgoing_invites.clone(),
                self.incoming_invites.clone(),
            );
        }

        // Engine 2: Secondary mDNS discovery feeding the same deduplicated peer map
        spawn_mdns_listener(
            app.clone(),
            self.peer_id.clone(),
            instance_name,
            local_ip_str,
            ws_port,
            self.discovered_peers.clone(),
        );

        // Reaper task: removes stale peers cleanly after 8s without mDNS TTL flicker
        let peers_for_reaper = self.discovered_peers.clone();
        let addrs_for_reaper = self.peer_addrs.clone();
        let app_for_reaper = app.clone();
        tauri::async_runtime::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(2));
            loop {
                ticker.tick().await;
                let removed_ids: Vec<String> = {
                    let mut map = peers_for_reaper.lock().unwrap();
                    let stale: Vec<String> = map
                        .iter()
                        .filter(|(_, (_, seen))| seen.elapsed() > PEER_STALE_AFTER)
                        .map(|(k, _)| k.clone())
                        .collect();
                    for key in &stale {
                        map.remove(key);
                    }
                    stale
                };
                if !removed_ids.is_empty() {
                    let mut addrs = addrs_for_reaper.lock().unwrap();
                    for id in &removed_ids {
                        addrs.remove(id);
                    }
                }
                for id in removed_ids {
                    let _ = app_for_reaper.emit("lan-peer-removed", id);
                }
            }
        });

        Ok(local_info)
    }
}

fn compress_str(input: &str) -> Result<String, String> {
    let mut encoder = DeflateEncoder::new(Vec::new(), Compression::best());
    encoder
        .write_all(input.as_bytes())
        .map_err(|e| format!("Compress error: {}", e))?;
    let bytes = encoder
        .finish()
        .map_err(|e| format!("Compress finish error: {}", e))?;
    Ok(B64.encode(bytes))
}

fn decompress_str(encoded: &str) -> Result<String, String> {
    let raw = B64
        .decode(encoded)
        .map_err(|e| format!("Base64 decode error: {}", e))?;
    let mut decoder = DeflateDecoder::new(raw.as_slice());
    let mut out = String::new();
    decoder
        .read_to_string(&mut out)
        .map_err(|e| format!("Decompress error: {}", e))?;
    Ok(out)
}

async fn deliver_lan_packet(
    udp_opt: Option<Arc<UdpSocket>>,
    udp_addr_opt: Option<SocketAddr>,
    ws_url_opt: Option<String>,
    bytes: Vec<u8>,
) {
    if let (Some(sock), Some(addr)) = (udp_opt, udp_addr_opt) {
        let _ = sock.send_to(&bytes, addr).await;
        let std_port_addr = SocketAddr::new(addr.ip(), LAN_UDP_PORT);
        if std_port_addr != addr {
            let _ = sock.send_to(&bytes, std_port_addr).await;
        }
    }

    if let Some(ws_url) = ws_url_opt {
        if let Ok(text) = String::from_utf8(bytes) {
            tauri::async_runtime::spawn(async move {
                if let Ok(Ok((mut ws, _))) =
                    tokio::time::timeout(Duration::from_secs(2), connect_async(&ws_url)).await
                {
                    let _ = ws.send(Message::Text(text)).await;
                    let _ = ws.close(None).await;
                }
            });
        }
    }
}

struct DispatchContext<'a> {
    app: &'a AppHandle,
    udp_sock: Option<Arc<UdpSocket>>,
    my_peer_id: &'a str,
    my_name: &'a str,
    my_ws_port: u16,
    discovered_peers: &'a Arc<Mutex<HashMap<String, (LanPeer, Instant)>>>,
    peer_addrs: &'a Arc<Mutex<HashMap<String, SocketAddr>>>,
    code_offers: &'a Arc<Mutex<HashMap<String, Vec<u8>>>>,
    code_offer_waiters: &'a Arc<Mutex<HashMap<String, mpsc::UnboundedSender<(SocketAddr, Vec<u8>)>>>>,
    code_answer_waiters: &'a Arc<Mutex<HashMap<String, oneshot::Sender<Vec<u8>>>>>,
    code_ice_waiters: &'a Arc<Mutex<CodeIceWaiterMap>>,
    outgoing_invites: &'a Arc<Mutex<HashMap<String, OutgoingInvite>>>,
    incoming_invites: &'a Arc<Mutex<HashMap<String, IncomingInviteMeta>>>,
}

async fn handle_lan_packet(pkt: LanPacket, src_addr: SocketAddr, from_udp: bool, ctx: DispatchContext<'_>) {
    match pkt {
        LanPacket::Beacon {
            peer_id,
            name,
            ws_port: peer_ws_port,
        } => {
            if peer_id == ctx.my_peer_id {
                return;
            }
            if from_udp {
                ctx.peer_addrs.lock().unwrap().insert(peer_id.clone(), src_addr);
            }
            let ip = src_addr.ip().to_string();
            let peer = LanPeer {
                id: peer_id,
                name,
                ws_url: format_ws_url(&ip, peer_ws_port),
                ip,
                ws_port: peer_ws_port,
            };
            upsert_peer(ctx.app, ctx.discovered_peers, peer);
        }

        LanPacket::Probe { peer_id } => {
            if peer_id == ctx.my_peer_id {
                return;
            }
            if let (true, Some(sock)) = (from_udp, ctx.udp_sock) {
                if let Ok(bytes) = serde_json::to_vec(&LanPacket::Beacon {
                    peer_id: ctx.my_peer_id.to_string(),
                    name: ctx.my_name.to_string(),
                    ws_port: ctx.my_ws_port,
                }) {
                    let _ = sock.send_to(&bytes, src_addr).await;
                }
            }
        }

        LanPacket::CodeQuery { hash } => {
            let offer_opt = ctx.code_offers.lock().unwrap().get(&hash).cloned();
            if let (Some(data), Some(sock)) = (offer_opt, ctx.udp_sock) {
                if let Ok(bytes) = serde_json::to_vec(&LanPacket::CodeOffer {
                    hash,
                    data: B64.encode(&data),
                }) {
                    let _ = sock.send_to(&bytes, src_addr).await;
                }
            }
        }

        LanPacket::CodeOffer { hash, data } => {
            if let Ok(decoded) = B64.decode(data) {
                if let Some(tx) = ctx.code_offer_waiters.lock().unwrap().get(&hash).cloned() {
                    let _ = tx.send((src_addr, decoded));
                }
            }
        }

        LanPacket::CodeAnswer { hash, data } => {
            if let Ok(decoded) = B64.decode(data) {
                if let Some(tx) = ctx.code_answer_waiters.lock().unwrap().remove(&hash) {
                    let _ = tx.send(decoded);
                }
            }
        }

        LanPacket::CodeIce {
            hash,
            from_host,
            data,
        } => {
            if let Ok(decoded) = B64.decode(data) {
                if let Some(tx) = ctx.code_ice_waiters.lock().unwrap().get(&hash).cloned() {
                    let _ = tx.send((from_host, decoded));
                }
            }
        }

        LanPacket::InviteRequest {
            invite_id,
            from_peer_id,
            from_name,
            room_name,
            is_group,
            offer_sdp_b64,
            reply_ws_port,
        } => {
            if from_peer_id == ctx.my_peer_id {
                return;
            }
            let ip_str = src_addr.ip().to_string();
            let reply_ws_url = (reply_ws_port > 0).then(|| format_ws_url(&ip_str, reply_ws_port));
            let reply_udp_addr = if from_udp {
                ctx.peer_addrs
                    .lock()
                    .unwrap()
                    .insert(from_peer_id.clone(), src_addr);
                Some(src_addr)
            } else {
                Some(SocketAddr::new(src_addr.ip(), LAN_UDP_PORT))
            };

            if reply_ws_port > 0 {
                upsert_peer(
                    ctx.app,
                    ctx.discovered_peers,
                    LanPeer {
                        id: from_peer_id.clone(),
                        name: from_name.clone(),
                        ip: ip_str,
                        ws_port: reply_ws_port,
                        ws_url: format_ws_url(&src_addr.ip().to_string(), reply_ws_port),
                    },
                );
            }

            let is_new = {
                let mut map = ctx.incoming_invites.lock().unwrap();
                if map.contains_key(&invite_id) {
                    false
                } else {
                    map.insert(
                        invite_id.clone(),
                        IncomingInviteMeta {
                            from_udp_addr: reply_udp_addr,
                            from_ws_url: reply_ws_url.clone(),
                            accept_acked: false,
                            seen_ice: HashSet::new(),
                        },
                    );
                    true
                }
            };

            if let Ok(ack_bytes) = serde_json::to_vec(&LanPacket::InviteAck {
                invite_id: invite_id.clone(),
            }) {
                deliver_lan_packet(ctx.udp_sock, reply_udp_addr, reply_ws_url, ack_bytes).await;
            }

            if is_new {
                if let Ok(offer_sdp) = decompress_str(&offer_sdp_b64) {
                    let _ = ctx.app.emit(
                        "lan-invite-received",
                        LanInviteEvent {
                            invite_id,
                            from_peer_id,
                            from_name,
                            room_name,
                            is_group,
                            offer_sdp,
                        },
                    );
                } else {
                    ctx.incoming_invites.lock().unwrap().remove(&invite_id);
                }
            }
        }

        LanPacket::InviteAck { invite_id } => {
            if let Some(entry) = ctx.outgoing_invites.lock().unwrap().get_mut(&invite_id) {
                entry.acked = true;
                if from_udp {
                    entry.peer_udp_addr = Some(src_addr);
                }
            }
        }

        LanPacket::InviteAccept {
            invite_id,
            from_peer_id: _,
            from_name,
            answer_sdp_b64,
        } => {
            let (should_emit, udp_addr, ws_url) = {
                let mut map = ctx.outgoing_invites.lock().unwrap();
                if let Some(entry) = map.get_mut(&invite_id) {
                    let first = !entry.accepted;
                    entry.accepted = true;
                    entry.acked = true;
                    entry.done = true;
                    if from_udp {
                        entry.peer_udp_addr = Some(src_addr);
                    }
                    (first, entry.peer_udp_addr, entry.peer_ws_url.clone())
                } else {
                    (false, None, None)
                }
            };

            if let Ok(ack_bytes) = serde_json::to_vec(&LanPacket::InviteAcceptAck {
                invite_id: invite_id.clone(),
            }) {
                let target_udp = udp_addr.or(from_udp.then_some(src_addr));
                deliver_lan_packet(ctx.udp_sock, target_udp, ws_url, ack_bytes).await;
            }

            if should_emit {
                if let Ok(answer_sdp) = decompress_str(&answer_sdp_b64) {
                    let _ = ctx.app.emit(
                        "lan-invite-accepted",
                        LanInviteAcceptedEvent {
                            invite_id,
                            from_name,
                            answer_sdp,
                        },
                    );
                }
            }
        }

        LanPacket::InviteAcceptAck { invite_id } => {
            if let Some(meta) = ctx.incoming_invites.lock().unwrap().get_mut(&invite_id) {
                meta.accept_acked = true;
            }
        }

        LanPacket::InviteDecline {
            invite_id,
            from_name,
        } => {
            let should_emit = {
                let mut map = ctx.outgoing_invites.lock().unwrap();
                if let Some(entry) = map.get_mut(&invite_id) {
                    let first = !entry.done;
                    entry.done = true;
                    entry.acked = true;
                    first
                } else {
                    false
                }
            };

            if should_emit {
                let _ = ctx.app.emit(
                    "lan-invite-declined",
                    LanInviteDeclinedEvent {
                        invite_id,
                        from_name,
                    },
                );
            }
        }

        LanPacket::InviteCancel { invite_id } => {
            if ctx.incoming_invites.lock().unwrap().remove(&invite_id).is_some() {
                let _ = ctx.app.emit("lan-invite-cancelled", invite_id);
            }
        }

        LanPacket::InviteIce {
            invite_id,
            candidate_json,
        } => {
            let should_emit = {
                let mut out_map = ctx.outgoing_invites.lock().unwrap();
                if let Some(out) = out_map.get_mut(&invite_id) {
                    out.seen_ice.insert(candidate_json.clone())
                } else {
                    drop(out_map);
                    let mut in_map = ctx.incoming_invites.lock().unwrap();
                    if let Some(inc) = in_map.get_mut(&invite_id) {
                        inc.seen_ice.insert(candidate_json.clone())
                    } else {
                        false
                    }
                }
            };

            if should_emit {
                let _ = ctx.app.emit(
                    "lan-invite-ice",
                    LanInviteIceEvent {
                        invite_id,
                        candidate_json,
                    },
                );
            }
        }
    }
}

fn bind_lan_udp_socket() -> std::io::Result<UdpSocket> {
    let socket = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    socket.set_reuse_address(true)?;
    socket.set_broadcast(true)?;
    socket.set_nonblocking(true)?;

    let primary_addr = SocketAddr::from((Ipv4Addr::UNSPECIFIED, LAN_UDP_PORT));
    if socket.bind(&primary_addr.into()).is_err() {
        let fallback_addr = SocketAddr::from((Ipv4Addr::UNSPECIFIED, 0));
        socket.bind(&fallback_addr.into())?;
    }

    let std_sock: std::net::UdpSocket = socket.into();
    let _ = std_sock.join_multicast_v4(&LAN_MULTICAST_V4, &Ipv4Addr::UNSPECIFIED);
    UdpSocket::from_std(std_sock)
}

#[allow(clippy::too_many_arguments)]
fn spawn_udp_discovery_loop(
    app: AppHandle,
    sock: Arc<UdpSocket>,
    my_peer_id: String,
    display_name: Arc<Mutex<String>>,
    ws_port: u16,
    discovered_peers: Arc<Mutex<HashMap<String, (LanPeer, Instant)>>>,
    peer_addrs: Arc<Mutex<HashMap<String, SocketAddr>>>,
    code_offers: Arc<Mutex<HashMap<String, Vec<u8>>>>,
    code_offer_waiters: Arc<Mutex<HashMap<String, mpsc::UnboundedSender<(SocketAddr, Vec<u8>)>>>>,
    code_answer_waiters: Arc<Mutex<HashMap<String, oneshot::Sender<Vec<u8>>>>>,
    code_ice_waiters: Arc<Mutex<CodeIceWaiterMap>>,
    outgoing_invites: Arc<Mutex<HashMap<String, OutgoingInvite>>>,
    incoming_invites: Arc<Mutex<HashMap<String, IncomingInviteMeta>>>,
) {
    tauri::async_runtime::spawn(async move {
        let mut buf = [0u8; 16384];
        let mut beacon_interval = tokio::time::interval(Duration::from_millis(1500));

        // Immediate initial probe on startup
        let probe_bytes = serde_json::to_vec(&LanPacket::Probe {
            peer_id: my_peer_id.clone(),
        })
        .unwrap_or_default();
        for target in compute_broadcast_targets() {
            let _ = sock.send_to(&probe_bytes, target).await;
        }

        loop {
            tokio::select! {
                _ = beacon_interval.tick() => {
                    let current_name = display_name.lock().unwrap().clone();
                    if let Ok(bytes) = serde_json::to_vec(&LanPacket::Beacon {
                        peer_id: my_peer_id.clone(),
                        name: current_name,
                        ws_port,
                    }) {
                        for target in compute_broadcast_targets() {
                            let _ = sock.send_to(&bytes, target).await;
                        }
                    }
                }

                Ok((len, src_addr)) = sock.recv_from(&mut buf) => {
                    let Ok(pkt) = serde_json::from_slice::<LanPacket>(&buf[..len]) else {
                        continue;
                    };
                    let current_name = display_name.lock().unwrap().clone();
                    handle_lan_packet(
                        pkt,
                        src_addr,
                        true,
                        DispatchContext {
                            app: &app,
                            udp_sock: Some(sock.clone()),
                            my_peer_id: &my_peer_id,
                            my_name: &current_name,
                            my_ws_port: ws_port,
                            discovered_peers: &discovered_peers,
                            peer_addrs: &peer_addrs,
                            code_offers: &code_offers,
                            code_offer_waiters: &code_offer_waiters,
                            code_answer_waiters: &code_answer_waiters,
                            code_ice_waiters: &code_ice_waiters,
                            outgoing_invites: &outgoing_invites,
                            incoming_invites: &incoming_invites,
                        },
                    )
                    .await;
                }
            }
        }
    });
}

fn spawn_mdns_listener(
    app: AppHandle,
    my_peer_id: String,
    my_name: String,
    my_ip: String,
    ws_port: u16,
    discovered_peers: Arc<Mutex<HashMap<String, (LanPeer, Instant)>>>,
) {
    std::thread::spawn(move || {
        let mdns = match ServiceDaemon::new() {
            Ok(d) => d,
            Err(_) => return,
        };
        let service_type = "_ghostmeet._udp.local.";
        let host_name = format!("{}.local.", my_peer_id);

        let mut properties = HashMap::new();
        properties.insert("ws_port".to_string(), ws_port.to_string());
        properties.insert("name".to_string(), my_name);
        properties.insert("peer_id".to_string(), my_peer_id.clone());

        if let Ok(my_service) = ServiceInfo::new(
            service_type,
            &my_peer_id,
            &host_name,
            &my_ip,
            ws_port,
            Some(properties),
        ) {
            let _ = mdns.register(my_service);
        }

        if let Ok(receiver) = mdns.browse(service_type) {
            while let Ok(event) = receiver.recv() {
                if let ServiceEvent::ServiceResolved(info) = event {
                    let fullname = info.get_fullname().to_string();
                    let peer_id = info
                        .get_property_val_str("peer_id")
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| fullname.clone());

                    if peer_id == my_peer_id {
                        continue;
                    }

                    let peer_name = info
                        .get_property_val_str("name")
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| peer_id.clone());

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
                            id: peer_id,
                            name: peer_name,
                            ws_url: format_ws_url(&ip, peer_port),
                            ip,
                            ws_port: peer_port,
                        };
                        upsert_peer(&app, &discovered_peers, peer);
                    }
                }
            }
        }
    });
}

fn upsert_peer(
    app: &AppHandle,
    discovered_peers: &Arc<Mutex<HashMap<String, (LanPeer, Instant)>>>,
    peer: LanPeer,
) {
    let should_emit = {
        let mut map = discovered_peers.lock().unwrap();
        let changed = match map.get(&peer.id) {
            Some((existing, _)) => {
                existing.name != peer.name
                    || existing.ip != peer.ip
                    || existing.ws_port != peer.ws_port
            }
            None => true,
        };
        map.insert(peer.id.clone(), (peer.clone(), Instant::now()));
        changed
    };

    if should_emit {
        let _ = app.emit("lan-peer-found", peer);
    }
}

fn compute_broadcast_targets() -> Vec<SocketAddr> {
    let mut targets = HashSet::new();
    targets.insert(SocketAddr::from((Ipv4Addr::BROADCAST, LAN_UDP_PORT)));
    targets.insert(SocketAddr::from((LAN_MULTICAST_V4, LAN_UDP_PORT)));
    targets.insert(SocketAddr::from((Ipv4Addr::LOCALHOST, LAN_UDP_PORT)));

    if let Ok(ifas) = local_ip_address::list_afinet_netifas() {
        for (_, ip) in ifas {
            if let IpAddr::V4(v4) = ip {
                if !v4.is_loopback() && !v4.is_link_local() {
                    let o = v4.octets();
                    let subnet_bcast = Ipv4Addr::new(o[0], o[1], o[2], 255);
                    targets.insert(SocketAddr::from((subnet_bcast, LAN_UDP_PORT)));
                }
            }
        }
    }

    targets.into_iter().collect()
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

#[allow(clippy::too_many_arguments)]
async fn start_ws_signaling_server(
    app: AppHandle,
    my_peer_id: String,
    display_name: Arc<Mutex<String>>,
    sessions: Arc<Mutex<HashMap<String, mpsc::UnboundedSender<String>>>>,
    discovered_peers: Arc<Mutex<HashMap<String, (LanPeer, Instant)>>>,
    peer_addrs: Arc<Mutex<HashMap<String, SocketAddr>>>,
    udp_socket: Arc<Mutex<Option<Arc<UdpSocket>>>>,
    code_offers: Arc<Mutex<HashMap<String, Vec<u8>>>>,
    code_offer_waiters: Arc<Mutex<HashMap<String, mpsc::UnboundedSender<(SocketAddr, Vec<u8>)>>>>,
    code_answer_waiters: Arc<Mutex<HashMap<String, oneshot::Sender<Vec<u8>>>>>,
    code_ice_waiters: Arc<Mutex<CodeIceWaiterMap>>,
    outgoing_invites: Arc<Mutex<HashMap<String, OutgoingInvite>>>,
    incoming_invites: Arc<Mutex<HashMap<String, IncomingInviteMeta>>>,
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
            let my_id_clone = my_peer_id.clone();
            let name_clone = display_name.clone();
            let sessions_clone = sessions.clone();
            let peers_clone = discovered_peers.clone();
            let addrs_clone = peer_addrs.clone();
            let udp_clone = udp_socket.clone();
            let offers_clone = code_offers.clone();
            let offer_waiters_clone = code_offer_waiters.clone();
            let answer_waiters_clone = code_answer_waiters.clone();
            let ice_waiters_clone = code_ice_waiters.clone();
            let outgoing_clone = outgoing_invites.clone();
            let incoming_clone = incoming_invites.clone();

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
                        if let Ok(pkt) = serde_json::from_str::<LanPacket>(&text) {
                            let current_name = name_clone.lock().unwrap().clone();
                            let sock_opt = udp_clone.lock().unwrap().clone();
                            handle_lan_packet(
                                pkt,
                                peer_addr,
                                false,
                                DispatchContext {
                                    app: &app_clone,
                                    udp_sock: sock_opt,
                                    my_peer_id: &my_id_clone,
                                    my_name: &current_name,
                                    my_ws_port: port,
                                    discovered_peers: &peers_clone,
                                    peer_addrs: &addrs_clone,
                                    code_offers: &offers_clone,
                                    code_offer_waiters: &offer_waiters_clone,
                                    code_answer_waiters: &answer_waiters_clone,
                                    code_ice_waiters: &ice_waiters_clone,
                                    outgoing_invites: &outgoing_clone,
                                    incoming_invites: &incoming_clone,
                                },
                            )
                            .await;
                        } else if let Ok(payload) = serde_json::from_str::<serde_json::Value>(&text)
                        {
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
