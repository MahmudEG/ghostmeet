<div align="center">

# GhostMeet

**1-minute self-destructing invite codes for serverless P2P video & chat. Zero datacenters. Zero disk logs. Everything vanishes on hang-up.**

[![Release](https://img.shields.io/github/v/release/MahmudEG/ghostmeet?style=flat-square&color=10b981)](https://github.com/MahmudEG/ghostmeet/releases/latest)
[![Build Status](https://img.shields.io/github/actions/workflow/status/MahmudEG/ghostmeet/release.yml?style=flat-square&label=Portable%20Builds)](https://github.com/MahmudEG/ghostmeet/actions)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)
[![Built With Tauri v2 + Rust](https://img.shields.io/badge/Tauri%20v2-Rust%20%2B%20React-8b5cf6?style=flat-square)](https://tauri.app/)
[![Storage: RAM-Only](https://img.shields.io/badge/Storage-RAM--Only%20Zero%20Server-10b981?style=flat-square)](#security--threat-model)

</div>

---

> **Demo GIF Placeholder:** Drop a 15-second side-by-side recording at `docs/demo.gif` showing a host generating a 60-second code, a peer joining, exchanging live video + ephemeral messages, and clicking **End & Wipe** to burn every trace.
>
> **Instant Zero-Friction Test:** Launch GhostMeet and click **Test Solo Loopback** on the home screen to verify HD video, mic, ephemeral DataChannel chat, live captions, and local Ollama AI notes in 1 click without needing a second device.

---

## 1-Click Portable Downloads

No Rust, Node.js, or central account required. Grab a pre-built binary from **[GitHub Releases](https://github.com/MahmudEG/ghostmeet/releases/latest)**:

| Platform | Package / Binary | Notes |
| --- | --- | --- |
| **Windows (x64)** | `ghostmeet-portable-windows-x64.exe` / NSIS `.exe` | Standalone zero-install executable & installer |
| **macOS (Universal)** | `.dmg` (`aarch64` + `x86_64`) | Apple Silicon & Intel universal bundle |
| **Linux (x64)** | `.AppImage` | Portable single-file executable |

---

## Architecture (Zero Datacenters)

GhostMeet separates **initial 60-second discovery** from the **long-lived encrypted media tunnel**. No media, chat text, transcripts, or room records ever pass through a GhostMeet server because there isn't one.

```text
+-----------------------------------------------------------------------------------+
| 1. EPHEMERAL 60-SECOND HANDSHAKE (Single-Use Lock + AES-256-GCM Encrypted SDP)    |
|                                                                                   |
|   Internet P2P:  [Host Rust Node] <---> rust-libp2p Kademlia DHT + DCUtR <---> [Peer]
|   Offline Wi-Fi: [Host Rust Node] <---> mdns-sd + Local WebSocket (:5201) <---> [Peer]
|   Strict NAT:    Optional Manual SDP Token Exchange Fallback                      |
+-----------------------------------------------------------------------------------+
                                          |
                     (Listener destroyed immediately on join or at 00:00)
                                          v
+-----------------------------------------------------------------------------------+
| 2. DIRECT END-TO-END P2P SESSION (Active Until "End & Wipe")                      |
|                                                                                   |
|   User A  <====[ WebRTC DTLS-SRTP: HD/4K Video, Audio, Screen, Chat ]====> User B |
|                 (IPv6 prioritized; Google STUN used strictly for IP discovery)    |
+-----------------------------------------------------------------------------------+
                                          |
                                          v
+-----------------------------------------------------------------------------------+
| 3. ON-DEVICE VOLATILE RAM + LOCAL AI (Zero Disk Logs)                             |
|                                                                                   |
|   * Volatile React State + Rust `zeroize` Buffers (Zero SQLite / localStorage)    |
|   * Embedded MCP Server (127.0.0.1:43110 SSE/HTTP & `--mcp-stdio`)                |
|   * Local Ollama Summarizer (127.0.0.1:11434 -> Optional "Save .md Before Wipe")  |
+-----------------------------------------------------------------------------------+
```

---

## Core Features

- **60-Second Self-Destructing Invites:** Cryptographically random single-use tokens (`ghostmeet://GM-XXXX-XXXX`) with a live countdown ring. If nobody connects before `00:00`, the temporary P2P listener is destroyed and the token is purged from RAM.
- **Single-Use Lock:** Immediately closes the discovery listener the moment the invited peer completes the handshake so no third party can reuse the code.
- **Persistent P2P Until Hang-Up:** Once connected, the 60-second limit disappears — HD/4K video, audio, screen sharing (`getDisplayMedia`), and real-time `RTCDataChannel` chat stay live indefinitely until either peer hangs up.
- **Offline Wi-Fi + Internet P2P + Manual Fallback:** Works completely offline on the same LAN via `mdns-sd` + local WebSocket (1-click **Connect**), over the internet via `rust-libp2p` Kademlia DHT + DCUtR hole-punching, or manually via base64 SDP tokens behind symmetric/carrier NATs.
- **Instant Burn on Disconnect:** Clicking **End & Wipe**, closing the window, or losing the connection immediately stops all media tracks, revokes Object URLs, sends a remote `burn` frame, and zeroes out volatile chat/transcript/key buffers in React and Rust (`zeroize`).
- **On-Device Ollama AI Meeting Notes:** Capture live captions via Web Speech API (or manual notes) strictly in RAM, summarize into Markdown action items using your local Ollama instance (`http://127.0.0.1:11434`, `llama3.2` default), and optionally export with **Save .md Before Wipe**.

---

## Embedded MCP Server (Claude Desktop / Cursor / Windsurf)

GhostMeet embeds a local **Model Context Protocol (MCP)** JSON-RPC 2.0 server at `http://127.0.0.1:43110` (plus a headless `--mcp-stdio` mode):

| MCP Tool | Description |
| --- | --- |
| `create_ephemeral_room` | Generates a single-use 60-second `ghostmeet://GM-XXXX-XXXX` invite code and triggers hosting in the GhostMeet window. |
| `get_call_status` | Returns live connection state, transport (`dht` / `lan` / `loopback` / `manual`), call duration, and invite countdown from RAM. |
| `get_ephemeral_notes` | Retrieves the volatile RAM-only call transcript and Ollama AI summary before the session is wiped. |

Add this to your MCP client configuration while GhostMeet is running:

```json
{
  "mcpServers": {
    "ghostmeet": {
      "url": "http://127.0.0.1:43110/sse"
    }
  }
}
```

---

## Security & Threat Model

Transparency matters more than marketing claims. Here is what GhostMeet protects against and where its boundaries lie:

### What GhostMeet Protects Against
- **Central Datacenter Surveillance & Logging:** There is no GhostMeet backend, database, signaling server, or TURN relay storing rooms, call logs, or chat history.
- **Post-Call Disk Forensics:** Chat messages, transcripts, SDP offers/answers, and invite keys stay in volatile memory only (no SQLite, `localStorage`, `sessionStorage`, or `IndexedDB`) and are overwritten via `zeroize` / array zeroing when the call ends or the window closes.
- **Unauthorized Third-Party Joins:** Invite codes expire strictly after 60 seconds and immediately lock after the first valid peer handshake.
- **Passive DHT Snooping:** Ephemeral SDP payloads stored transiently on Kademlia DHT nodes are encrypted with AES-256-GCM derived from the single-use invite token.

### Known Limitations (Honest Disclosure)
- **Peer IP Visibility:** Because WebRTC traffic is 100% point-to-point without a central relay, both connected peers can see each other's IP address in ICE candidates. Route your connection through a trusted VPN if you require IP anonymity.
- **Initial STUN Lookup:** Public Google STUN servers (`stun.l.google.com:19302`) are queried strictly at handshake time for reflexive IP/port discovery; no media or chat messages touch STUN servers.
- **Local Endpoint Security:** GhostMeet cannot prevent the remote participant from taking screenshots, using OS screen-recording tools, or running third-party hardware capture on their own machine.
- **Explicit Markdown Export:** Clicking **Save .md Before Wipe** writes a `.md` file to disk only when you explicitly request it.

---

## Build from Source

### Prerequisites
- **Node.js 20+**
- **Rust (`rustup` stable)**
- **Platform build deps:**
  - **Windows:** Visual Studio Build Tools with **Desktop development with C++**
  - **macOS:** Xcode Command Line Tools
  - **Linux (Debian/Ubuntu):** `libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf libssl-dev`

### Run Locally

```bash
npm install
cargo check --manifest-path src-tauri/Cargo.toml
npm run tauri dev
```

### Automated Portable Release Pipeline

Tagged releases automatically compile `.exe` (portable + NSIS), Universal `.dmg`, and `.AppImage` via [`.github/workflows/release.yml`](.github/workflows/release.yml):

```bash
git tag v0.1.0
git push --tags
```

---

## License

MIT License — see [LICENSE](LICENSE).
