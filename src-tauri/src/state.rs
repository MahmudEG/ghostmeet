use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};
use zeroize::{Zeroize, Zeroizing};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CallStatusInput {
    pub mode: String,
    pub peer_connected: bool,
    pub peer_count: usize,
    pub call_mode: String,
    pub room_name: String,
    pub transport: String,
    pub call_duration_secs: u64,
    pub invite_code_active: bool,
    pub expires_in_secs: u64,
}

pub struct CallStatusSnapshot {
    pub mode: String,
    pub peer_connected: bool,
    pub peer_count: usize,
    pub call_mode: String,
    pub room_name: String,
    pub transport: String,
    pub call_duration_secs: u64,
    pub invite_code_active: bool,
    pub expires_in_secs: u64,
    pub invite_code: Zeroizing<String>,
}

impl Default for CallStatusSnapshot {
    fn default() -> Self {
        Self {
            mode: "idle".to_string(),
            peer_connected: false,
            peer_count: 0,
            call_mode: "chat".to_string(),
            room_name: String::new(),
            transport: "none".to_string(),
            call_duration_secs: 0,
            invite_code_active: false,
            expires_in_secs: 0,
            invite_code: Zeroizing::new(String::new()),
        }
    }
}

pub struct TranscriptEntry {
    pub speaker: String,
    pub text: Zeroizing<String>,
    pub ts: u64,
}

pub struct EphemeralNotes {
    pub transcript: Vec<TranscriptEntry>,
    pub ai_summary: Zeroizing<String>,
}

impl Default for EphemeralNotes {
    fn default() -> Self {
        Self {
            transcript: Vec::new(),
            ai_summary: Zeroizing::new(String::new()),
        }
    }
}

pub struct AppState {
    pub call_status: Mutex<CallStatusSnapshot>,
    pub notes: Mutex<EphemeralNotes>,
    pub mcp_port: Mutex<Option<u16>>,
    pub p2p: crate::p2p::GhostMeetP2p,
    pub lan: Arc<crate::lan::LanState>,
}

impl AppState {
    pub fn new() -> Self {
        Self {
            call_status: Mutex::new(CallStatusSnapshot::default()),
            notes: Mutex::new(EphemeralNotes::default()),
            mcp_port: Mutex::new(None),
            p2p: crate::p2p::GhostMeetP2p::new(),
            lan: Arc::new(crate::lan::LanState::new()),
        }
    }

    pub fn update_call_status(&self, input: CallStatusInput) {
        let mut status = self.call_status.lock().unwrap();
        status.mode = input.mode;
        status.peer_connected = input.peer_connected;
        status.peer_count = input.peer_count;
        status.call_mode = input.call_mode;
        status.room_name = input.room_name;
        status.transport = input.transport;
        status.call_duration_secs = input.call_duration_secs;
        status.invite_code_active = input.invite_code_active;
        status.expires_in_secs = input.expires_in_secs;
        if !input.invite_code_active {
            status.invite_code.zeroize();
        }
    }

    pub fn set_invite_countdown(&self, active: bool, expires_in_secs: u64, code: Option<&str>) {
        let mut status = self.call_status.lock().unwrap();
        status.invite_code_active = active;
        status.expires_in_secs = expires_in_secs;
        if active {
            if !status.peer_connected {
                status.mode = "hosting".to_string();
            }
            if let Some(c) = code {
                status.invite_code = Zeroizing::new(c.to_string());
            }
        } else {
            status.invite_code.zeroize();
            if status.mode == "hosting" && !status.peer_connected {
                status.mode = "idle".to_string();
            }
        }
    }

    pub fn get_call_status_json(&self) -> serde_json::Value {
        let s = self.call_status.lock().unwrap();
        serde_json::json!({
            "mode": s.mode,
            "peer_connected": s.peer_connected,
            "peer_count": s.peer_count,
            "call_mode": s.call_mode,
            "room_name": s.room_name,
            "transport": s.transport,
            "call_duration_secs": s.call_duration_secs,
            "invite_code_active": s.invite_code_active,
            "expires_in_secs": s.expires_in_secs,
            "ram_only": true
        })
    }

    pub fn append_transcript(&self, speaker: String, text: String, ts: u64) {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return;
        }
        let mut notes = self.notes.lock().unwrap();
        notes.transcript.push(TranscriptEntry {
            speaker,
            text: Zeroizing::new(trimmed.to_string()),
            ts,
        });
    }

    pub fn set_ai_summary(&self, summary: &str) {
        let mut notes = self.notes.lock().unwrap();
        notes.ai_summary = Zeroizing::new(summary.to_string());
    }

    pub fn formatted_transcript(&self) -> String {
        let notes = self.notes.lock().unwrap();
        notes
            .transcript
            .iter()
            .map(|entry| format!("[{}] {}", entry.speaker, entry.text.as_str()))
            .collect::<Vec<_>>()
            .join("\n")
    }

    pub fn get_ephemeral_notes_json(&self) -> serde_json::Value {
        let notes = self.notes.lock().unwrap();
        let lines: Vec<serde_json::Value> = notes
            .transcript
            .iter()
            .map(|entry| {
                serde_json::json!({
                    "speaker": entry.speaker,
                    "text": entry.text.as_str(),
                    "ts": entry.ts
                })
            })
            .collect();

        serde_json::json!({
            "ram_only": true,
            "entry_count": lines.len(),
            "transcript": lines,
            "ai_summary": notes.ai_summary.as_str()
        })
    }

    /// Destroys active P2P/LAN listeners and zeroizes all volatile RAM buffers.
    pub fn wipe_all(&self) {
        self.p2p.wipe_all();
        self.lan.clear_sessions();

        {
            let mut status = self.call_status.lock().unwrap();
            status.invite_code.zeroize();
            status.room_name.zeroize();
            *status = CallStatusSnapshot::default();
        }

        {
            let mut notes = self.notes.lock().unwrap();
            for entry in notes.transcript.iter_mut() {
                entry.text.zeroize();
                entry.speaker.zeroize();
            }
            notes.transcript.clear();
            notes.ai_summary.zeroize();
            notes.ai_summary = Zeroizing::new(String::new());
        }
    }
}
