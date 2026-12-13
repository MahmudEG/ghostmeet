use crate::state::AppState;
use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use futures_util::StreamExt;
use libp2p::{
    dcutr, identify, kad, mdns, noise, relay,
    swarm::{NetworkBehaviour, SwarmEvent},
    tcp, yamux, Multiaddr, PeerId, StreamProtocol, Swarm, SwarmBuilder,
};
use rand::{rngs::OsRng, RngCore};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    str::FromStr,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::{AppHandle, Emitter};
use tokio::sync::{mpsc, oneshot};
use zeroize::Zeroizing;

pub const INVITE_TTL_SECS: u64 = 60;

// 32 unambiguous uppercase alphanumeric characters (no I, O, 0, 1) -> zero modulo bias over u8.
const CODE_ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const BOOTSTRAP_PEERS: &[(&str, &str)] = &[
    (
        "QmNnooDu7bfjPFoTZYxMNLWUQJyrVwtbZg5gBMjTezGAJN",
        "/dnsaddr/bootstrap.libp2p.io",
    ),
    (
        "QmQCU2EcMqAqQPR2i9bChDtGNJchTbq5TbXJJ16u19uLTa",
        "/dnsaddr/bootstrap.libp2p.io",
    ),
    (
        "QmbLHAnMoJPWSCR5Zhtx6BHJX9KiKNN6tpvbUcqanj75Nb",
        "/dnsaddr/bootstrap.libp2p.io",
    ),
    (
        "QmcZf59bWwK5XFi76CZX8cbJ4BhTzzA3gU1ZjYZcYW3dwt",
        "/dnsaddr/bootstrap.libp2p.io",
    ),
];

#[derive(Debug, Clone, Serialize)]
pub struct SignalPayload {
    pub code: String,
    pub sdp: String,
}

struct ActiveDiscovery {
    session_id: u64,
    #[allow(dead_code)]
    code: Zeroizing<String>,
    cancel_tx: Option<oneshot::Sender<()>>,
    answer_tx: Option<mpsc::UnboundedSender<Zeroizing<String>>>,
    locked: bool,
}

pub struct GhostMeetP2p {
    active: Arc<Mutex<Option<ActiveDiscovery>>>,
    next_id: AtomicU64,
}

impl GhostMeetP2p {
    pub fn new() -> Self {
        Self {
            active: Arc::new(Mutex::new(None)),
            next_id: AtomicU64::new(1),
        }
    }

    /// Immediately shuts down any active discovery Swarm and zeroizes sensitive tokens in RAM.
    pub fn wipe_all(&self) {
        let mut guard = self.active.lock().unwrap();
        if let Some(mut session) = guard.take() {
            session.locked = true;
            if let Some(tx) = session.cancel_tx.take() {
                let _ = tx.send(());
            }
            drop(session);
        }
    }

    /// Single-use lock: immediately closes the temporary discovery listener after peer handshake.
    pub fn lock_and_close(&self) {
        let mut guard = self.active.lock().unwrap();
        if let Some(mut session) = guard.take() {
            session.locked = true;
            if let Some(tx) = session.cancel_tx.take() {
                let _ = tx.send(());
            }
            drop(session);
        }
    }

    pub fn send_guest_answer(&self, answer_sdp: String) -> Result<(), String> {
        let guard = self.active.lock().unwrap();
        let session = guard
            .as_ref()
            .ok_or_else(|| "No active guest discovery session".to_string())?;
        if session.locked {
            return Err("Discovery session is already locked".into());
        }
        let tx = session
            .answer_tx
            .as_ref()
            .ok_or_else(|| "Current session is not expecting a guest answer".to_string())?;
        tx.send(Zeroizing::new(answer_sdp))
            .map_err(|e| format!("Failed to forward guest answer to P2P swarm: {}", e))
    }
}

#[derive(NetworkBehaviour)]
struct GhostMeetBehaviour {
    kademlia: kad::Behaviour<kad::store::MemoryStore>,
    identify: identify::Behaviour,
    mdns: mdns::tokio::Behaviour,
    relay_client: relay::client::Behaviour,
    dcutr: dcutr::Behaviour,
}

/// Generates a cryptographically random, single-use invite token formatted as `ghostmeet://GM-XXXX-XXXX`.
pub fn generate_code() -> String {
    let mut bytes = [0u8; 8];
    OsRng.fill_bytes(&mut bytes);

    let mut part1 = String::with_capacity(4);
    let mut part2 = String::with_capacity(4);
    for (idx, b) in bytes.iter().enumerate() {
        let ch = CODE_ALPHABET[(*b as usize) % CODE_ALPHABET.len()] as char;
        if idx < 4 {
            part1.push(ch);
        } else {
            part2.push(ch);
        }
    }
    format!("ghostmeet://GM-{}-{}", part1, part2)
}

pub fn normalize_code(code: &str) -> String {
    let trimmed = code.trim();
    let without_scheme = if trimmed.len() >= 12 && trimmed[..12].eq_ignore_ascii_case("ghostmeet://")
    {
        &trimmed[12..]
    } else {
        trimmed
    };
    without_scheme.trim().to_uppercase()
}

fn derive_record_key(kind: &str, code: &str) -> kad::RecordKey {
    let mut hasher = Sha256::new();
    hasher.update(format!("ghostmeet:v1:{}:{}", kind, normalize_code(code)).as_bytes());
    let digest = hasher.finalize();
    kad::RecordKey::new(&digest)
}

fn derive_aes_key(code: &str) -> Zeroizing<[u8; 32]> {
    let mut hasher = Sha256::new();
    hasher.update(format!("ghostmeet:v1:aes256:{}", normalize_code(code)).as_bytes());
    Zeroizing::new(hasher.finalize().into())
}

fn encrypt_sdp(code: &str, sdp: &str) -> Result<Vec<u8>, String> {
    let key = derive_aes_key(code);
    let cipher = Aes256Gcm::new_from_slice(&*key).map_err(|e| e.to_string())?;
    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ciphertext = cipher
        .encrypt(nonce, sdp.as_bytes())
        .map_err(|e| format!("Failed to encrypt SDP payload: {}", e))?;

    let mut payload = Vec::with_capacity(12 + ciphertext.len());
    payload.extend_from_slice(&nonce_bytes);
    payload.extend_from_slice(&ciphertext);
    Ok(payload)
}

fn decrypt_sdp(code: &str, payload: &[u8]) -> Result<Zeroizing<String>, String> {
    if payload.len() < 13 {
        return Err("Encrypted P2P payload is too short".into());
    }
    let key = derive_aes_key(code);
    let cipher = Aes256Gcm::new_from_slice(&*key).map_err(|e| e.to_string())?;
    let nonce = Nonce::from_slice(&payload[..12]);
    let plaintext = Zeroizing::new(
        cipher
            .decrypt(nonce, &payload[12..])
            .map_err(|e| format!("Decryption failed: {}", e))?,
    );
    let sdp = std::str::from_utf8(&plaintext)
        .map_err(|e| format!("Invalid UTF-8 in SDP payload: {}", e))?
        .to_owned();
    Ok(Zeroizing::new(sdp))
}

fn clear_if_matching(active: &Arc<Mutex<Option<ActiveDiscovery>>>, session_id: u64) {
    let mut guard = active.lock().unwrap();
    if let Some(ref current) = *guard {
        if current.session_id == session_id {
            guard.take();
        }
    }
}

fn build_ephemeral_swarm(
) -> Result<Swarm<GhostMeetBehaviour>, Box<dyn std::error::Error + Send + Sync>> {
    let mut swarm = SwarmBuilder::with_new_identity()
        .with_tokio()
        .with_tcp(
            tcp::Config::default(),
            noise::Config::new,
            yamux::Config::default,
        )?
        .with_dns()?
        .with_relay_client(noise::Config::new, yamux::Config::default)?
        .with_behaviour(|key, relay_client| {
            let local_peer_id = key.public().to_peer_id();
            let mut kad_config = kad::Config::new(StreamProtocol::new("/ipfs/kad/1.0.0"));
            kad_config.set_query_timeout(Duration::from_secs(60));
            let store = kad::store::MemoryStore::new(local_peer_id);
            let mut kademlia = kad::Behaviour::with_config(local_peer_id, store, kad_config);
            kademlia.set_mode(Some(kad::Mode::Server));

            let identify = identify::Behaviour::new(identify::Config::new(
                "/ghostmeet/1.0.0".to_string(),
                key.public(),
            ));

            let mdns = mdns::tokio::Behaviour::new(mdns::Config::default(), local_peer_id)?;
            let dcutr = dcutr::Behaviour::new(local_peer_id);

            Ok::<_, std::io::Error>(GhostMeetBehaviour {
                kademlia,
                identify,
                mdns,
                relay_client,
                dcutr,
            })
        })?
        .with_swarm_config(|cfg| cfg.with_idle_connection_timeout(Duration::from_secs(60)))
        .build();

    // Prioritize IPv6 listener first (best-effort on IPv4-only networks), then bind IPv4 fallback.
    let _ = swarm.listen_on("/ip6/::/tcp/0".parse()?);
    swarm.listen_on("/ip4/0.0.0.0/tcp/0".parse()?)?;

    for (peer_id_str, addr_str) in BOOTSTRAP_PEERS {
        if let (Ok(peer_id), Ok(addr)) =
            (PeerId::from_str(peer_id_str), Multiaddr::from_str(addr_str))
        {
            swarm
                .behaviour_mut()
                .kademlia
                .add_address(&peer_id, addr);
        }
    }

    let _ = swarm.behaviour_mut().kademlia.bootstrap();
    Ok(swarm)
}

fn handle_common_swarm_event(
    swarm: &mut Swarm<GhostMeetBehaviour>,
    event: &SwarmEvent<GhostMeetBehaviourEvent>,
) -> bool {
    match event {
        SwarmEvent::Behaviour(GhostMeetBehaviourEvent::Mdns(mdns::Event::Discovered(list))) => {
            for (peer_id, addr) in list {
                swarm
                    .behaviour_mut()
                    .kademlia
                    .add_address(peer_id, addr.clone());
            }
            true
        }
        SwarmEvent::Behaviour(GhostMeetBehaviourEvent::Identify(
            identify::Event::Received { peer_id, info, .. },
        )) => {
            for addr in &info.listen_addrs {
                swarm
                    .behaviour_mut()
                    .kademlia
                    .add_address(peer_id, addr.clone());
            }
            true
        }
        _ => false,
    }
}

pub fn start_host_session(
    app: AppHandle,
    app_state: Arc<AppState>,
    code: String,
    offer_sdp: String,
) -> Result<(), String> {
    let normalized = normalize_code(&code);
    if normalized.is_empty() {
        return Err("Invite code cannot be empty".into());
    }

    let encrypted_offer = encrypt_sdp(&normalized, &offer_sdp)?;
    let _offer_zeroize = Zeroizing::new(offer_sdp);

    app_state.p2p.wipe_all();

    let session_id = app_state.p2p.next_id.fetch_add(1, Ordering::Relaxed);
    let (cancel_tx, mut cancel_rx) = oneshot::channel();

    {
        let mut guard = app_state.p2p.active.lock().unwrap();
        *guard = Some(ActiveDiscovery {
            session_id,
            code: Zeroizing::new(normalized.clone()),
            cancel_tx: Some(cancel_tx),
            answer_tx: None,
            locked: false,
        });
    }

    let full_token = format!("ghostmeet://{}", normalized);
    app_state.set_invite_countdown(true, INVITE_TTL_SECS, Some(&full_token));

    let active_ref = app_state.p2p.active.clone();
    let code_secret = Zeroizing::new(normalized);

    tauri::async_runtime::spawn(async move {
        let mut swarm = match build_ephemeral_swarm() {
            Ok(s) => s,
            Err(err) => {
                clear_if_matching(&active_ref, session_id);
                app_state.set_invite_countdown(false, 0, None);
                let _ = app.emit("p2p-status", format!("Failed to start P2P listener: {}", err));
                return;
            }
        };

        let _ = app.emit("invite-tick", INVITE_TTL_SECS);
        let _ = app.emit(
            "p2p-status",
            "Ephemeral P2P listener active (IPv6 prioritized). Waiting for peer...",
        );

        let offer_record = kad::Record {
            key: derive_record_key("offer", &code_secret),
            value: encrypted_offer,
            publisher: Some(*swarm.local_peer_id()),
            expires: None,
        };
        let _ = swarm
            .behaviour_mut()
            .kademlia
            .put_record(offer_record.clone(), kad::Quorum::One);

        let answer_key = derive_record_key("answer", &code_secret);
        let mut pending_answer_queries: HashSet<kad::QueryId> = HashSet::new();

        let start_time = tokio::time::Instant::now();
        let mut tick_interval = tokio::time::interval_at(
            start_time + Duration::from_secs(1),
            Duration::from_secs(1),
        );
        tick_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        loop {
            tokio::select! {
                _ = &mut cancel_rx => {
                    app_state.set_invite_countdown(false, 0, None);
                    break;
                }

                _ = tick_interval.tick() => {
                    let elapsed = start_time.elapsed().as_secs();
                    if elapsed >= INVITE_TTL_SECS {
                        clear_if_matching(&active_ref, session_id);
                        app_state.set_invite_countdown(false, 0, None);
                        let _ = app.emit("invite-tick", 0u64);
                        let _ = app.emit("p2p-status", "Code expired. Ephemeral P2P listener destroyed.");
                        let _ = app.emit("invite-expired", format!("ghostmeet://{}", code_secret.as_str()));
                        break;
                    }

                    let remaining = INVITE_TTL_SECS - elapsed;
                    app_state.set_invite_countdown(true, remaining, None);
                    let _ = app.emit("invite-tick", remaining);

                    if elapsed % 2 == 0 {
                        let qid = swarm.behaviour_mut().kademlia.get_record(answer_key.clone());
                        pending_answer_queries.insert(qid);
                    }
                    if elapsed % 6 == 0 {
                        let _ = swarm
                            .behaviour_mut()
                            .kademlia
                            .put_record(offer_record.clone(), kad::Quorum::One);
                    }
                }

                event = swarm.select_next_some() => {
                    if handle_common_swarm_event(&mut swarm, &event) {
                        let _ = swarm
                            .behaviour_mut()
                            .kademlia
                            .put_record(offer_record.clone(), kad::Quorum::One);
                    }

                    if let SwarmEvent::Behaviour(GhostMeetBehaviourEvent::Kademlia(
                        kad::Event::OutboundQueryProgressed { id, result, .. },
                    )) = event
                    {
                        match result {
                            kad::QueryResult::Bootstrap(Ok(ok)) if ok.num_remaining == 0 => {
                                let _ = swarm
                                    .behaviour_mut()
                                    .kademlia
                                    .put_record(offer_record.clone(), kad::Quorum::One);
                                let _ = app.emit(
                                    "p2p-status",
                                    "Connected to decentralized DHT. Ephemeral code live.",
                                );
                            }
                            kad::QueryResult::GetRecord(Ok(kad::GetRecordOk::FoundRecord(
                                kad::PeerRecord { record, .. },
                            ))) => {
                                if pending_answer_queries.remove(&id) {
                                    if let Ok(answer_sdp) = decrypt_sdp(&code_secret, &record.value) {
                                        // Single-use lock: tear down listener immediately after first valid answer.
                                        clear_if_matching(&active_ref, session_id);
                                        app_state.set_invite_countdown(false, 0, None);
                                        let _ = app.emit(
                                            "p2p-status",
                                            "Peer answered! Locking invite code & establishing direct WebRTC...",
                                        );
                                        let _ = app.emit(
                                            "ghost-answer-received",
                                            SignalPayload {
                                                code: format!("ghostmeet://{}", code_secret.as_str()),
                                                sdp: answer_sdp.to_string(),
                                            },
                                        );
                                        break;
                                    }
                                }
                            }
                            kad::QueryResult::GetRecord(Err(_)) => {
                                pending_answer_queries.remove(&id);
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
    });

    Ok(())
}

pub fn start_guest_session(
    app: AppHandle,
    p2p: &GhostMeetP2p,
    code: String,
) -> Result<(), String> {
    let normalized = normalize_code(&code);
    if normalized.is_empty() {
        return Err("Invite code cannot be empty".into());
    }

    p2p.wipe_all();

    let session_id = p2p.next_id.fetch_add(1, Ordering::Relaxed);
    let (cancel_tx, mut cancel_rx) = oneshot::channel();
    let (answer_tx, mut answer_rx) = mpsc::unbounded_channel::<Zeroizing<String>>();

    {
        let mut guard = p2p.active.lock().unwrap();
        *guard = Some(ActiveDiscovery {
            session_id,
            code: Zeroizing::new(normalized.clone()),
            cancel_tx: Some(cancel_tx),
            answer_tx: Some(answer_tx),
            locked: false,
        });
    }

    let active_ref = p2p.active.clone();
    let code_secret = Zeroizing::new(normalized);

    tauri::async_runtime::spawn(async move {
        let mut swarm = match build_ephemeral_swarm() {
            Ok(s) => s,
            Err(err) => {
                clear_if_matching(&active_ref, session_id);
                let _ = app.emit("p2p-status", format!("Failed to start P2P node: {}", err));
                return;
            }
        };

        let _ = app.emit(
            "p2p-status",
            "Searching decentralized P2P network for host (IPv6 prioritized)...",
        );

        let offer_key = derive_record_key("offer", &code_secret);
        let answer_key = derive_record_key("answer", &code_secret);
        let mut pending_offer_queries: HashSet<kad::QueryId> = HashSet::new();

        let qid = swarm.behaviour_mut().kademlia.get_record(offer_key.clone());
        pending_offer_queries.insert(qid);

        let start_time = tokio::time::Instant::now();
        let mut poll_interval = tokio::time::interval_at(
            start_time + Duration::from_secs(2),
            Duration::from_secs(2),
        );
        poll_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        let mut offer_found = false;

        loop {
            tokio::select! {
                _ = &mut cancel_rx => {
                    clear_if_matching(&active_ref, session_id);
                    return;
                }

                _ = poll_interval.tick(), if !offer_found => {
                    if start_time.elapsed().as_secs() >= INVITE_TTL_SECS {
                        clear_if_matching(&active_ref, session_id);
                        let _ = app.emit(
                            "p2p-status",
                            "Invite code timed out or not found. Try manual SDP fallback.",
                        );
                        let _ = app.emit("invite-expired", format!("ghostmeet://{}", code_secret.as_str()));
                        return;
                    }
                    let qid = swarm.behaviour_mut().kademlia.get_record(offer_key.clone());
                    pending_offer_queries.insert(qid);
                }

                event = swarm.select_next_some() => {
                    if handle_common_swarm_event(&mut swarm, &event) && !offer_found {
                        let qid = swarm.behaviour_mut().kademlia.get_record(offer_key.clone());
                        pending_offer_queries.insert(qid);
                    }

                    if let SwarmEvent::Behaviour(GhostMeetBehaviourEvent::Kademlia(
                        kad::Event::OutboundQueryProgressed { id, result, .. },
                    )) = event
                    {
                        match result {
                            kad::QueryResult::Bootstrap(Ok(ok)) if ok.num_remaining == 0 && !offer_found => {
                                let qid = swarm.behaviour_mut().kademlia.get_record(offer_key.clone());
                                pending_offer_queries.insert(qid);
                            }
                            kad::QueryResult::GetRecord(Ok(kad::GetRecordOk::FoundRecord(
                                kad::PeerRecord { record, .. },
                            ))) if !offer_found => {
                                if pending_offer_queries.remove(&id) {
                                    if let Ok(offer_sdp) = decrypt_sdp(&code_secret, &record.value) {
                                        offer_found = true;
                                        let _ = app.emit(
                                            "p2p-status",
                                            "Host located! Generating DTLS-SRTP WebRTC answer...",
                                        );
                                        let _ = app.emit(
                                            "ghost-offer-received",
                                            SignalPayload {
                                                code: format!("ghostmeet://{}", code_secret.as_str()),
                                                sdp: offer_sdp.to_string(),
                                            },
                                        );
                                        break;
                                    }
                                }
                            }
                            kad::QueryResult::GetRecord(Err(_)) => {
                                pending_offer_queries.remove(&id);
                            }
                            _ => {}
                        }
                    }
                }
            }
        }

        let answer_sdp = tokio::select! {
            _ = &mut cancel_rx => {
                clear_if_matching(&active_ref, session_id);
                return;
            }
            maybe_ans = answer_rx.recv() => {
                match maybe_ans {
                    Some(sdp) => sdp,
                    None => {
                        clear_if_matching(&active_ref, session_id);
                        return;
                    }
                }
            }
            _ = tokio::time::sleep(Duration::from_secs(15)) => {
                clear_if_matching(&active_ref, session_id);
                let _ = app.emit("p2p-status", "Timed out generating WebRTC answer.");
                return;
            }
        };

        let encrypted_answer = match encrypt_sdp(&code_secret, &answer_sdp) {
            Ok(enc) => enc,
            Err(err) => {
                clear_if_matching(&active_ref, session_id);
                let _ = app.emit("p2p-status", format!("Answer encryption error: {}", err));
                return;
            }
        };

        let answer_record = kad::Record {
            key: answer_key,
            value: encrypted_answer,
            publisher: Some(*swarm.local_peer_id()),
            expires: None,
        };
        let _ = swarm
            .behaviour_mut()
            .kademlia
            .put_record(answer_record.clone(), kad::Quorum::One);
        let _ = app.emit(
            "p2p-status",
            "Encrypted answer sent via P2P. Completing direct WebRTC handshake...",
        );

        let publish_end = tokio::time::Instant::now() + Duration::from_secs(5);
        let mut republish = tokio::time::interval_at(
            tokio::time::Instant::now() + Duration::from_secs(2),
            Duration::from_secs(2),
        );
        republish.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        loop {
            tokio::select! {
                _ = &mut cancel_rx => break,
                _ = tokio::time::sleep_until(publish_end) => break,
                _ = republish.tick() => {
                    let _ = swarm
                        .behaviour_mut()
                        .kademlia
                        .put_record(answer_record.clone(), kad::Quorum::One);
                }
                event = swarm.select_next_some() => {
                    if handle_common_swarm_event(&mut swarm, &event) {
                        let _ = swarm
                            .behaviour_mut()
                            .kademlia
                            .put_record(answer_record.clone(), kad::Quorum::One);
                    }
                }
            }
        }

        clear_if_matching(&active_ref, session_id);
    });

    Ok(())
}
