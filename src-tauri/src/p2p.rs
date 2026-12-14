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
    collections::HashSet,
    io::{Read, Write},
    net::SocketAddr,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter};
use tokio::sync::{mpsc, oneshot, watch, Notify};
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
    "wss://relay.nostr.net",
    "wss://nostr.v0l.io",
];

#[derive(Debug, Clone, Serialize)]
pub struct SignalPayload {
    pub code: String,
    pub sdp: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct IceSignalPayload {
    pub code: String,
    pub candidates: String,
}

struct ActiveDiscovery {
    session_id: u64,
    #[allow(dead_code)]
    code: Zeroizing<String>,
    #[allow(dead_code)]
    code_hash: String,
    cancel_tx: Option<oneshot::Sender<()>>,
    answer_tx: Option<mpsc::UnboundedSender<Zeroizing<String>>>,
    ice_tx: Option<mpsc::UnboundedSender<Zeroizing<String>>>,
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

    pub fn send_ice_candidates(&self, candidates_json: String) -> Result<(), String> {
        let guard = self.active.lock().unwrap();
        let Some(session) = guard.as_ref() else {
            return Ok(());
        };
        if session.locked {
            return Ok(());
        }
        if let Some(ref tx) = session.ice_tx {
            let _ = tx.send(Zeroizing::new(candidates_json));
        }
        Ok(())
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

fn derive_nostr_pubkey_hex(kind: &str, code: &str) -> String {
    hex::encode(derive_nostr_signer(kind, code).verifying_key().to_bytes())
}

fn derive_aes_key(code: &str) -> Zeroizing<[u8; 32]> {
    Zeroizing::new(sha256_bytes(&format!(
        "ghostmeet:v2:aes256:{}",
        normalize_code(code)
    )))
}

/// Compresses SDP/ICE payload with Deflate and encrypts with AES-256-GCM.
fn pack_sdp(code: &str, sdp: &str) -> Result<Vec<u8>, String> {
    let mut encoder = DeflateEncoder::new(Vec::new(), Compression::best());
    encoder
        .write_all(sdp.as_bytes())
        .map_err(|e| format!("Failed to compress payload: {}", e))?;
    let compressed = encoder
        .finish()
        .map_err(|e| format!("Failed to finish payload compression: {}", e))?;

    let key = derive_aes_key(code);
    let cipher = Aes256Gcm::new_from_slice(&*key).map_err(|e| e.to_string())?;
    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ciphertext = cipher
        .encrypt(nonce, compressed.as_ref())
        .map_err(|e| format!("Failed to encrypt payload: {}", e))?;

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
        .map_err(|e| format!("Failed to decompress payload: {}", e))?;
    Ok(Zeroizing::new(sdp))
}

fn unix_now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn build_nostr_event(
    channel: &str,
    code: &str,
    seq: u64,
    packed: &[u8],
) -> Option<(String, String)> {
    let signer = derive_nostr_signer(channel, code);
    let pubkey_hex = hex::encode(signer.verifying_key().to_bytes());
    let created_at = unix_now_secs();
    let expiration = (created_at + 900).to_string();
    let tag_hash = derive_nostr_tag(channel, code);
    let d_tag = format!("{}-{}", tag_hash, seq);
    let content = B64.encode(packed);
    let tags = json!([
        ["d", d_tag],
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

    let event_json = serde_json::to_string(&json!(["EVENT", event])).ok()?;
    Some((id_hex, event_json))
}

struct OutboundQueue {
    events: Mutex<Vec<(String, String)>>,
    version_tx: watch::Sender<u64>,
    acked_ids: Mutex<HashSet<String>>,
    ok_notify: Notify,
}

impl OutboundQueue {
    fn new() -> Self {
        let (version_tx, _) = watch::channel(0u64);
        Self {
            events: Mutex::new(Vec::new()),
            version_tx,
            acked_ids: Mutex::new(HashSet::new()),
            ok_notify: Notify::new(),
        }
    }

    fn push(&self, event_id: String, event_json: String) {
        {
            let mut guard = self.events.lock().unwrap();
            if !guard.iter().any(|(id, _)| id == &event_id) {
                guard.push((event_id, event_json));
            }
        }
        self.version_tx.send_modify(|v| *v = v.wrapping_add(1));
    }

    fn snapshot_pending(&self, relay_acked: &HashSet<String>) -> Vec<(String, String)> {
        let guard = self.events.lock().unwrap();
        guard
            .iter()
            .filter(|(id, _)| !relay_acked.contains(id))
            .cloned()
            .collect()
    }

    fn mark_acked(&self, event_id: &str) {
        self.acked_ids.lock().unwrap().insert(event_id.to_string());
        self.ok_notify.notify_waiters();
    }

    async fn wait_for_ack(&self, event_id: &str, timeout: Duration) -> bool {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let notified = self.ok_notify.notified();
            if self.acked_ids.lock().unwrap().contains(event_id) {
                return true;
            }
            let now = tokio::time::Instant::now();
            if now >= deadline {
                return false;
            }
            if tokio::time::timeout(deadline - now, notified).await.is_err() {
                return self.acked_ids.lock().unwrap().contains(event_id);
            }
        }
    }
}

async fn run_nostr_relay_worker(
    relay_url: &'static str,
    watch_pubkeys: Vec<String>,
    queue: Arc<OutboundQueue>,
    code: String,
    seen_events: Arc<Mutex<HashSet<String>>>,
    in_tx: mpsc::UnboundedSender<(String, Zeroizing<String>)>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let mut relay_acked: HashSet<String> = HashSet::new();
    let mut version_rx = queue.version_tx.subscribe();

    loop {
        if *shutdown_rx.borrow() {
            return;
        }

        let conn_res = tokio::select! {
            _ = shutdown_rx.changed() => return,
            res = tokio::time::timeout(Duration::from_secs(4), connect_async(relay_url)) => res,
        };

        let Ok(Ok((mut ws, _))) = conn_res else {
            tokio::select! {
                _ = shutdown_rx.changed() => return,
                _ = tokio::time::sleep(Duration::from_millis(1200)) => {}
            }
            continue;
        };

        let since = unix_now_secs().saturating_sub(3600);
        let sub_id = format!("gm-{}", &watch_pubkeys[0][..8]);
        let req = json!([
            "REQ",
            sub_id,
            {
                "authors": watch_pubkeys,
                "kinds": [30078],
                "since": since
            }
        ]);

        if ws.send(Message::Text(req.to_string())).await.is_err() {
            tokio::select! {
                _ = shutdown_rx.changed() => return,
                _ = tokio::time::sleep(Duration::from_millis(1200)) => {}
            }
            continue;
        }

        // Flush any events queued before or during reconnect
        let pending = queue.snapshot_pending(&relay_acked);
        let mut send_failed = false;
        for (_, ev_json) in pending {
            if ws.send(Message::Text(ev_json)).await.is_err() {
                send_failed = true;
                break;
            }
        }
        if send_failed {
            tokio::select! {
                _ = shutdown_rx.changed() => return,
                _ = tokio::time::sleep(Duration::from_millis(1200)) => {}
            }
            continue;
        }

        let mut ping_interval = tokio::time::interval(Duration::from_secs(15));
        ping_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        loop {
            if *shutdown_rx.borrow() {
                let _ = ws.close(None).await;
                return;
            }

            tokio::select! {
                _ = shutdown_rx.changed() => {
                    let _ = ws.close(None).await;
                    return;
                }

                _ = ping_interval.tick() => {
                    if ws.send(Message::Ping(Vec::new())).await.is_err() {
                        break;
                    }
                }

                Ok(()) = version_rx.changed() => {
                    let to_send = queue.snapshot_pending(&relay_acked);
                    let mut broke = false;
                    for (_, ev_json) in to_send {
                        if ws.send(Message::Text(ev_json)).await.is_err() {
                            broke = true;
                            break;
                        }
                    }
                    if broke {
                        break;
                    }
                }

                frame = ws.next() => {
                    match frame {
                        Some(Ok(Message::Text(text))) => {
                            let Ok(arr) = serde_json::from_str::<Vec<Value>>(&text) else {
                                continue;
                            };
                            match arr.first().and_then(|v| v.as_str()) {
                                Some("OK") if arr.len() >= 3 => {
                                    if arr[2].as_bool() == Some(true) {
                                        if let Some(id) = arr[1].as_str() {
                                            relay_acked.insert(id.to_string());
                                            queue.mark_acked(id);
                                        }
                                    }
                                }
                                Some("EVENT") if arr.len() >= 3 => {
                                    let Some(ev_id) = arr[2].get("id").and_then(|v| v.as_str()) else {
                                        continue;
                                    };
                                    let Some(pubkey) = arr[2].get("pubkey").and_then(|v| v.as_str()) else {
                                        continue;
                                    };
                                    let Some(content_b64) = arr[2].get("content").and_then(|v| v.as_str()) else {
                                        continue;
                                    };

                                    let is_new = {
                                        let mut guard = seen_events.lock().unwrap();
                                        guard.insert(ev_id.to_string())
                                    };
                                    if !is_new {
                                        continue;
                                    }

                                    let Ok(encrypted) = B64.decode(content_b64) else {
                                        continue;
                                    };
                                    if let Ok(decrypted) = unpack_sdp(&code, &encrypted) {
                                        let _ = in_tx.send((pubkey.to_string(), decrypted));
                                    }
                                }
                                _ => {}
                            }
                        }
                        Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                        _ => {}
                    }
                }
            }
        }

        tokio::select! {
            _ = shutdown_rx.changed() => return,
            _ = tokio::time::sleep(Duration::from_millis(1200)) => {}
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
    let (ice_tx, mut ice_rx) = mpsc::unbounded_channel::<Zeroizing<String>>();

    {
        let mut guard = app_state.p2p.active.lock().unwrap();
        *guard = Some(ActiveDiscovery {
            session_id,
            code: Zeroizing::new(normalized.clone()),
            code_hash: code_hash.clone(),
            cancel_tx: Some(cancel_tx),
            answer_tx: None,
            ice_tx: Some(ice_tx),
            locked: false,
        });
    }

    app_state
        .lan
        .register_code_offer(&code_hash, packed_offer.clone(), lan_answer_tx);

    let (lan_ice_tx, mut lan_ice_rx) = mpsc::unbounded_channel::<(bool, Vec<u8>)>();
    app_state.lan.register_code_ice_waiter(&code_hash, lan_ice_tx);

    let full_token = format!("ghostmeet://{}", normalized);
    app_state.set_invite_countdown(true, ttl, Some(&full_token));

    let active_ref = app_state.p2p.active.clone();
    let dht_cell = app_state.p2p.dht.clone();
    let code_secret = Zeroizing::new(normalized);

    tauri::async_runtime::spawn(async move {
        let _ = app.emit("invite-tick", ttl);
        let _ = app.emit(
            "p2p-status",
            "Invite live across LAN + DHT + 5 Relays. Share code...",
        );

        let queue = Arc::new(OutboundQueue::new());
        if let Some((offer_id, offer_ev)) = build_nostr_event("offer", &code_secret, 1, &packed_offer)
        {
            queue.push(offer_id, offer_ev);
        }

        let knock_pk = derive_nostr_pubkey_hex("knock", &code_secret);
        let answer_pk = derive_nostr_pubkey_hex("answer", &code_secret);
        let ice_guest_pk = derive_nostr_pubkey_hex("ice-guest", &code_secret);
        let watch_pubkeys = vec![knock_pk.clone(), answer_pk.clone(), ice_guest_pk.clone()];

        let seen_events = Arc::new(Mutex::new(HashSet::new()));
        let (relay_in_tx, mut relay_in_rx) = mpsc::unbounded_channel::<(String, Zeroizing<String>)>();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let mut relay_tasks = Vec::with_capacity(NOSTR_RELAYS.len());
        for &relay_url in NOSTR_RELAYS {
            let task = tauri::async_runtime::spawn(run_nostr_relay_worker(
                relay_url,
                watch_pubkeys.clone(),
                queue.clone(),
                code_secret.to_string(),
                seen_events.clone(),
                relay_in_tx.clone(),
                shutdown_rx.clone(),
            ));
            relay_tasks.push(task);
        }

        // Mainline DHT BEP 44 secondary path
        let (dht_ans_tx, mut dht_ans_rx) = mpsc::unbounded_channel::<Zeroizing<String>>();
        let dht_task = if packed_offer.len() <= BEP44_MAX_BYTES {
            let dht_cell_clone = dht_cell.clone();
            let offer_bytes = packed_offer.clone();
            let code_clone = code_secret.to_string();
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
                        let _ = dht_ans_tx.send(sdp);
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
        let mut dht_active = dht_task.is_some();
        let mut knock_received = false;
        let mut answer_received = false;
        let mut grace_deadline: Option<tokio::time::Instant> = None;
        let mut post_answer_deadline: Option<tokio::time::Instant> = None;
        let mut ice_seq = 1u64;

        loop {
            let active_deadline = post_answer_deadline.or(grace_deadline);

            tokio::select! {
                _ = &mut cancel_rx => {
                    break;
                }

                res = &mut lan_answer_rx, if lan_rx_active => {
                    lan_rx_active = false;
                    if !answer_received {
                        if let Ok(lan_enc) = res {
                            if let Ok(answer_sdp) = unpack_sdp(&code_secret, &lan_enc) {
                                answer_received = true;
                                app_state.lan.clear_code_offer(&code_hash);
                                app_state.set_invite_countdown(false, 0, None);
                                dht_active = false;
                                post_answer_deadline = Some(tokio::time::Instant::now() + Duration::from_secs(25));
                                let _ = app.emit(
                                    "p2p-status",
                                    "LAN peer answered! Opening encrypted WebRTC channel...",
                                );
                                let _ = app.emit(
                                    "ghost-answer-received",
                                    SignalPayload {
                                        code: full_token.clone(),
                                        sdp: answer_sdp.to_string(),
                                    },
                                );
                            }
                        }
                    }
                }

                Some(answer_sdp) = dht_ans_rx.recv(), if dht_active && !answer_received => {
                    answer_received = true;
                    dht_active = false;
                    app_state.lan.clear_code_offer(&code_hash);
                    app_state.set_invite_countdown(false, 0, None);
                    post_answer_deadline = Some(tokio::time::Instant::now() + Duration::from_secs(25));
                    let _ = app.emit(
                        "p2p-status",
                        "Peer answered via DHT! Opening encrypted P2P channel...",
                    );
                    let _ = app.emit(
                        "ghost-answer-received",
                        SignalPayload {
                            code: full_token.clone(),
                            sdp: answer_sdp.to_string(),
                        },
                    );
                }

                Some((pubkey, payload)) = relay_in_rx.recv() => {
                    if pubkey == knock_pk && !answer_received && !knock_received {
                        knock_received = true;
                        let _ = app.emit(
                            "p2p-status",
                            "Peer found your code — completing encrypted handshake...",
                        );
                    } else if pubkey == answer_pk && !answer_received {
                        answer_received = true;
                        dht_active = false;
                        app_state.lan.clear_code_offer(&code_hash);
                        app_state.set_invite_countdown(false, 0, None);
                        post_answer_deadline = Some(tokio::time::Instant::now() + Duration::from_secs(25));
                        let _ = app.emit(
                            "p2p-status",
                            "Peer answered! Locking code & establishing encrypted P2P...",
                        );
                        let _ = app.emit(
                            "ghost-answer-received",
                            SignalPayload {
                                code: full_token.clone(),
                                sdp: payload.to_string(),
                            },
                        );
                    } else if pubkey == ice_guest_pk {
                        let _ = app.emit(
                            "ghost-ice-received",
                            IceSignalPayload {
                                code: full_token.clone(),
                                candidates: payload.to_string(),
                            },
                        );
                    }
                }

                Some((from_host, enc_ice)) = lan_ice_rx.recv() => {
                    if !from_host {
                        if let Ok(cand_json) = unpack_sdp(&code_secret, &enc_ice) {
                            let _ = app.emit(
                                "ghost-ice-received",
                                IceSignalPayload {
                                    code: full_token.clone(),
                                    candidates: cand_json.to_string(),
                                },
                            );
                        }
                    }
                }

                Some(local_ice_json) = ice_rx.recv() => {
                    if let Ok(packed) = pack_sdp(&code_secret, &local_ice_json) {
                        let seq = ice_seq;
                        ice_seq += 1;
                        if let Some((ev_id, ev_json)) = build_nostr_event("ice-host", &code_secret, seq, &packed) {
                            queue.push(ev_id, ev_json);
                        }
                        app_state.lan.send_lan_code_ice(None, &code_hash, true, &packed).await;
                    }
                }

                _ = tick_interval.tick(), if !answer_received && grace_deadline.is_none() => {
                    let elapsed = start_time.elapsed().as_secs();
                    if elapsed >= ttl {
                        if knock_received {
                            grace_deadline = Some(tokio::time::Instant::now() + Duration::from_secs(15));
                            let _ = app.emit("invite-tick", 1u64);
                            let _ = app.emit(
                                "p2p-status",
                                "Peer is completing handshake — holding invite open briefly...",
                            );
                        } else {
                            clear_if_matching(&active_ref, session_id);
                            let _ = app.emit("invite-tick", 0u64);
                            let _ = app.emit("p2p-status", "Code expired. Ephemeral listener destroyed.");
                            let _ = app.emit("invite-expired", full_token.clone());
                            break;
                        }
                    } else {
                        let remaining = ttl - elapsed;
                        app_state.set_invite_countdown(true, remaining, None);
                        let _ = app.emit("invite-tick", remaining);
                    }
                }

                _ = async {
                    if let Some(deadline) = active_deadline {
                        tokio::time::sleep_until(deadline).await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                } => {
                    if !answer_received {
                        clear_if_matching(&active_ref, session_id);
                        let _ = app.emit("invite-tick", 0u64);
                        let _ = app.emit("p2p-status", "Code expired before peer completed handshake.");
                        let _ = app.emit("invite-expired", full_token.clone());
                    } else {
                        clear_if_matching(&active_ref, session_id);
                    }
                    break;
                }
            }
        }

        let _ = shutdown_tx.send(true);
        app_state.lan.clear_code_offer(&code_hash);
        app_state.lan.clear_code_ice_waiter(&code_hash);
        app_state.set_invite_countdown(false, 0, None);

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
    let (ice_tx, mut ice_rx) = mpsc::unbounded_channel::<Zeroizing<String>>();

    {
        let mut guard = app_state.p2p.active.lock().unwrap();
        *guard = Some(ActiveDiscovery {
            session_id,
            code: Zeroizing::new(normalized.clone()),
            code_hash: code_hash.clone(),
            cancel_tx: Some(cancel_tx),
            answer_tx: Some(answer_tx),
            ice_tx: Some(ice_tx),
            locked: false,
        });
    }

    let (lan_ice_tx, mut lan_ice_rx) = mpsc::unbounded_channel::<(bool, Vec<u8>)>();
    app_state.lan.register_code_ice_waiter(&code_hash, lan_ice_tx);

    let active_ref = app_state.p2p.active.clone();
    let dht_cell = app_state.p2p.dht.clone();
    let code_secret = Zeroizing::new(normalized);
    let full_token = format!("ghostmeet://{}", code_secret.as_str());

    tauri::async_runtime::spawn(async move {
        let _ = app.emit(
            "p2p-status",
            "Locating host across LAN + DHT + 5 Decentralized Relays...",
        );

        let queue = Arc::new(OutboundQueue::new());
        let offer_pk = derive_nostr_pubkey_hex("offer", &code_secret);
        let ice_host_pk = derive_nostr_pubkey_hex("ice-host", &code_secret);
        let watch_pubkeys = vec![offer_pk.clone(), ice_host_pk.clone()];

        let seen_events = Arc::new(Mutex::new(HashSet::new()));
        let (relay_in_tx, mut relay_in_rx) = mpsc::unbounded_channel::<(String, Zeroizing<String>)>();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let mut relay_tasks = Vec::with_capacity(NOSTR_RELAYS.len());
        for &relay_url in NOSTR_RELAYS {
            let task = tauri::async_runtime::spawn(run_nostr_relay_worker(
                relay_url,
                watch_pubkeys.clone(),
                queue.clone(),
                code_secret.to_string(),
                seen_events.clone(),
                relay_in_tx.clone(),
                shutdown_rx.clone(),
            ));
            relay_tasks.push(task);
        }

        // Fast LAN UDP + DHT offer lookups running alongside Nostr relays
        let (offer_win_tx, mut offer_win_rx) =
            mpsc::unbounded_channel::<(Option<SocketAddr>, Zeroizing<String>)>();

        let lan_state = app_state.lan.clone();
        let lan_hash = code_hash.clone();
        let lan_code = code_secret.to_string();
        let lan_tx = offer_win_tx.clone();
        let lan_task = tauri::async_runtime::spawn(async move {
            for _ in 0..4 {
                if let Some((host_addr, enc)) =
                    lan_state.query_lan_code(&lan_hash, Duration::from_millis(500)).await
                {
                    if let Ok(sdp) = unpack_sdp(&lan_code, &enc) {
                        let _ = lan_tx.send((Some(host_addr), sdp));
                        return;
                    }
                }
            }
        });

        let dht_cell_clone = dht_cell.clone();
        let dht_code = code_secret.to_string();
        let dht_tx = offer_win_tx.clone();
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

        let mut found_host_addr: Option<SocketAddr> = None;
        let mut offer_found = false;
        let mut pending_host_ice: Vec<String> = Vec::new();
        let offer_deadline = tokio::time::Instant::now() + Duration::from_secs(30);

        while !offer_found {
            tokio::select! {
                _ = &mut cancel_rx => {
                    let _ = shutdown_tx.send(true);
                    lan_task.abort();
                    dht_task.abort();
                    for h in relay_tasks { h.abort(); }
                    app_state.lan.clear_code_ice_waiter(&code_hash);
                    clear_if_matching(&active_ref, session_id);
                    return;
                }

                Some((lan_addr, offer_sdp)) = offer_win_rx.recv() => {
                    found_host_addr = lan_addr;
                    offer_found = true;
                    let _ = app.emit(
                        "p2p-status",
                        if lan_addr.is_some() {
                            "Host located on local Wi-Fi! Completing DTLS-SRTP handshake..."
                        } else {
                            "Host located! Generating encrypted DTLS-SRTP answer..."
                        },
                    );
                    let _ = app.emit(
                        "ghost-offer-received",
                        SignalPayload {
                            code: full_token.clone(),
                            sdp: offer_sdp.to_string(),
                        },
                    );
                }

                Some((pubkey, payload)) = relay_in_rx.recv() => {
                    if pubkey == offer_pk {
                        offer_found = true;
                        let _ = app.emit(
                            "p2p-status",
                            "Host located! Generating encrypted DTLS-SRTP answer...",
                        );
                        let _ = app.emit(
                            "ghost-offer-received",
                            SignalPayload {
                                code: full_token.clone(),
                                sdp: payload.to_string(),
                            },
                        );
                    } else if pubkey == ice_host_pk {
                        pending_host_ice.push(payload.to_string());
                    }
                }

                Some((from_host, enc_ice)) = lan_ice_rx.recv() => {
                    if from_host {
                        if let Ok(cand_json) = unpack_sdp(&code_secret, &enc_ice) {
                            pending_host_ice.push(cand_json.to_string());
                        }
                    }
                }

                _ = tokio::time::sleep_until(offer_deadline) => {
                    let _ = shutdown_tx.send(true);
                    lan_task.abort();
                    dht_task.abort();
                    for h in relay_tasks { h.abort(); }
                    app_state.lan.clear_code_ice_waiter(&code_hash);
                    clear_if_matching(&active_ref, session_id);
                    let _ = app.emit(
                        "p2p-status",
                        "Invite code timed out or not found. Verify code or use Manual SDP.",
                    );
                    let _ = app.emit("invite-expired", full_token);
                    return;
                }
            }
        }

        lan_task.abort();
        dht_task.abort();

        // Send immediate knock over the already-open Nostr relay sockets so host holds offer open
        if let Ok(knock_packed) = pack_sdp(&code_secret, "gm-knock") {
            if let Some((knock_id, knock_ev)) = build_nostr_event("knock", &code_secret, 1, &knock_packed) {
                queue.push(knock_id, knock_ev);
            }
        }

        // Flush any host ICE trickle candidates that arrived right before offer-received finished
        for cand_json in pending_host_ice.drain(..) {
            let _ = app.emit(
                "ghost-ice-received",
                IceSignalPayload {
                    code: full_token.clone(),
                    candidates: cand_json,
                },
            );
        }

        // Phase 2 + 3: keep relays open to publish Guest Answer instantly and exchange live trickle ICE
        let answer_deadline = tokio::time::Instant::now() + Duration::from_secs(12);
        let mut answer_sent = false;
        let mut post_answer_deadline: Option<tokio::time::Instant> = None;
        let mut ice_seq = 1u64;

        loop {
            let current_deadline = if answer_sent {
                post_answer_deadline.unwrap_or_else(tokio::time::Instant::now)
            } else {
                answer_deadline
            };

            tokio::select! {
                _ = &mut cancel_rx => {
                    break;
                }

                Some(answer_sdp) = answer_rx.recv(), if !answer_sent => {
                    let packed_answer = match pack_sdp(&code_secret, &answer_sdp) {
                        Ok(enc) => enc,
                        Err(err) => {
                            let _ = app.emit("p2p-status", format!("Answer encryption error: {}", err));
                            break;
                        }
                    };
                    answer_sent = true;
                    post_answer_deadline = Some(tokio::time::Instant::now() + Duration::from_secs(25));

                    let _ = app.emit(
                        "p2p-status",
                        "Encrypted answer sent — establishing direct P2P path...",
                    );

                    if let Some((ans_id, ans_ev)) = build_nostr_event("answer", &code_secret, 1, &packed_answer) {
                        queue.push(ans_id.clone(), ans_ev);
                        let q_ack = queue.clone();
                        let app_ack = app.clone();
                        tauri::async_runtime::spawn(async move {
                            if q_ack.wait_for_ack(&ans_id, Duration::from_millis(2500)).await {
                                let _ = app_ack.emit(
                                    "p2p-status",
                                    "Relays confirmed answer — negotiating encrypted WebRTC...",
                                );
                            }
                        });
                    }

                    if let Some(host_addr) = found_host_addr {
                        let lan = app_state.lan.clone();
                        let hash = code_hash.clone();
                        let bytes = packed_answer.clone();
                        tauri::async_runtime::spawn(async move {
                            lan.send_lan_code_answer(host_addr, &hash, &bytes).await;
                        });
                    }

                    if packed_answer.len() <= BEP44_MAX_BYTES {
                        let dht_cell_clone = dht_cell.clone();
                        let dht_code = code_secret.to_string();
                        let bytes = packed_answer;
                        tauri::async_runtime::spawn(async move {
                            if let Some(dht) = ensure_async_dht(&dht_cell_clone).await {
                                let signer = derive_dht_signer("answer", &dht_code);
                                let seq = unix_now_secs() as i64;
                                let item = MutableItem::new(signer, &bytes, seq, None);
                                let _ = dht.put_mutable(item, None).await;
                            }
                        });
                    }
                }

                Some((pubkey, payload)) = relay_in_rx.recv() => {
                    if pubkey == ice_host_pk {
                        let _ = app.emit(
                            "ghost-ice-received",
                            IceSignalPayload {
                                code: full_token.clone(),
                                candidates: payload.to_string(),
                            },
                        );
                    }
                }

                Some((from_host, enc_ice)) = lan_ice_rx.recv() => {
                    if from_host {
                        if let Ok(cand_json) = unpack_sdp(&code_secret, &enc_ice) {
                            let _ = app.emit(
                                "ghost-ice-received",
                                IceSignalPayload {
                                    code: full_token.clone(),
                                    candidates: cand_json.to_string(),
                                },
                            );
                        }
                    }
                }

                Some(local_ice_json) = ice_rx.recv() => {
                    if let Ok(packed) = pack_sdp(&code_secret, &local_ice_json) {
                        let seq = ice_seq;
                        ice_seq += 1;
                        if let Some((ev_id, ev_json)) = build_nostr_event("ice-guest", &code_secret, seq, &packed) {
                            queue.push(ev_id, ev_json);
                        }
                        app_state
                            .lan
                            .send_lan_code_ice(found_host_addr, &code_hash, false, &packed)
                            .await;
                    }
                }

                _ = tokio::time::sleep_until(current_deadline) => {
                    if !answer_sent {
                        let _ = app.emit("p2p-status", "Timed out generating WebRTC answer.");
                    }
                    break;
                }
            }
        }

        let _ = shutdown_tx.send(true);
        app_state.lan.clear_code_ice_waiter(&code_hash);
        clear_if_matching(&active_ref, session_id);
        for h in relay_tasks {
            h.abort();
        }
    });

    Ok(())
}
