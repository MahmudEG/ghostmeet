use crate::state::AppState;
use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use flate2::{
    read::DeflateDecoder,
    write::DeflateEncoder,
    Compression,
};
use futures_util::{SinkExt, StreamExt};
use k256::schnorr::SigningKey as NostrSigningKey;
use mainline::{async_dht::AsyncDht, Dht, MutableItem, SigningKey as DhtSigningKey};
use rand::{rngs::OsRng, RngCore};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::{connect_async, tungstenite::Message};
use zeroize::Zeroizing;

pub const INVITE_TTL_SECS: u64 = 60;
const BEP44_MAX_BYTES: usize = 990;

// 32 unambiguous uppercase alphanumeric characters (no I, O, 0, 1) -> zero modulo bias over u8.
const CODE_ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const NOSTR_RELAYS: &[&str] = &[
    "wss://relay.damus.io",
    "wss://nos.lol",
    "wss://relay.primal.net",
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
    code_hash: String,
    cancel_tx: Option<oneshot::Sender<()>>,
    answer_tx: Option<mpsc::UnboundedSender<Zeroizing<String>>>,
    locked: bool,
}

pub struct GhostMeetP2p {
    dht: Arc<OnceLock<AsyncDht>>,
    active: Arc<Mutex<Option<ActiveDiscovery>>>,
    next_id: AtomicU64,
}

impl GhostMeetP2p {
    pub fn new() -> Self {
        Self {
            dht: Arc::new(OnceLock::new()),
            active: Arc::new(Mutex::new(None)),
            next_id: AtomicU64::new(1),
        }
    }

    /// Pre-warms the BitTorrent Mainline DHT client in the background at app startup
    /// so online invites and joins avoid cold-start bootstrap delays.
    pub fn warm_up(&self) {
        let cell = self.dht.clone();
        std::thread::spawn(move || {
            if cell.get().is_some() {
                return;
            }
            if let Ok(client) = Dht::client() {
                let _ = cell.set(client.as_async());
            }
        });
    }

    /// Immediately shuts down active discovery tasks and zeroizes sensitive tokens in RAM.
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
        self.wipe_all();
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
            .map_err(|e| format!("Failed to forward guest answer to P2P task: {}", e))
    }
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

fn sha256_bytes(input: &str) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    hasher.finalize().into()
}

fn derive_code_hash(code: &str) -> String {
    hex::encode(sha256_bytes(&format!("ghostmeet:v2:lan:{}", normalize_code(code))))
}

fn derive_dht_signer(kind: &str, code: &str) -> DhtSigningKey {
    let seed = sha256_bytes(&format!("ghostmeet:v2:dht:{}:{}", kind, normalize_code(code)));
    DhtSigningKey::from_bytes(&seed)
}

fn derive_nostr_tag(kind: &str, code: &str) -> String {
    hex::encode(sha256_bytes(&format!(
        "ghostmeet:v2:nostr-tag:{}:{}",
        kind,
        normalize_code(code)
    )))
}

fn derive_nostr_signer(kind: &str, code: &str) -> NostrSigningKey {
    let mut seed = sha256_bytes(&format!(
        "ghostmeet:v2:nostr-key:{}:{}",
        kind,
        normalize_code(code)
    ));
    loop {
        if let Ok(sk) = NostrSigningKey::from_bytes(&seed) {
            return sk;
        }
        seed = Sha256::digest(seed).into();
    }
}

fn derive_aes_key(code: &str) -> Zeroizing<[u8; 32]> {
    Zeroizing::new(sha256_bytes(&format!(
        "ghostmeet:v2:aes256:{}",
        normalize_code(code)
    )))
}

/// Compresses SDP with Deflate and encrypts with AES-256-GCM so payloads fit BEP 44 (<= 1000B).
fn pack_sdp(code: &str, sdp: &str) -> Result<Vec<u8>, String> {
    let mut encoder = DeflateEncoder::new(Vec::new(), Compression::best());
    encoder
        .write_all(sdp.as_bytes())
        .map_err(|e| format!("Failed to compress SDP: {}", e))?;
    let compressed = encoder
        .finish()
        .map_err(|e| format!("Failed to finish SDP compression: {}", e))?;

    let key = derive_aes_key(code);
    let cipher = Aes256Gcm::new_from_slice(&*key).map_err(|e| e.to_string())?;
    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ciphertext = cipher
        .encrypt(nonce, compressed.as_ref())
        .map_err(|e| format!("Failed to encrypt SDP payload: {}", e))?;

    let mut payload = Vec::with_capacity(12 + ciphertext.len());
    payload.extend_from_slice(&nonce_bytes);
    payload.extend_from_slice(&ciphertext);
    Ok(payload)
}

fn unpack_sdp(code: &str, payload: &[u8]) -> Result<Zeroizing<String>, String> {
    if payload.len() < 13 {
        return Err("Encrypted P2P payload is too short".into());
    }
    let key = derive_aes_key(code);
    let cipher = Aes256Gcm::new_from_slice(&*key).map_err(|e| e.to_string())?;
    let nonce = Nonce::from_slice(&payload[..12]);
    let compressed = Zeroizing::new(
        cipher
            .decrypt(nonce, &payload[12..])
            .map_err(|e| format!("Decryption failed: {}", e))?,
    );

    let mut decoder = DeflateDecoder::new(compressed.as_slice());
    let mut sdp = String::new();
    decoder
        .read_to_string(&mut sdp)
        .map_err(|e| format!("Failed to decompress SDP payload: {}", e))?;
    Ok(Zeroizing::new(sdp))
}

fn unix_now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn build_nostr_event_json(kind: &str, code: &str, packed: &[u8], ttl_secs: u64) -> Option<String> {
    let signer = derive_nostr_signer(kind, code);
    let pubkey_hex = hex::encode(signer.verifying_key().to_bytes());
    let created_at = unix_now_secs();
    let expiration = (created_at + ttl_secs + 60).to_string();
    let tag_hash = derive_nostr_tag(kind, code);
    let content = B64.encode(packed);
    let tags = json!([
        ["d", tag_hash],
        ["t", tag_hash],
        ["expiration", expiration]
    ]);

    let preimage = serde_json::to_string(&json!([
        0,
        &pubkey_hex,
        created_at,
        30078,
        &tags,
        &content
    ]))
    .ok()?;

    let id_bytes: [u8; 32] = Sha256::digest(preimage.as_bytes()).into();
    let id_hex = hex::encode(id_bytes);

    let mut aux_rand = [0u8; 32];
    OsRng.fill_bytes(&mut aux_rand);
    let sig = signer.sign_raw(&id_bytes, &aux_rand).ok()?;
    let sig_hex = hex::encode(sig.to_bytes());

    let event = json!({
        "id": id_hex,
        "pubkey": pubkey_hex,
        "created_at": created_at,
        "kind": 30078,
        "tags": tags,
        "content": content,
        "sig": sig_hex
    });

    serde_json::to_string(&json!(["EVENT", event])).ok()
}

async fn publish_to_nostr_relay(relay_url: &'static str, event_msg: String) {
    let Ok(Ok((mut ws, _))) =
        tokio::time::timeout(Duration::from_secs(4), connect_async(relay_url)).await
    else {
        return;
    };
    let _ = ws.send(Message::Text(event_msg)).await;
    tokio::time::sleep(Duration::from_millis(350)).await;
    let _ = ws.close(None).await;
}

async fn publish_to_all_relays(event_msg: String) {
    let mut handles = Vec::with_capacity(NOSTR_RELAYS.len());
    for &url in NOSTR_RELAYS {
        let msg = event_msg.clone();
        handles.push(tauri::async_runtime::spawn(async move {
            publish_to_nostr_relay(url, msg).await;
        }));
    }
    for h in handles {
        let _ = h.await;
    }
}

async fn watch_nostr_relay(
    relay_url: &'static str,
    watch_tag: String,
    publish_event_opt: Option<String>,
    code: String,
    win_tx: mpsc::UnboundedSender<Zeroizing<String>>,
) {
    let Ok(Ok((mut ws, _))) =
        tokio::time::timeout(Duration::from_secs(5), connect_async(relay_url)).await
    else {
        return;
    };

    if let Some(event_msg) = publish_event_opt {
        let _ = ws.send(Message::Text(event_msg)).await;
    }

    let since = unix_now_secs().saturating_sub(180);
    let sub_id = format!("gm-{}", &watch_tag[..10]);
    let req = json!([
        "REQ",
        sub_id,
        {
            "kinds": [30078],
            "#t": [watch_tag],
            "since": since
        }
    ]);
    if ws.send(Message::Text(req.to_string())).await.is_err() {
        return;
    }

    while let Some(Ok(msg)) = ws.next().await {
        let Message::Text(text) = msg else {
            continue;
        };
        let Ok(arr) = serde_json::from_str::<Vec<Value>>(&text) else {
            continue;
        };
        if arr.first().and_then(|v| v.as_str()) != Some("EVENT") || arr.len() < 3 {
            continue;
        }
        let Some(content_b64) = arr[2].get("content").and_then(|v| v.as_str()) else {
            continue;
        };
        let Ok(encrypted) = B64.decode(content_b64) else {
            continue;
        };
        if let Ok(sdp) = unpack_sdp(&code, &encrypted) {
            let _ = win_tx.send(sdp);
            break;
        }
    }
}

async fn ensure_async_dht(dht_cell: &Arc<OnceLock<AsyncDht>>) -> Option<AsyncDht> {
    if let Some(existing) = dht_cell.get() {
        return Some(existing.clone());
    }
    let cell = dht_cell.clone();
    tokio::task::spawn_blocking(move || {
        if let Some(existing) = cell.get() {
            return Some(existing.clone());
        }
        if let Ok(client) = Dht::client() {
            let async_dht = client.as_async();
            let _ = cell.set(async_dht.clone());
            return Some(async_dht);
        }
        None
    })
    .await
    .ok()
    .flatten()
}

async fn query_dht_first_valid(
    dht: &AsyncDht,
    pubkey_bytes: &[u8; 32],
    code: &str,
) -> Option<Zeroizing<String>> {
    let mut stream = dht.get_mutable(pubkey_bytes, None, None);
    let lookup = tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(item) = stream.next().await {
            if let Ok(sdp) = unpack_sdp(code, item.value()) {
                return Some(sdp);
            }
        }
        None
    })
    .await;

    lookup.ok().flatten()
}

fn clear_if_matching(active: &Arc<Mutex<Option<ActiveDiscovery>>>, session_id: u64) -> Option<String> {
    let mut guard = active.lock().unwrap();
    if let Some(ref current) = *guard {
        if current.session_id == session_id {
            let hash = current.code_hash.clone();
            guard.take();
            return Some(hash);
        }
    }
    None
}

pub fn start_host_session(
    app: AppHandle,
    app_state: Arc<AppState>,
    code: String,
    offer_sdp: String,
    ttl_secs: Option<u64>,
) -> Result<(), String> {
    let normalized = normalize_code(&code);
    if normalized.is_empty() {
        return Err("Invite code cannot be empty".into());
    }

    let ttl = ttl_secs.unwrap_or(INVITE_TTL_SECS).clamp(30, 300);
    let packed_offer = pack_sdp(&normalized, &offer_sdp)?;
    let _offer_zeroize = Zeroizing::new(offer_sdp);

    app_state.p2p.wipe_all();

    let session_id = app_state.p2p.next_id.fetch_add(1, Ordering::Relaxed);
    let code_hash = derive_code_hash(&normalized);
    let (cancel_tx, mut cancel_rx) = oneshot::channel();
    let (lan_answer_tx, mut lan_answer_rx) = oneshot::channel::<Vec<u8>>();

    {
        let mut guard = app_state.p2p.active.lock().unwrap();
        *guard = Some(ActiveDiscovery {
            session_id,
            code: Zeroizing::new(normalized.clone()),
            code_hash: code_hash.clone(),
            cancel_tx: Some(cancel_tx),
            answer_tx: None,
            locked: false,
        });
    }

    app_state
        .lan
        .register_code_offer(&code_hash, packed_offer.clone(), lan_answer_tx);

    let full_token = format!("ghostmeet://{}", normalized);
    app_state.set_invite_countdown(true, ttl, Some(&full_token));

    let active_ref = app_state.p2p.active.clone();
    let dht_cell = app_state.p2p.dht.clone();
    let code_secret = Zeroizing::new(normalized);

    tauri::async_runtime::spawn(async move {
        let _ = app.emit("invite-tick", ttl);
        let _ = app.emit(
            "p2p-status",
            "Invite active across LAN + DHT + Decentralized Relays. Waiting for peer...",
        );

        let (win_tx, mut win_rx) = mpsc::unbounded_channel::<Zeroizing<String>>();

        // Path C: Publish encrypted offer & subscribe for instant answer across decentralized Nostr relays
        let offer_event = build_nostr_event_json("offer", &code_secret, &packed_offer, ttl);
        let answer_tag = derive_nostr_tag("answer", &code_secret);
        let mut relay_tasks = Vec::new();
        for &relay_url in NOSTR_RELAYS {
            let tx = win_tx.clone();
            let tag = answer_tag.clone();
            let code_clone = code_secret.to_string();
            let pub_ev = offer_event.clone();
            relay_tasks.push(tauri::async_runtime::spawn(async move {
                watch_nostr_relay(relay_url, tag, pub_ev, code_clone, tx).await;
            }));
        }

        // Path B: Publish compressed+encrypted offer to pre-warmed BitTorrent Mainline DHT (BEP 44)
        let dht_task = if packed_offer.len() <= BEP44_MAX_BYTES {
            let dht_cell_clone = dht_cell.clone();
            let offer_bytes = packed_offer.clone();
            let code_clone = code_secret.to_string();
            let tx = win_tx.clone();
            Some(tauri::async_runtime::spawn(async move {
                let Some(dht) = ensure_async_dht(&dht_cell_clone).await else {
                    return;
                };
                let offer_signer = derive_dht_signer("offer", &code_clone);
                let answer_pubkey = derive_dht_signer("answer", &code_clone)
                    .verifying_key()
                    .to_bytes();
                let seq = unix_now_secs() as i64;
                let item = MutableItem::new(offer_signer, &offer_bytes, seq, None);
                let _ = dht.put_mutable(item, None).await;

                let mut poll = tokio::time::interval(Duration::from_secs(2));
                loop {
                    poll.tick().await;
                    if let Some(sdp) = query_dht_first_valid(&dht, &answer_pubkey, &code_clone).await {
                        let _ = tx.send(sdp);
                        break;
                    }
                }
            }))
        } else {
            None
        };

        let start_time = tokio::time::Instant::now();
        let mut tick_interval = tokio::time::interval_at(
            start_time + Duration::from_secs(1),
            Duration::from_secs(1),
        );
        tick_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut lan_rx_active = true;

        loop {
            tokio::select! {
                _ = &mut cancel_rx => {
                    app_state.lan.clear_code_offer(&code_hash);
                    app_state.set_invite_countdown(false, 0, None);
                    break;
                }

                res = &mut lan_answer_rx, if lan_rx_active => {
                    lan_rx_active = false;
                    if let Ok(lan_enc) = res {
                        if let Ok(answer_sdp) = unpack_sdp(&code_secret, &lan_enc) {
                            clear_if_matching(&active_ref, session_id);
                            app_state.lan.clear_code_offer(&code_hash);
                            app_state.set_invite_countdown(false, 0, None);
                            let _ = app.emit(
                                "p2p-status",
                                "LAN peer answered (<50ms)! Completing direct WebRTC...",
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

                Some(answer_sdp) = win_rx.recv() => {
                    clear_if_matching(&active_ref, session_id);
                    app_state.lan.clear_code_offer(&code_hash);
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

                _ = tick_interval.tick() => {
                    let elapsed = start_time.elapsed().as_secs();
                    if elapsed >= ttl {
                        clear_if_matching(&active_ref, session_id);
                        app_state.lan.clear_code_offer(&code_hash);
                        app_state.set_invite_countdown(false, 0, None);
                        let _ = app.emit("invite-tick", 0u64);
                        let _ = app.emit("p2p-status", "Code expired. Ephemeral listener destroyed.");
                        let _ = app.emit("invite-expired", format!("ghostmeet://{}", code_secret.as_str()));
                        break;
                    }

                    let remaining = ttl - elapsed;
                    app_state.set_invite_countdown(true, remaining, None);
                    let _ = app.emit("invite-tick", remaining);
                }
            }
        }

        for h in relay_tasks {
            h.abort();
        }
        if let Some(h) = dht_task {
            h.abort();
        }
    });

    Ok(())
}

pub fn start_guest_session(
    app: AppHandle,
    app_state: Arc<AppState>,
    code: String,
) -> Result<(), String> {
    let normalized = normalize_code(&code);
    if normalized.is_empty() {
        return Err("Invite code cannot be empty".into());
    }

    app_state.p2p.wipe_all();

    let session_id = app_state.p2p.next_id.fetch_add(1, Ordering::Relaxed);
    let code_hash = derive_code_hash(&normalized);
    let (cancel_tx, mut cancel_rx) = oneshot::channel();
    let (answer_tx, mut answer_rx) = mpsc::unbounded_channel::<Zeroizing<String>>();

    {
        let mut guard = app_state.p2p.active.lock().unwrap();
        *guard = Some(ActiveDiscovery {
            session_id,
            code: Zeroizing::new(normalized.clone()),
            code_hash: code_hash.clone(),
            cancel_tx: Some(cancel_tx),
            answer_tx: Some(answer_tx),
            locked: false,
        });
    }

    let active_ref = app_state.p2p.active.clone();
    let dht_cell = app_state.p2p.dht.clone();
    let code_secret = Zeroizing::new(normalized);

    tauri::async_runtime::spawn(async move {
        let _ = app.emit(
            "p2p-status",
            "Locating host via LAN + Mainline DHT + Decentralized Relays...",
        );

        let (win_tx, mut win_rx) = mpsc::unbounded_channel::<(Option<std::net::SocketAddr>, Zeroizing<String>)>();

        // Path A: Instant LAN UDP query (< 50ms on same Wi-Fi)
        let lan_state = app_state.lan.clone();
        let lan_hash = code_hash.clone();
        let lan_code = code_secret.to_string();
        let lan_tx = win_tx.clone();
        let lan_task = tauri::async_runtime::spawn(async move {
            for _ in 0..3 {
                if let Some((host_addr, enc)) =
                    lan_state.query_lan_code(&lan_hash, Duration::from_millis(600)).await
                {
                    if let Ok(sdp) = unpack_sdp(&lan_code, &enc) {
                        let _ = lan_tx.send((Some(host_addr), sdp));
                        return;
                    }
                }
            }
        });

        // Path C: Public decentralized Nostr relays (< 500ms worldwide)
        let offer_tag = derive_nostr_tag("offer", &code_secret);
        let (nostr_tx, mut nostr_rx) = mpsc::unbounded_channel::<Zeroizing<String>>();
        let mut relay_tasks = Vec::new();
        for &relay_url in NOSTR_RELAYS {
            let tx = nostr_tx.clone();
            let tag = offer_tag.clone();
            let code_clone = code_secret.to_string();
            relay_tasks.push(tauri::async_runtime::spawn(async move {
                watch_nostr_relay(relay_url, tag, None, code_clone, tx).await;
            }));
        }
        let bridge_tx = win_tx.clone();
        let nostr_bridge = tauri::async_runtime::spawn(async move {
            if let Some(sdp) = nostr_rx.recv().await {
                let _ = bridge_tx.send((None, sdp));
            }
        });

        // Path B: Pre-warmed BitTorrent Mainline DHT BEP 44
        let dht_cell_clone = dht_cell.clone();
        let dht_code = code_secret.to_string();
        let dht_tx = win_tx.clone();
        let dht_task = tauri::async_runtime::spawn(async move {
            let Some(dht) = ensure_async_dht(&dht_cell_clone).await else {
                return;
            };
            let offer_pubkey = derive_dht_signer("offer", &dht_code)
                .verifying_key()
                .to_bytes();

            let mut poll = tokio::time::interval(Duration::from_millis(1500));
            loop {
                poll.tick().await;
                if let Some(sdp) = query_dht_first_valid(&dht, &offer_pubkey, &dht_code).await {
                    let _ = dht_tx.send((None, sdp));
                    break;
                }
            }
        });

        let found_host_addr: Option<std::net::SocketAddr>;

        tokio::select! {
            _ = &mut cancel_rx => {
                clear_if_matching(&active_ref, session_id);
                lan_task.abort();
                nostr_bridge.abort();
                dht_task.abort();
                for h in relay_tasks { h.abort(); }
                return;
            }
            Some((lan_addr, offer_sdp)) = win_rx.recv() => {
                found_host_addr = lan_addr;
                let _ = app.emit(
                    "p2p-status",
                    if lan_addr.is_some() {
                        "Host located on local Wi-Fi! Completing DTLS-SRTP handshake..."
                    } else {
                        "Host located! Generating DTLS-SRTP WebRTC answer..."
                    },
                );
                let _ = app.emit(
                    "ghost-offer-received",
                    SignalPayload {
                        code: format!("ghostmeet://{}", code_secret.as_str()),
                        sdp: offer_sdp.to_string(),
                    },
                );
            }
            _ = tokio::time::sleep(Duration::from_secs(30)) => {
                clear_if_matching(&active_ref, session_id);
                lan_task.abort();
                nostr_bridge.abort();
                dht_task.abort();
                for h in relay_tasks { h.abort(); }
                let _ = app.emit(
                    "p2p-status",
                    "Invite code timed out or not found. Try Manual SDP Fallback.",
                );
                let _ = app.emit("invite-expired", format!("ghostmeet://{}", code_secret.as_str()));
                return;
            }
        }

        lan_task.abort();
        nostr_bridge.abort();
        dht_task.abort();
        for h in relay_tasks {
            h.abort();
        }

        // Wait for frontend's generated WebRTC answer SDP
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
            _ = tokio::time::sleep(Duration::from_secs(12)) => {
                clear_if_matching(&active_ref, session_id);
                let _ = app.emit("p2p-status", "Timed out generating WebRTC answer.");
                return;
            }
        };

        let packed_answer = match pack_sdp(&code_secret, &answer_sdp) {
            Ok(enc) => enc,
            Err(err) => {
                clear_if_matching(&active_ref, session_id);
                let _ = app.emit("p2p-status", format!("Answer encryption error: {}", err));
                return;
            }
        };

        let _ = app.emit(
            "p2p-status",
            "Encrypted answer sent. Completing direct WebRTC handshake...",
        );

        // Publish answer concurrently over LAN (if discovered on LAN), Nostr relays, and Mainline DHT
        let mut pub_tasks = Vec::new();

        if let Some(host_addr) = found_host_addr {
            let lan = app_state.lan.clone();
            let hash = code_hash.clone();
            let bytes = packed_answer.clone();
            pub_tasks.push(tauri::async_runtime::spawn(async move {
                lan.send_lan_code_answer(host_addr, &hash, &bytes).await;
            }));
        }

        if let Some(answer_event) = build_nostr_event_json("answer", &code_secret, &packed_answer, 120) {
            pub_tasks.push(tauri::async_runtime::spawn(async move {
                publish_to_all_relays(answer_event).await;
            }));
        }

        if packed_answer.len() <= BEP44_MAX_BYTES {
            let dht_cell_clone = dht_cell.clone();
            let dht_code = code_secret.to_string();
            let bytes = packed_answer;
            pub_tasks.push(tauri::async_runtime::spawn(async move {
                if let Some(dht) = ensure_async_dht(&dht_cell_clone).await {
                    let signer = derive_dht_signer("answer", &dht_code);
                    let seq = unix_now_secs() as i64;
                    let item = MutableItem::new(signer, &bytes, seq, None);
                    let _ = dht.put_mutable(item, None).await;
                }
            }));
        }

        for h in pub_tasks {
            let _ = h.await;
        }

        clear_if_matching(&active_ref, session_id);
    });

    Ok(())
}
