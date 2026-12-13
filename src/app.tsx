import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  ChatMessage,
  GhostChannelMessage,
  ICE_SERVERS,
  LoopbackSession,
  TranscriptItem,
  createSoloLoopback,
  decodeSdpToken,
  encodeSdpToken,
  getLocalMediaStream,
  waitForIceGathering,
} from "./webrtc";

type ViewMode = "home" | "hosting" | "expired" | "joining" | "in-call";
type TransportMode = "none" | "dht" | "lan" | "loopback" | "manual";
type DrawerTab = "chat" | "notes";

interface SignalPayload {
  code: string;
  sdp: string;
}

interface LocalPeerInfo {
  name: string;
  ip: string;
  ws_port: number;
  ws_url: string;
}

interface LanPeer {
  id: string;
  name: string;
  ip: string;
  ws_port: number;
  ws_url: string;
}

interface WsSignalEvent {
  session_id: string;
  payload: {
    type: "offer" | "answer" | "ice";
    sdp?: RTCSessionDescriptionInit;
    candidate?: RTCIceCandidateInit;
    from?: string;
  };
}

interface McpServerInfo {
  running: boolean;
  port: number;
  http_endpoint: string;
  sse_endpoint: string;
}

interface SpeechRecognitionResultAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionResultAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

const INVITE_TTL = 60;
const RING_RADIUS = 38;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function formatTimer(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function normalizeInviteToken(raw: string): string {
  const trimmed = raw.trim();
  const stripped = trimmed.toLowerCase().startsWith("ghostmeet://")
    ? trimmed.slice(12)
    : trimmed;
  return `ghostmeet://${stripped.trim().toUpperCase()}`;
}

function generateBrowserFallbackCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let p1 = "";
  let p2 = "";
  for (let i = 0; i < 8; i += 1) {
    const ch = alphabet[bytes[i] % alphabet.length];
    if (i < 4) p1 += ch;
    else p2 += ch;
  }
  return `ghostmeet://GM-${p1}-${p2}`;
}

export default function App() {
  const [view, setView] = useState<ViewMode>("home");
  const [transport, setTransport] = useState<TransportMode>("none");
  const [burnNotice, setBurnNotice] = useState<string | null>(null);

  // Host & Guest signaling state (RAM-only)
  const [inviteCode, setInviteCode] = useState("");
  const [secondsLeft, setSecondsLeft] = useState(INVITE_TTL);
  const [copiedCode, setCopiedCode] = useState(false);
  const [guestCodeInput, setGuestCodeInput] = useState("");
  const [p2pStatus, setP2pStatus] = useState("Ready");
  const [isBusy, setIsBusy] = useState(false);

  // Offline LAN discovery state (RAM-only)
  const [localLanInfo, setLocalLanInfo] = useState<LocalPeerInfo | null>(null);
  const [lanPeers, setLanPeers] = useState<LanPeer[]>([]);

  // MCP Info popover state
  const [mcpInfo, setMcpInfo] = useState<McpServerInfo>({
    running: false,
    port: 43110,
    http_endpoint: "http://127.0.0.1:43110/mcp",
    sse_endpoint: "http://127.0.0.1:43110/sse",
  });
  const [showMcpModal, setShowMcpModal] = useState(false);
  const [copiedMcpConfig, setCopiedMcpConfig] = useState(false);

  // Manual SDP fallback state (RAM-only)
  const [showManualFallback, setShowManualFallback] = useState(false);
  const [manualOfferToken, setManualOfferToken] = useState("");
  const [manualAnswerToken, setManualAnswerToken] = useState("");
  const [copiedManual, setCopiedManual] = useState(false);

  // In-call state (RAM-only)
  const [callSeconds, setCallSeconds] = useState(0);
  const [isMicMuted, setIsMicMuted] = useState(false);
  const [isCamOff, setIsCamOff] = useState(false);
  const [isScreenSharing, setIsScreenSharing] = useState(false);
  const [isDrawerOpen, setIsDrawerOpen] = useState(true);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>("chat");
  const [unreadCount, setUnreadCount] = useState(0);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [hasRemoteVideo, setHasRemoteVideo] = useState(false);

  // Captions & Local Ollama AI Notes state (RAM-only)
  const [captionsOn, setCaptionsOn] = useState(false);
  const [captionStatus, setCaptionStatus] = useState("Captions off");
  const [transcript, setTranscript] = useState<TranscriptItem[]>([]);
  const [noteInput, setNoteInput] = useState("");
  const [ollamaModels, setOllamaModels] = useState<string[]>(["llama3.2"]);
  const [selectedModel, setSelectedModel] = useState("llama3.2");
  const [aiSummary, setAiSummary] = useState("");
  const [isSummarizing, setIsSummarizing] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);

  // Ephemeral media, WebRTC, LAN WS, Loopback, and RAM tracking refs
  const localVideoRef = useRef<HTMLVideoElement>(null);
  const remoteVideoRef = useRef<HTMLVideoElement>(null);
  const peerRef = useRef<RTCPeerConnection | null>(null);
  const dataChannelRef = useRef<RTCDataChannel | null>(null);
  const loopbackRef = useRef<LoopbackSession | null>(null);
  const outgoingWsRef = useRef<WebSocket | null>(null);
  const pendingIceRef = useRef<RTCIceCandidateInit[]>([]);
  const localStreamRef = useRef<MediaStream | null>(null);
  const remoteStreamRef = useRef<MediaStream | null>(null);
  const screenStreamRef = useRef<MediaStream | null>(null);
  const videoSenderRef = useRef<RTCRtpSender | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);

  const objectUrlsRef = useRef<string[]>([]);
  const messagesRef = useRef<ChatMessage[]>([]);
  const transcriptRef = useRef<TranscriptItem[]>([]);
  const viewRef = useRef<ViewMode>("home");
  const transportRef = useRef<TransportMode>("none");
  const inviteCodeRef = useRef("");
  const hasConnectedRef = useRef(false);
  const isBurningRef = useRef(false);
  const isDrawerOpenRef = useRef(true);
  const drawerTabRef = useRef<DrawerTab>("chat");
  const captionsOnRef = useRef(false);

  const countdownTimerRef = useRef<number | null>(null);
  const callTimerRef = useRef<number | null>(null);

  useEffect(() => {
    viewRef.current = view;
  }, [view]);

  useEffect(() => {
    transportRef.current = transport;
  }, [transport]);

  useEffect(() => {
    inviteCodeRef.current = inviteCode;
  }, [inviteCode]);

  useEffect(() => {
    isDrawerOpenRef.current = isDrawerOpen;
    drawerTabRef.current = drawerTab;
    if (isDrawerOpen && drawerTab === "chat") {
      setUnreadCount(0);
    }
  }, [isDrawerOpen, drawerTab]);

  const syncBackendCallStatus = useCallback(
    (
      mode: string,
      peerConnected: boolean,
      activeTransport: TransportMode,
      durationSecs: number,
      inviteActive: boolean,
      expiresIn: number
    ) => {
      invoke("sync_call_status", {
        status: {
          mode,
          peer_connected: peerConnected,
          transport: activeTransport,
          call_duration_secs: durationSecs,
          invite_code_active: inviteActive,
          expires_in_secs: expiresIn,
        },
      }).catch(() => {});
    },
    []
  );

  const stopSpeechRecognition = useCallback(() => {
    captionsOnRef.current = false;
    setCaptionsOn(false);
    if (recognitionRef.current) {
      recognitionRef.current.onresult = null;
      recognitionRef.current.onerror = null;
      recognitionRef.current.onend = null;
      try {
        recognitionRef.current.stop();
      } catch {
        // Ignore already stopped
      }
      recognitionRef.current = null;
    }
    setCaptionStatus("Captions off");
  }, []);

  const stopTimers = useCallback(() => {
    if (countdownTimerRef.current !== null) {
      window.clearInterval(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }
    if (callTimerRef.current !== null) {
      window.clearInterval(callTimerRef.current);
      callTimerRef.current = null;
    }
  }, []);

  const stopAllMediaAndPeer = useCallback(() => {
    stopSpeechRecognition();

    if (outgoingWsRef.current) {
      try {
        outgoingWsRef.current.close();
      } catch {
        // Ignore
      }
      outgoingWsRef.current = null;
    }
    pendingIceRef.current = [];

    if (loopbackRef.current) {
      loopbackRef.current.close();
      loopbackRef.current = null;
    }

    if (dataChannelRef.current) {
      const dc = dataChannelRef.current;
      dc.onopen = null;
      dc.onmessage = null;
      dc.onclose = null;
      dc.onerror = null;
      try {
        dc.close();
      } catch {
        // Ignore
      }
      dataChannelRef.current = null;
    }

    if (peerRef.current) {
      const pc = peerRef.current;
      pc.onconnectionstatechange = null;
      pc.oniceconnectionstatechange = null;
      pc.ondatachannel = null;
      pc.ontrack = null;
      pc.onicecandidate = null;
      try {
        pc.close();
      } catch {
        // Ignore
      }
      peerRef.current = null;
    }

    videoSenderRef.current = null;

    if (screenStreamRef.current) {
      screenStreamRef.current.getTracks().forEach((t) => t.stop());
      screenStreamRef.current = null;
    }

    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((t) => t.stop());
      localStreamRef.current = null;
    }

    if (remoteStreamRef.current) {
      remoteStreamRef.current.getTracks().forEach((t) => t.stop());
      remoteStreamRef.current = null;
    }

    if (localVideoRef.current) {
      localVideoRef.current.srcObject = null;
    }
    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = null;
    }
  }, [stopSpeechRecognition]);

  const addTranscriptLine = useCallback((speaker: "You" | "Peer", text: string, ts = Date.now()) => {
    const clean = text.trim();
    if (!clean) return;
    const item: TranscriptItem = {
      id: crypto.randomUUID(),
      speaker,
      text: clean,
      ts,
    };
    transcriptRef.current.push(item);
    setTranscript([...transcriptRef.current]);
    invoke("append_transcript_line", { speaker, text: clean, ts }).catch(() => {});
  }, []);

  /**
   * Instant Burn on Disconnect:
   * Zeroizes chat messages, transcripts, AI summary, and invite codes in RAM, closes
   * WebRTC/loopback/WS sessions, stops media tracks, revokes Object URLs, and resets UI.
   */
  const burnAndReset = useCallback(
    (notifyPeer: boolean, notice?: string) => {
      if (isBurningRef.current) return;
      isBurningRef.current = true;

      try {
        if (notifyPeer && dataChannelRef.current?.readyState === "open") {
          try {
            const payload: GhostChannelMessage = { type: "burn" };
            dataChannelRef.current.send(JSON.stringify(payload));
          } catch {
            // Peer already closed
          }
        }

        stopTimers();
        stopAllMediaAndPeer();

        while (objectUrlsRef.current.length > 0) {
          const url = objectUrlsRef.current.pop();
          if (url) URL.revokeObjectURL(url);
        }

        messagesRef.current.fill({ id: "", sender: "me", text: "", ts: 0 });
        messagesRef.current.length = 0;
        transcriptRef.current.fill({ id: "", speaker: "You", text: "", ts: 0 });
        transcriptRef.current.length = 0;

        setMessages([]);
        setTranscript([]);
        setAiSummary("");
        setAiError(null);
        setNoteInput("");
        setChatInput("");
        setUnreadCount(0);
        setInviteCode("");
        setGuestCodeInput("");
        setManualOfferToken("");
        setManualAnswerToken("");
        setCopiedCode(false);
        setCopiedManual(false);
        setShowManualFallback(false);
        setSecondsLeft(INVITE_TTL);
        setCallSeconds(0);
        setIsMicMuted(false);
        setIsCamOff(false);
        setIsScreenSharing(false);
        setHasRemoteVideo(false);
        setIsBusy(false);
        setTransport("none");
        setP2pStatus("Ready");
        hasConnectedRef.current = false;

        invoke("wipe_all_state").catch(() => {});

        setBurnNotice(notice ?? null);
        setView("home");
      } finally {
        isBurningRef.current = false;
      }
    },
    [stopAllMediaAndPeer, stopTimers]
  );

  const expireHostSession = useCallback(() => {
    if (viewRef.current !== "hosting") return;
    stopTimers();
    stopAllMediaAndPeer();
    invoke("wipe_all_state").catch(() => {});
    setInviteCode("");
    setManualOfferToken("");
    setManualAnswerToken("");
    setShowManualFallback(false);
    setSecondsLeft(0);
    setIsBusy(false);
    setTransport("none");
    setP2pStatus("Code expired. Ephemeral P2P listener destroyed.");
    setView("expired");
  }, [stopAllMediaAndPeer, stopTimers]);

  const enterInCall = useCallback(
    (activeTransport: TransportMode) => {
      if (hasConnectedRef.current && viewRef.current === "in-call") return;
      hasConnectedRef.current = true;

      if (countdownTimerRef.current !== null) {
        window.clearInterval(countdownTimerRef.current);
        countdownTimerRef.current = null;
      }

      if (activeTransport !== "loopback") {
        invoke("lock_and_close_discovery").catch(() => {});
      }

      setTransport(activeTransport);
      setIsBusy(false);
      setView("in-call");
      setCallSeconds(0);

      syncBackendCallStatus(
        activeTransport === "loopback" ? "loopback" : "in-call",
        true,
        activeTransport,
        0,
        false,
        0
      );

      if (callTimerRef.current === null) {
        callTimerRef.current = window.setInterval(() => {
          setCallSeconds((prev) => {
            const next = prev + 1;
            syncBackendCallStatus(
              activeTransport === "loopback" ? "loopback" : "in-call",
              true,
              activeTransport,
              next,
              false,
              0
            );
            return next;
          });
        }, 1000);
      }

      // Probe local Ollama models for the AI Notes drawer
      invoke<string[]>("list_ollama_models")
        .then((models) => {
          if (models.length > 0) {
            setOllamaModels(models);
            if (!models.includes(selectedModel)) {
              setSelectedModel(models[0]);
            }
          }
        })
        .catch(() => {});
    },
    [selectedModel, syncBackendCallStatus]
  );

  const handleIncomingChannelMessage = useCallback(
    (parsed: GhostChannelMessage) => {
      if (parsed.type === "burn") {
        burnAndReset(
          false,
          "Peer ended the session. All ephemeral messages, transcripts, and keys wiped from RAM."
        );
        return;
      }
      if (parsed.type === "chat" && parsed.text) {
        const incoming: ChatMessage = {
          id: parsed.id,
          sender: "peer",
          text: parsed.text,
          ts: parsed.ts,
        };
        messagesRef.current.push(incoming);
        setMessages([...messagesRef.current]);
        if (!isDrawerOpenRef.current || drawerTabRef.current !== "chat") {
          setUnreadCount((c) => c + 1);
        }
        return;
      }
      if (parsed.type === "caption" && parsed.text) {
        addTranscriptLine("Peer", parsed.text, parsed.ts);
      }
    },
    [addTranscriptLine, burnAndReset]
  );

  const attachDataChannel = useCallback(
    (dc: RTCDataChannel, activeTransport: TransportMode) => {
      dataChannelRef.current = dc;

      dc.onopen = () => {
        enterInCall(activeTransport);
      };

      dc.onmessage = (event) => {
        try {
          const parsed = JSON.parse(String(event.data)) as GhostChannelMessage;
          handleIncomingChannelMessage(parsed);
        } catch {
          // Ignore malformed frame
        }
      };

      dc.onclose = () => {
        if (hasConnectedRef.current) {
          burnAndReset(false, "P2P channel closed. RAM wiped cleanly.");
        }
      };
    },
    [burnAndReset, enterInCall, handleIncomingChannelMessage]
  );

  const setupPeerConnection = useCallback(
    async (activeTransport: TransportMode) => {
      stopAllMediaAndPeer();

      const localStream = await getLocalMediaStream();
      localStreamRef.current = localStream;

      const pc = new RTCPeerConnection(ICE_SERVERS);
      const remoteStream = new MediaStream();
      remoteStreamRef.current = remoteStream;

      const videoTracks = localStream.getVideoTracks();
      if (videoTracks.length > 0) {
        videoSenderRef.current = pc.addTrack(videoTracks[0], localStream);
        setIsCamOff(false);
      } else {
        const videoTx = pc.addTransceiver("video", { direction: "sendrecv" });
        videoSenderRef.current = videoTx.sender;
        setIsCamOff(true);
      }

      const audioTracks = localStream.getAudioTracks();
      if (audioTracks.length > 0) {
        pc.addTrack(audioTracks[0], localStream);
        setIsMicMuted(false);
      } else {
        pc.addTransceiver("audio", { direction: "recvonly" });
        setIsMicMuted(true);
      }

      pc.ontrack = (event) => {
        if (event.track.kind === "video") {
          setHasRemoteVideo(true);
          event.track.onended = () => setHasRemoteVideo(false);
        }
        if (event.streams && event.streams[0]) {
          event.streams[0].getTracks().forEach((track) => {
            if (!remoteStream.getTracks().some((t) => t.id === track.id)) {
              remoteStream.addTrack(track);
            }
          });
        } else {
          remoteStream.addTrack(event.track);
        }
        if (remoteVideoRef.current) {
          remoteVideoRef.current.srcObject = remoteStream;
        }
      };

      pc.onconnectionstatechange = () => {
        const state = pc.connectionState;
        if (state === "connected") {
          enterInCall(activeTransport);
        } else if (
          state === "failed" ||
          state === "closed" ||
          (state === "disconnected" && hasConnectedRef.current)
        ) {
          burnAndReset(false, "P2P connection lost. All session data wiped from RAM.");
        }
      };

      peerRef.current = pc;
      return pc;
    },
    [burnAndReset, enterInCall, stopAllMediaAndPeer]
  );

  const flushPendingIce = useCallback(async (pc: RTCPeerConnection) => {
    while (pendingIceRef.current.length > 0) {
      const candidate = pendingIceRef.current.shift();
      if (candidate) {
        await pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => {});
      }
    }
  }, []);

  // Rebind video streams whenever entering in-call view
  useEffect(() => {
    if (view === "in-call") {
      if (localVideoRef.current && localStreamRef.current) {
        localVideoRef.current.srcObject = localStreamRef.current;
      }
      if (remoteVideoRef.current && remoteStreamRef.current) {
        remoteVideoRef.current.srcObject = remoteStreamRef.current;
      }
    }
  }, [view]);

  // Core Host Flow (parameterized so both UI button & MCP `create_ephemeral_room` reuse it)
  const startHostingWithCode = useCallback(
    async (pregeneratedCode?: string) => {
      setBurnNotice(null);
      setIsBusy(true);
      setShowManualFallback(false);
      setManualOfferToken("");
      setManualAnswerToken("");
      setCopiedCode(false);
      setSecondsLeft(INVITE_TTL);
      setTransport("dht");
      setP2pStatus("Generating ephemeral keys & binding IPv6-prioritized P2P listener...");
      setView("hosting");

      try {
        let code = pregeneratedCode;
        if (!code) {
          try {
            code = await invoke<string>("generate_invite_code");
          } catch {
            code = generateBrowserFallbackCode();
          }
        }
        setInviteCode(code);

        const pc = await setupPeerConnection("dht");
        const dc = pc.createDataChannel("ghostmeet-ephemeral", { ordered: true });
        attachDataChannel(dc, "dht");

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        const completeOffer = await waitForIceGathering(pc);

        setManualOfferToken(encodeSdpToken(completeOffer));

        try {
          await invoke("start_host_session", {
            code,
            offerSdp: JSON.stringify(completeOffer),
          });
        } catch {
          setP2pStatus("Browser preview mode: use Manual SDP Fallback below (60s timer active).");
          countdownTimerRef.current = window.setInterval(() => {
            setSecondsLeft((prev) => {
              if (prev <= 1) {
                expireHostSession();
                return 0;
              }
              return prev - 1;
            });
          }, 1000);
        }

        setIsBusy(false);
      } catch (err) {
        burnAndReset(false, `Could not start invite session: ${String(err)}`);
      }
    },
    [attachDataChannel, burnAndReset, expireHostSession, setupPeerConnection]
  );

  // Mount-time listeners: beforeunload wipe, LAN mDNS/WS, DHT events, and MCP events
  useEffect(() => {
    const onBeforeUnload = () => {
      burnAndReset(true);
    };
    window.addEventListener("beforeunload", onBeforeUnload);

    invoke<McpServerInfo>("get_mcp_info")
      .then((info) => setMcpInfo(info))
      .catch(() => {});

    invoke<LocalPeerInfo>("start_lan_discovery")
      .then((info) => setLocalLanInfo(info))
      .catch(() => {});

    const unlistenMcpReady = listen<McpServerInfo>("mcp-ready", (ev) => {
      setMcpInfo(ev.payload);
    });

    const unlistenMcpCreate = listen<string>("mcp-create-room", (ev) => {
      startHostingWithCode(ev.payload).catch(() => {});
    });

    const unlistenLanFound = listen<LanPeer>("lan-peer-found", (ev) => {
      const discovered = ev.payload;
      setLanPeers((prev) => [...prev.filter((p) => p.id !== discovered.id), discovered]);
    });

    const unlistenLanRemoved = listen<string>("lan-peer-removed", (ev) => {
      setLanPeers((prev) => prev.filter((p) => p.id !== ev.payload));
    });

    const unlistenWsSignal = listen<WsSignalEvent>("ws-signal-received", async (ev) => {
      const { session_id, payload } = ev.payload;
      try {
        if (payload.type === "offer" && payload.sdp) {
          setBurnNotice(null);
          setTransport("lan");
          setP2pStatus(`Incoming LAN call from ${payload.from ?? "peer"}...`);
          const pc = await setupPeerConnection("lan");
          pc.ondatachannel = (dcEv) => attachDataChannel(dcEv.channel, "lan");
          pc.onicecandidate = (iceEv) => {
            if (iceEv.candidate) {
              invoke("send_ws_signal", {
                sessionId: session_id,
                message: JSON.stringify({ type: "ice", candidate: iceEv.candidate.toJSON() }),
              }).catch(() => {});
            }
          };

          await pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
          await flushPendingIce(pc);

          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);

          await invoke("send_ws_signal", {
            sessionId: session_id,
            message: JSON.stringify({ type: "answer", sdp: answer }),
          });
        } else if (payload.type === "ice" && payload.candidate) {
          const pc = peerRef.current;
          if (pc && pc.remoteDescription) {
            await pc.addIceCandidate(new RTCIceCandidate(payload.candidate));
          } else {
            pendingIceRef.current.push(payload.candidate);
          }
        }
      } catch (err) {
        setP2pStatus(`LAN signaling error: ${String(err)}`);
      }
    });

    const unlistenTick = listen<number>("invite-tick", (ev) => {
      if (viewRef.current === "hosting") {
        setSecondsLeft(ev.payload);
      }
    });

    const unlistenExpired = listen<string>("invite-expired", () => {
      if (viewRef.current === "hosting") {
        expireHostSession();
      } else if (viewRef.current === "joining") {
        setIsBusy(false);
        setP2pStatus("Code expired or unreachable. Try Manual SDP Fallback.");
      }
    });

    const unlistenStatus = listen<string>("p2p-status", (ev) => {
      setP2pStatus(ev.payload);
    });

    const unlistenOffer = listen<SignalPayload>("ghost-offer-received", async (ev) => {
      if (viewRef.current !== "joining") return;
      try {
        setP2pStatus("Host located! Completing direct DTLS-SRTP handshake...");
        const pc = await setupPeerConnection("dht");
        pc.ondatachannel = (dcEv) => attachDataChannel(dcEv.channel, "dht");

        const offer = JSON.parse(ev.payload.sdp) as RTCSessionDescriptionInit;
        await pc.setRemoteDescription(new RTCSessionDescription(offer));

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        const completeAnswer = await waitForIceGathering(pc);

        setManualAnswerToken(encodeSdpToken(completeAnswer));
        await invoke("publish_guest_answer", {
          answerSdp: JSON.stringify(completeAnswer),
        });
      } catch (err) {
        setIsBusy(false);
        setP2pStatus(`Handshake failed: ${String(err)}`);
      }
    });

    const unlistenAnswer = listen<SignalPayload>("ghost-answer-received", async (ev) => {
      if (viewRef.current !== "hosting") return;
      if (normalizeInviteToken(ev.payload.code) !== normalizeInviteToken(inviteCodeRef.current)) {
        return;
      }
      const pc = peerRef.current;
      if (!pc) return;

      try {
        const answer = JSON.parse(ev.payload.sdp) as RTCSessionDescriptionInit;
        await pc.setRemoteDescription(new RTCSessionDescription(answer));
        setP2pStatus("Establishing direct P2P media stream...");
      } catch (err) {
        setP2pStatus(`Failed to apply peer answer: ${String(err)}`);
      }
    });

    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      unlistenMcpReady.then((fn) => fn());
      unlistenMcpCreate.then((fn) => fn());
      unlistenLanFound.then((fn) => fn());
      unlistenLanRemoved.then((fn) => fn());
      unlistenWsSignal.then((fn) => fn());
      unlistenTick.then((fn) => fn());
      unlistenExpired.then((fn) => fn());
      unlistenStatus.then((fn) => fn());
      unlistenOffer.then((fn) => fn());
      unlistenAnswer.then((fn) => fn());
      stopTimers();
      stopAllMediaAndPeer();
      invoke("wipe_all_state").catch(() => {});
    };
  }, [
    attachDataChannel,
    burnAndReset,
    expireHostSession,
    flushPendingIce,
    setupPeerConnection,
    startHostingWithCode,
    stopAllMediaAndPeer,
    stopTimers,
  ]);

  // --- 1-Click Offline LAN Connect (mDNS + Local WebSocket) ---
  const handleConnectLanPeer = async (peer: LanPeer) => {
    try {
      setBurnNotice(null);
      setTransport("lan");
      setP2pStatus(`Connecting to ${peer.name} on local Wi-Fi...`);
      const ws = new WebSocket(peer.ws_url);
      const pc = await setupPeerConnection("lan");
      const dc = pc.createDataChannel("ghostmeet-ephemeral", { ordered: true });
      attachDataChannel(dc, "lan");
      outgoingWsRef.current = ws;

      pc.onicecandidate = (iceEv) => {
        if (iceEv.candidate && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "ice", candidate: iceEv.candidate.toJSON() }));
        }
      };

      ws.onopen = async () => {
        try {
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          ws.send(
            JSON.stringify({
              type: "offer",
              sdp: offer,
              from: localLanInfo?.name ?? "GhostPeer",
            })
          );
        } catch (err) {
          setP2pStatus(`LAN offer failed: ${String(err)}`);
        }
      };

      ws.onmessage = async (msgEv) => {
        try {
          const msg = JSON.parse(msgEv.data);
          if (msg.type === "answer" && msg.sdp) {
            await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
            await flushPendingIce(pc);
          } else if (msg.type === "ice" && msg.candidate) {
            if (pc.remoteDescription) {
              await pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
            } else {
              pendingIceRef.current.push(msg.candidate);
            }
          }
        } catch (err) {
          setP2pStatus(`LAN WS error: ${String(err)}`);
        }
      };

      ws.onerror = () => {
        setP2pStatus(`Could not reach ${peer.name} at ${peer.ws_url}`);
      };
    } catch (err) {
      setP2pStatus(`LAN connect failed: ${String(err)}`);
    }
  };

  // --- 1-Click Solo Loopback Test ---
  const handleStartSoloLoopback = async () => {
    try {
      setBurnNotice(null);
      stopAllMediaAndPeer();

      const localStream = await getLocalMediaStream();
      localStreamRef.current = localStream;
      setIsCamOff(localStream.getVideoTracks().length === 0);
      setIsMicMuted(localStream.getAudioTracks().length === 0);

      const session = await createSoloLoopback(
        localStream,
        (remStream, remoteHasVideo) => {
          remoteStreamRef.current = remStream;
          setHasRemoteVideo(remoteHasVideo);
          if (remoteVideoRef.current) {
            remoteVideoRef.current.srcObject = remStream;
          }
        },
        handleIncomingChannelMessage,
        () => enterInCall("loopback")
      );

      loopbackRef.current = session;
      dataChannelRef.current = session.dcA;
      videoSenderRef.current = session.videoSender;
      remoteStreamRef.current = session.remoteStream;
      enterInCall("loopback");
    } catch (err) {
      burnAndReset(false, `Loopback test failed: ${String(err)}`);
    }
  };

  // --- Clipboard & Manual Fallback Handlers ---
  const handleCopyCode = async () => {
    if (!inviteCode) return;
    try {
      await navigator.clipboard.writeText(inviteCode);
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleCopyManualToken = async (value: string) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedManual(true);
      window.setTimeout(() => setCopiedManual(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleHostApplyManualAnswer = async () => {
    const pc = peerRef.current;
    if (!pc || !manualAnswerToken.trim()) return;
    try {
      const answer = decodeSdpToken(manualAnswerToken);
      await pc.setRemoteDescription(new RTCSessionDescription(answer));
      await invoke("lock_and_close_discovery").catch(() => {});
      setTransport("manual");
      setP2pStatus("Manual answer applied! Locking code & connecting P2P...");
    } catch (err) {
      setP2pStatus(`Invalid manual answer token: ${String(err)}`);
    }
  };

  const handleOpenJoinScreen = () => {
    setBurnNotice(null);
    setGuestCodeInput("");
    setManualOfferToken("");
    setManualAnswerToken("");
    setShowManualFallback(false);
    setIsBusy(false);
    setP2pStatus("Paste the 1-minute code (ghostmeet://GM-XXXX-XXXX) shared by your peer.");
    setView("joining");
  };

  const handleJoinWithCode = async (e: FormEvent) => {
    e.preventDefault();
    const cleaned = guestCodeInput.trim();
    if (!cleaned) {
      setP2pStatus("Please enter an invite code.");
      return;
    }

    setIsBusy(true);
    setTransport("dht");
    setP2pStatus(`Locating peer via decentralized P2P network...`);
    syncBackendCallStatus("joining", false, "dht", 0, false, 0);

    try {
      await invoke("join_with_code", { code: cleaned });
    } catch (err) {
      setIsBusy(false);
      setP2pStatus(`Automatic P2P unavailable (${String(err)}). Use Manual SDP Fallback below.`);
      setShowManualFallback(true);
    }
  };

  const handleGuestManualOffer = async () => {
    if (!manualOfferToken.trim()) {
      setP2pStatus("Paste the host's manual SDP offer first.");
      return;
    }
    try {
      setIsBusy(true);
      setTransport("manual");
      setP2pStatus("Generating manual WebRTC answer...");
      const pc = await setupPeerConnection("manual");
      pc.ondatachannel = (ev) => attachDataChannel(ev.channel, "manual");

      const offer = decodeSdpToken(manualOfferToken);
      await pc.setRemoteDescription(new RTCSessionDescription(offer));

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      const completeAnswer = await waitForIceGathering(pc);

      setManualAnswerToken(encodeSdpToken(completeAnswer));
      setP2pStatus("Answer generated! Send it back to the host to connect.");
      setIsBusy(false);
    } catch (err) {
      setIsBusy(false);
      setP2pStatus(`Invalid host offer token: ${String(err)}`);
    }
  };

  // --- In-Call Media, Captions, Chat, and Local Ollama AI ---
  const toggleMic = () => {
    const tracks = localStreamRef.current?.getAudioTracks() ?? [];
    if (tracks.length === 0) return;
    const nextMuted = !isMicMuted;
    tracks.forEach((t) => {
      t.enabled = !nextMuted;
    });
    setIsMicMuted(nextMuted);
  };

  const toggleCamera = () => {
    const tracks = localStreamRef.current?.getVideoTracks() ?? [];
    if (tracks.length === 0) return;
    const nextOff = !isCamOff;
    tracks.forEach((t) => {
      t.enabled = !nextOff;
    });
    setIsCamOff(nextOff);
  };

  const stopScreenShare = useCallback(async () => {
    if (screenStreamRef.current) {
      screenStreamRef.current.getTracks().forEach((t) => t.stop());
      screenStreamRef.current = null;
    }
    const camTrack = localStreamRef.current?.getVideoTracks()[0] ?? null;
    if (videoSenderRef.current) {
      await videoSenderRef.current.replaceTrack(camTrack).catch(() => {});
    }
    if (localVideoRef.current && localStreamRef.current) {
      localVideoRef.current.srcObject = localStreamRef.current;
    }
    setIsScreenSharing(false);
  }, []);

  const toggleScreenShare = async () => {
    if (isScreenSharing) {
      await stopScreenShare();
      return;
    }
    if (!navigator.mediaDevices?.getDisplayMedia || !videoSenderRef.current) return;

    try {
      const displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: false,
      });
      const screenTrack = displayStream.getVideoTracks()[0];
      if (!screenTrack) return;

      screenStreamRef.current = displayStream;
      await videoSenderRef.current.replaceTrack(screenTrack);
      if (localVideoRef.current) {
        localVideoRef.current.srcObject = displayStream;
      }
      setIsScreenSharing(true);
      screenTrack.onended = () => {
        stopScreenShare().catch(() => {});
      };
    } catch {
      // Cancelled screen picker
    }
  };

  const toggleCaptions = () => {
    if (captionsOn) {
      stopSpeechRecognition();
      return;
    }

    const win = window as unknown as Record<string, unknown>;
    const SpeechCtor = (win.SpeechRecognition || win.webkitSpeechRecognition) as
      | (new () => SpeechRecognitionLike)
      | undefined;

    if (!SpeechCtor) {
      setCaptionStatus("Speech API unavailable in this WebView — type manual notes below.");
      setIsDrawerOpen(true);
      setDrawerTab("notes");
      return;
    }

    const recognition = new SpeechCtor();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = "en-US";

    recognition.onresult = (ev) => {
      for (let i = ev.resultIndex; i < ev.results.length; i += 1) {
        const res = ev.results[i];
        const text = res[0]?.transcript?.trim() ?? "";
        if (res.isFinal && text) {
          const ts = Date.now();
          addTranscriptLine("You", text, ts);
          if (dataChannelRef.current?.readyState === "open") {
            const wireMsg: GhostChannelMessage = { type: "caption", text, ts };
            dataChannelRef.current.send(JSON.stringify(wireMsg));
          }
        }
      }
    };

    recognition.onerror = () => {
      setCaptionStatus("Speech capture paused (check mic permission).");
    };

    recognition.onend = () => {
      if (captionsOnRef.current) {
        try {
          recognition.start();
        } catch {
          captionsOnRef.current = false;
          setCaptionsOn(false);
          setCaptionStatus("Captions stopped");
        }
      }
    };

    try {
      recognition.start();
      recognitionRef.current = recognition;
      captionsOnRef.current = true;
      setCaptionsOn(true);
      setCaptionStatus("Listening (RAM-only captions active)");
    } catch {
      setCaptionStatus("Could not start SpeechRecognition.");
    }
  };

  const handleSendChat = (e: FormEvent) => {
    e.preventDefault();
    const text = chatInput.trim();
    if (!text) return;
    const dc = dataChannelRef.current;
    if (!dc || dc.readyState !== "open") return;

    const msgId = crypto.randomUUID();
    const ts = Date.now();
    const wireMsg: GhostChannelMessage = { type: "chat", id: msgId, text, ts };
    dc.send(JSON.stringify(wireMsg));

    const localEntry: ChatMessage = { id: msgId, sender: "me", text, ts };
    messagesRef.current.push(localEntry);
    setMessages([...messagesRef.current]);
    setChatInput("");
  };

  const handleAddManualNote = (e: FormEvent) => {
    e.preventDefault();
    if (!noteInput.trim()) return;
    const ts = Date.now();
    addTranscriptLine("You", noteInput.trim(), ts);
    if (dataChannelRef.current?.readyState === "open") {
      const wireMsg: GhostChannelMessage = {
        type: "caption",
        text: noteInput.trim(),
        ts,
      };
      dataChannelRef.current.send(JSON.stringify(wireMsg));
    }
    setNoteInput("");
  };

  const handleSummarizeOllama = async () => {
    setAiError(null);
    const formatted = transcriptRef.current
      .map((item) => `[${item.speaker}] ${item.text}`)
      .join("\n");

    if (!formatted.trim()) {
      setAiError("Transcript is empty. Turn on Live Captions or add notes first.");
      return;
    }

    setIsSummarizing(true);
    try {
      const summary = await invoke<string>("summarize_with_ollama", {
        model: selectedModel,
        transcriptOverride: formatted,
      });
      setAiSummary(summary);
    } catch (err) {
      setAiError(String(err));
    } finally {
      setIsSummarizing(false);
    }
  };

  const handleSaveMarkdownBeforeWipe = () => {
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const linesText = transcriptRef.current
      .map((t) => `- **${t.speaker}** (${new Date(t.ts).toLocaleTimeString()}): ${t.text}`)
      .join("\n");

    const markdown = [
      "# GhostMeet Ephemeral Session Notes",
      `- Exported: ${new Date().toISOString()}`,
      `- Mode: ${transportRef.current.toUpperCase()}`,
      "",
      "## AI Summary (Local Ollama)",
      aiSummary.trim() || "_No AI summary generated._",
      "",
      "## Transcript",
      linesText || "_No transcript lines captured._",
      "",
    ].join("\n");

    const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    objectUrlsRef.current.push(url);

    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `ghostmeet-notes-${timestamp}.md`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);

    window.setTimeout(() => {
      URL.revokeObjectURL(url);
      objectUrlsRef.current = objectUrlsRef.current.filter((u) => u !== url);
    }, 1000);
  };

  const mcpConfigSnippet = JSON.stringify(
    {
      mcpServers: {
        ghostmeet: {
          url: mcpInfo.sse_endpoint,
        },
      },
    },
    null,
    2
  );

  const countdownSeverity =
    secondsLeft <= 10 ? "critical" : secondsLeft <= 20 ? "warning" : "normal";
  const ringOffset = RING_CIRCUMFERENCE * (1 - Math.max(0, secondsLeft) / INVITE_TTL);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-dot" />
          <span className="brand-name">GhostMeet</span>
        </div>

        <div className="topbar-right">
          <button
            type="button"
            className={`mcp-badge ${mcpInfo.running ? "online" : ""}`}
            onClick={() => setShowMcpModal((v) => !v)}
            title="View embedded Model Context Protocol (MCP) setup"
          >
            MCP :{mcpInfo.port} {mcpInfo.running ? "• Ready" : ""}
          </button>

          {view === "hosting" && (
            <span className={`countdown-badge ${countdownSeverity}`}>
              Expires in {formatTimer(secondsLeft)}
            </span>
          )}

          {view === "in-call" && (
            <span className="live-badge">
              {transport === "loopback" ? "Solo Loopback" : "DTLS-SRTP P2P"} •{" "}
              {formatTimer(callSeconds)}
            </span>
          )}

          <span className="security-badge">RAM-Only • Zero Server</span>

          {view === "in-call" && (
            <button
              className="btn-burn"
              onClick={() =>
                burnAndReset(true, "Session ended & wiped. No trace remains in RAM or disk.")
              }
            >
              End &amp; Wipe
            </button>
          )}
        </div>
      </header>

      {/* MCP Setup Popover */}
      {showMcpModal && (
        <div className="mcp-backdrop" onClick={() => setShowMcpModal(false)}>
          <div className="mcp-modal" onClick={(e) => e.stopPropagation()}>
            <div className="mcp-modal-header">
              <h3>Embedded MCP Server (100% Local)</h3>
              <button className="btn-ghost" onClick={() => setShowMcpModal(false)}>
                Close
              </button>
            </div>
            <p className="muted">
              Connect Claude Desktop, Cursor, or Windsurf to GhostMeet on{" "}
              <code>{mcpInfo.sse_endpoint}</code> (or Streamable HTTP{" "}
              <code>{mcpInfo.http_endpoint}</code>, or CLI flag <code>--mcp-stdio</code>).
            </p>
            <div className="mcp-tools-list">
              <span>create_ephemeral_room</span>
              <span>get_call_status</span>
              <span>get_ephemeral_notes</span>
            </div>
            <pre className="mcp-snippet">{mcpConfigSnippet}</pre>
            <div className="panel-footer">
              <button
                className="btn-primary"
                onClick={() => {
                  navigator.clipboard.writeText(mcpConfigSnippet).catch(() => {});
                  setCopiedMcpConfig(true);
                  window.setTimeout(() => setCopiedMcpConfig(false), 1600);
                }}
              >
                {copiedMcpConfig ? "Copied JSON!" : "Copy MCP Config"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* HOME SCREEN */}
      {view === "home" && (
        <main className="center-stage">
          <div className="hero">
            <h1>Zero-trace P2P video, MCP &amp; local AI.</h1>
            <p className="subtitle">
              100% serverless WebRTC with 60-second ephemeral invites, offline LAN discovery,
              built-in MCP agent tools, and on-device Ollama summaries.
            </p>
            {burnNotice && <div className="burn-banner">{burnNotice}</div>}

            <div className="home-actions">
              <button className="action-card primary" onClick={() => startHostingWithCode()}>
                <span className="action-title">Generate 1-Min Invite Code</span>
                <span className="action-desc">
                  Create a single-use encrypted token that self-destructs in 60 seconds.
                </span>
              </button>

              <button className="action-card" onClick={handleOpenJoinScreen}>
                <span className="action-title">Enter Invite Code</span>
                <span className="action-desc">
                  Join a host directly over decentralized DHT + hole-punching.
                </span>
              </button>

              <button className="action-card loopback" onClick={handleStartSoloLoopback}>
                <span className="action-title">Test Solo Loopback</span>
                <span className="action-desc">
                  Verify HD video, mic, chat, captions, and Ollama AI notes in 1 click.
                </span>
              </button>
            </div>

            <section className="lan-card">
              <div className="lan-header">
                <div>
                  <h3>Offline LAN Discovery (Same Wi-Fi)</h3>
                  <p className="muted">
                    Zero-internet mDNS + WebSocket signaling — click Connect with zero copy-paste.
                  </p>
                </div>
                {localLanInfo && (
                  <span className="lan-self">
                    {localLanInfo.name} ({localLanInfo.ip}:{localLanInfo.ws_port})
                  </span>
                )}
              </div>

              {lanPeers.length === 0 ? (
                <p className="lan-empty">Scanning local Wi-Fi for nearby GhostMeet peers...</p>
              ) : (
                <ul className="lan-list">
                  {lanPeers.map((peer) => (
                    <li key={peer.id} className="lan-item">
                      <div>
                        <strong>{peer.name}</strong>
                        <span className="lan-addr">
                          {peer.ip}:{peer.ws_port}
                        </span>
                      </div>
                      <button
                        className="btn-primary"
                        onClick={() => handleConnectLanPeer(peer)}
                      >
                        Connect
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </main>
      )}

      {/* HOST WAITING SCREEN WITH 60-SECOND COUNTDOWN RING */}
      {view === "hosting" && (
        <main className="center-stage">
          <div className="panel">
            <div className="panel-header">
              <div>
                <h2>Ephemeral Invite Ready</h2>
                <p className="muted">
                  Share this single-use token. Listener locks immediately once your peer joins.
                </p>
              </div>

              <div className={`countdown-ring ${countdownSeverity}`}>
                <svg viewBox="0 0 88 88" className="ring-svg">
                  <circle className="ring-track" cx="44" cy="44" r={RING_RADIUS} />
                  <circle
                    className="ring-progress"
                    cx="44"
                    cy="44"
                    r={RING_RADIUS}
                    strokeDasharray={RING_CIRCUMFERENCE}
                    strokeDashoffset={ringOffset}
                  />
                </svg>
                <span className="ring-text">{formatTimer(secondsLeft)}</span>
              </div>
            </div>

            <div className="code-box">
              <span className="invite-code">{inviteCode || "ghostmeet://GM-....-...."}</span>
              <button className="btn-primary" onClick={handleCopyCode} disabled={!inviteCode}>
                {copiedCode ? "Copied!" : "Copy Code"}
              </button>
            </div>

            <p className="status-line">{p2pStatus}</p>

            <details
              className="fallback-box"
              open={showManualFallback}
              onToggle={(e) => setShowManualFallback((e.target as HTMLDetailsElement).open)}
            >
              <summary>Strict NAT? Manual SDP Fallback</summary>
              <div className="fallback-body">
                <label>1. Copy your Offer SDP &amp; send to peer:</label>
                <div className="inline-row">
                  <textarea readOnly value={manualOfferToken} placeholder="Generating offer..." />
                  <button
                    className="btn-secondary"
                    onClick={() => handleCopyManualToken(manualOfferToken)}
                    disabled={!manualOfferToken}
                  >
                    {copiedManual ? "Copied" : "Copy Offer"}
                  </button>
                </div>

                <label>2. Paste Guest&apos;s Answer SDP:</label>
                <textarea
                  value={manualAnswerToken}
                  onChange={(e) => setManualAnswerToken(e.target.value)}
                  placeholder="Paste answer token from guest..."
                />
                <button
                  className="btn-primary"
                  onClick={handleHostApplyManualAnswer}
                  disabled={!manualAnswerToken.trim()}
                >
                  Complete Handshake
                </button>
              </div>
            </details>

            <div className="panel-footer">
              <button
                className="btn-ghost"
                onClick={() => burnAndReset(false, "Invite destroyed and wiped from RAM.")}
              >
                Cancel &amp; Destroy Code
              </button>
            </div>
          </div>
        </main>
      )}

      {/* CODE EXPIRED SCREEN */}
      {view === "expired" && (
        <main className="center-stage">
          <div className="panel expired-panel">
            <span className="expired-tag">00:00 • CODE EXPIRED</span>
            <h2>Code Expired</h2>
            <p className="muted">
              No peer completed the handshake within 60 seconds. The temporary P2P listener
              has been destroyed and the invite token is permanently purged from RAM.
            </p>
            <div className="panel-actions">
              <button className="btn-primary" onClick={() => startHostingWithCode()}>
                Generate New 1-Min Code
              </button>
              <button className="btn-ghost" onClick={() => burnAndReset(false)}>
                Back to Home
              </button>
            </div>
          </div>
        </main>
      )}

      {/* GUEST JOIN SCREEN */}
      {view === "joining" && (
        <main className="center-stage">
          <div className="panel">
            <h2>Enter Invite Code</h2>
            <p className="muted">
              Paste the 60-second token from the host to start a direct DTLS-SRTP WebRTC call.
            </p>

            <form className="join-form" onSubmit={handleJoinWithCode}>
              <input
                type="text"
                className="code-input"
                value={guestCodeInput}
                onChange={(e) => setGuestCodeInput(e.target.value)}
                placeholder="ghostmeet://GM-8492-X7K9"
                autoFocus
                disabled={isBusy}
              />
              <button className="btn-primary" type="submit" disabled={isBusy}>
                {isBusy ? "Connecting..." : "Join with Code"}
              </button>
            </form>

            <p className="status-line">{p2pStatus}</p>

            <details
              className="fallback-box"
              open={showManualFallback}
              onToggle={(e) => setShowManualFallback((e.target as HTMLDetailsElement).open)}
            >
              <summary>Strict NAT? Manual SDP Fallback</summary>
              <div className="fallback-body">
                <label>1. Paste Host&apos;s Offer SDP:</label>
                <textarea
                  value={manualOfferToken}
                  onChange={(e) => setManualOfferToken(e.target.value)}
                  placeholder="Paste offer token from host..."
                />
                <button
                  className="btn-primary"
                  type="button"
                  onClick={handleGuestManualOffer}
                  disabled={!manualOfferToken.trim() || isBusy}
                >
                  Generate Answer Token
                </button>

                {manualAnswerToken && (
                  <>
                    <label>2. Copy Answer SDP &amp; send back to Host:</label>
                    <div className="inline-row">
                      <textarea readOnly value={manualAnswerToken} />
                      <button
                        className="btn-secondary"
                        type="button"
                        onClick={() => handleCopyManualToken(manualAnswerToken)}
                      >
                        {copiedManual ? "Copied" : "Copy Answer"}
                      </button>
                    </div>
                  </>
                )}
              </div>
            </details>

            <div className="panel-footer">
              <button className="btn-ghost" onClick={() => burnAndReset(false)}>
                Back to Home
              </button>
            </div>
          </div>
        </main>
      )}

      {/* IN-CALL SCREEN */}
      {view === "in-call" && (
        <main className="call-layout">
          <div className="call-stage">
            <div className="video-surface">
              <video ref={remoteVideoRef} className="remote-video" autoPlay playsInline />
              {!hasRemoteVideo && (
                <div className="video-placeholder">
                  <span>
                    {transport === "loopback"
                      ? "Loopback Active (No camera detected — audio/chat/AI ready)"
                      : "Peer connected (Audio / Data only)"}
                  </span>
                </div>
              )}

              <div className="pip-container">
                <video ref={localVideoRef} className="local-video" autoPlay playsInline muted />
                <span className="pip-label">
                  {isScreenSharing ? "Screen Share" : isCamOff ? "Camera Off" : "You"}
                </span>
              </div>
            </div>

            <div className="control-dock">
              <button className={`dock-btn ${isMicMuted ? "off" : ""}`} onClick={toggleMic}>
                {isMicMuted ? "Mic Off" : "Mic On"}
              </button>

              <button className={`dock-btn ${isCamOff ? "off" : ""}`} onClick={toggleCamera}>
                {isCamOff ? "Camera Off" : "Camera On"}
              </button>

              <button
                className={`dock-btn ${isScreenSharing ? "active" : ""}`}
                onClick={toggleScreenShare}
              >
                {isScreenSharing ? "Stop Share" : "Share Screen"}
              </button>

              <button
                className={`dock-btn ${captionsOn ? "active" : ""}`}
                onClick={toggleCaptions}
              >
                {captionsOn ? "Captions On" : "Captions"}
              </button>

              <button
                className={`dock-btn ${isDrawerOpen && drawerTab === "chat" ? "active" : ""}`}
                onClick={() => {
                  if (isDrawerOpen && drawerTab === "chat") {
                    setIsDrawerOpen(false);
                  } else {
                    setDrawerTab("chat");
                    setIsDrawerOpen(true);
                  }
                }}
              >
                Chat {unreadCount > 0 ? `(${unreadCount})` : ""}
              </button>

              <button
                className={`dock-btn ${isDrawerOpen && drawerTab === "notes" ? "active" : ""}`}
                onClick={() => {
                  if (isDrawerOpen && drawerTab === "notes") {
                    setIsDrawerOpen(false);
                  } else {
                    setDrawerTab("notes");
                    setIsDrawerOpen(true);
                  }
                }}
              >
                AI Notes
              </button>

              <button
                className="btn-burn"
                onClick={() =>
                  burnAndReset(true, "Session ended & wiped. No trace remains in RAM or disk.")
                }
              >
                End &amp; Wipe
              </button>
            </div>
          </div>

          {isDrawerOpen && (
            <aside className="side-drawer">
              <div className="drawer-tabs">
                <button
                  className={`tab-btn ${drawerTab === "chat" ? "active" : ""}`}
                  onClick={() => setDrawerTab("chat")}
                >
                  Ephemeral Chat
                </button>
                <button
                  className={`tab-btn ${drawerTab === "notes" ? "active" : ""}`}
                  onClick={() => setDrawerTab("notes")}
                >
                  AI Notes (Ollama)
                </button>
              </div>

              {drawerTab === "chat" ? (
                <>
                  <div className="drawer-subhead">
                    <span className="ram-pill">RAM-Only • Zero Disk</span>
                  </div>
                  <div className="chat-messages">
                    {messages.length === 0 ? (
                      <p className="chat-empty">
                        Messages travel directly over encrypted WebRTC DataChannel and vanish
                        when this call ends.
                      </p>
                    ) : (
                      messages.map((msg) => (
                        <div key={msg.id} className={`chat-bubble ${msg.sender}`}>
                          <p>{msg.text}</p>
                          <span className="chat-time">
                            {new Date(msg.ts).toLocaleTimeString([], {
                              hour: "2-digit",
                              minute: "2-digit",
                            })}
                          </span>
                        </div>
                      ))
                    )}
                  </div>
                  <form className="chat-input-row" onSubmit={handleSendChat}>
                    <input
                      type="text"
                      value={chatInput}
                      onChange={(e) => setChatInput(e.target.value)}
                      placeholder="Type ephemeral message..."
                    />
                    <button className="btn-primary" type="submit">
                      Send
                    </button>
                  </form>
                </>
              ) : (
                <div className="notes-pane">
                  <div className="notes-controls">
                    <label>Local Ollama Model (`localhost:11434`):</label>
                    <div className="inline-row">
                      <select
                        className="model-select"
                        value={selectedModel}
                        onChange={(e) => setSelectedModel(e.target.value)}
                      >
                        {ollamaModels.map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => {
                          invoke<string[]>("list_ollama_models")
                            .then((models) => {
                              if (models.length > 0) setOllamaModels(models);
                            })
                            .catch(() => {});
                        }}
                      >
                        Refresh
                      </button>
                    </div>
                    <p className="caption-hint">{captionStatus}</p>
                  </div>

                  <div className="transcript-list">
                    {transcript.length === 0 ? (
                      <p className="chat-empty">
                        Enable Captions or add manual notes below. All transcript lines stay
                        strictly in RAM.
                      </p>
                    ) : (
                      transcript.map((item) => (
                        <div key={item.id} className="transcript-line">
                          <strong>{item.speaker}:</strong> <span>{item.text}</span>
                        </div>
                      ))
                    )}
                  </div>

                  <form className="note-input-row" onSubmit={handleAddManualNote}>
                    <input
                      type="text"
                      value={noteInput}
                      onChange={(e) => setNoteInput(e.target.value)}
                      placeholder="Add RAM-only meeting note..."
                    />
                    <button className="btn-secondary" type="submit">
                      Add
                    </button>
                  </form>

                  <div className="ollama-actions">
                    <button
                      type="button"
                      className="btn-primary"
                      onClick={handleSummarizeOllama}
                      disabled={isSummarizing}
                    >
                      {isSummarizing ? "Summarizing..." : "AI Summarize (Local Ollama)"}
                    </button>
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={handleSaveMarkdownBeforeWipe}
                      disabled={transcript.length === 0 && !aiSummary}
                    >
                      Save .md Before Wipe
                    </button>
                  </div>

                  {aiError && <p className="ai-error">{aiError}</p>}

                  {aiSummary && <pre className="ai-summary-box">{aiSummary}</pre>}
                </div>
              )}
            </aside>
          )}
        </main>
      )}
    </div>
  );
}
