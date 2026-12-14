import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  ArrowLeft,
  ArrowRight,
  Captions,
  Check,
  ChevronDown,
  Copy,
  Cpu,
  Download,
  Flame,
  Ghost,
  KeyRound,
  MessageSquarePlus,
  Mic,
  MicOff,
  MonitorUp,
  Phone,
  PhoneIncoming,
  PhoneOff,
  Plus,
  RefreshCw,
  Repeat,
  Send,
  ShieldCheck,
  Sparkles,
  User,
  UserPlus,
  Users,
  Video,
  VideoOff,
  Wifi,
  X,
} from "lucide-react";
import { VideoTile } from "./components/VideoTile";
import {
  CallMode,
  ChatMessage,
  GhostChannelMessage,
  ICE_SERVERS,
  InviteOptions,
  LoopbackSession,
  PeerSummary,
  TranscriptItem,
  createSoloLoopback,
  decodeSdpToken,
  encodeSdpToken,
  getAudioOnlyStream,
  getLocalMediaStream,
  waitForIceGathering,
} from "./webrtc";

type ViewMode = "home" | "joining" | "chat";
type TransportMode = "none" | "dht" | "lan" | "loopback" | "manual";
type InviteTab = "code" | "lan" | "manual";

interface SignalPayload {
  code: string;
  sdp: string;
}

interface IceSignalPayload {
  code: string;
  candidates: string;
}

interface IncomingLanInvite {
  invite_id: string;
  from_peer_id: string;
  from_name: string;
  room_name: string;
  is_group: boolean;
  offer_sdp: string;
}

interface LanInviteAcceptedEvent {
  invite_id: string;
  from_name: string;
  answer_sdp: string;
}

interface LanInviteDeclinedEvent {
  invite_id: string;
  from_name: string;
}

interface LanInviteIceEvent {
  invite_id: string;
  candidate_json: string;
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

interface PeerLink {
  id: string;
  peerId: string | null;
  name: string;
  pc: RTCPeerConnection;
  dc: RTCDataChannel | null;
  remoteStream: MediaStream;
  videoSender: RTCRtpSender | null;
  audioSender: RTCRtpSender | null;
  callMode: CallMode;
  hasVideo: boolean;
  makingOffer: boolean;
  polite: boolean;
  transport: TransportMode;
  pendingIce: RTCIceCandidateInit[];
  ws: WebSocket | null;
  hasOpened: boolean;
  disconnectTimer: number | null;
}

interface PendingInvite {
  link: PeerLink;
  code: string;
  ttlSecs: number;
  options: InviteOptions;
  answered: boolean;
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

const DEFAULT_INVITE_OPTIONS: InviteOptions = {
  ttlSecs: 60,
  entryMode: "chat",
  allowPeerInvite: true,
};

const RING_RADIUS = 36;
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
  const localPeerIdRef = useRef<string>(crypto.randomUUID());
  const [displayName, setDisplayName] = useState(
    () => `Ghost-${Math.floor(1000 + Math.random() * 9000)}`
  );

  const [view, setView] = useState<ViewMode>("home");
  const [transport, setTransport] = useState<TransportMode>("none");
  const [burnNotice, setBurnNotice] = useState<string | null>(null);

  // Room & Group state (RAM-only)
  const [roomName, setRoomName] = useState("Ephemeral Chat");
  const [isGroup, setIsGroup] = useState(false);
  const [isHost, setIsHost] = useState(true);
  const [allowPeerInvite, setAllowPeerInvite] = useState(true);
  const [showGroupSetup, setShowGroupSetup] = useState(false);
  const [groupNameInput, setGroupNameInput] = useState("");
  const [peerSummaries, setPeerSummaries] = useState<PeerSummary[]>([]);

  // Invite modal + options state (RAM-only)
  const [showInviteModal, setShowInviteModal] = useState(false);
  const [inviteTab, setInviteTab] = useState<InviteTab>("code");
  const [inviteOptions, setInviteOptions] = useState<InviteOptions>(DEFAULT_INVITE_OPTIONS);
  const [inviteCode, setInviteCode] = useState("");
  const [secondsLeft, setSecondsLeft] = useState(60);
  const [inviteTotalSecs, setInviteTotalSecs] = useState(60);
  const [inviteExpired, setInviteExpired] = useState(false);
  const [inviteStatus, setInviteStatus] = useState("Ready");
  const [copiedCode, setCopiedCode] = useState(false);

  // Join screen state (RAM-only)
  const [guestCodeInput, setGuestCodeInput] = useState("");
  const [joinStatus, setJoinStatus] = useState("Ready");
  const [isBusy, setIsBusy] = useState(false);

  // Manual SDP fallback state (RAM-only)
  const [showManualFallback, setShowManualFallback] = useState(false);
  const [manualOfferToken, setManualOfferToken] = useState("");
  const [manualAnswerToken, setManualAnswerToken] = useState("");
  const [copiedManual, setCopiedManual] = useState(false);

  // Offline LAN discovery state (RAM-only)
  const [localLanInfo, setLocalLanInfo] = useState<LocalPeerInfo | null>(null);
  const [lanPeers, setLanPeers] = useState<LanPeer[]>([]);

  // MCP Info modal state
  const [mcpInfo, setMcpInfo] = useState<McpServerInfo>({
    running: false,
    port: 43110,
    http_endpoint: "http://127.0.0.1:43110/mcp",
    sse_endpoint: "http://127.0.0.1:43110/sse",
  });
  const [showMcpModal, setShowMcpModal] = useState(false);
  const [copiedMcpConfig, setCopiedMcpConfig] = useState(false);

  // Chat & On-Demand Call state (RAM-only)
  const [callMode, setCallMode] = useState<CallMode>("chat");
  const [callSeconds, setCallSeconds] = useState(0);
  const [localStreamState, setLocalStreamState] = useState<MediaStream | null>(null);
  const [isMicMuted, setIsMicMuted] = useState(false);
  const [isCamOff, setIsCamOff] = useState(true);
  const [isScreenSharing, setIsScreenSharing] = useState(false);
  const [incomingCallAlert, setIncomingCallAlert] = useState<{
    fromName: string;
    mode: CallMode;
  } | null>(null);

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [chatInput, setChatInput] = useState("");

  // AI Notes Drawer + Ollama state (RAM-only)
  const [showNotesDrawer, setShowNotesDrawer] = useState(false);
  const [captionsOn, setCaptionsOn] = useState(false);
  const [captionStatus, setCaptionStatus] = useState("Captions off");
  const [transcript, setTranscript] = useState<TranscriptItem[]>([]);
  const [noteInput, setNoteInput] = useState("");
  const [ollamaModels, setOllamaModels] = useState<string[]>(["llama3.2"]);
  const [selectedModel, setSelectedModel] = useState("llama3.2");
  const [aiSummary, setAiSummary] = useState("");
  const [isSummarizing, setIsSummarizing] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);
  const [reconnectingPeer, setReconnectingPeer] = useState<string | null>(null);
  const [incomingLanInvite, setIncomingLanInvite] = useState<IncomingLanInvite | null>(null);
  const [outgoingLanNotice, setOutgoingLanNotice] = useState<{
    inviteId: string;
    peerName: string;
  } | null>(null);
  const [isAcceptingLan, setIsAcceptingLan] = useState(false);

  // Refs for fresh async access
  const peersRef = useRef<Map<string, PeerLink>>(new Map());
  const pendingInviteRef = useRef<PendingInvite | null>(null);
  const joiningLinkRef = useRef<PeerLink | null>(null);
  const pendingLanInvitesRef = useRef<Map<string, PeerLink>>(new Map());
  const pendingLanIceRef = useRef<Map<string, RTCIceCandidateInit[]>>(new Map());
  const loopbackRef = useRef<LoopbackSession | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const screenStreamRef = useRef<MediaStream | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);

  const objectUrlsRef = useRef<string[]>([]);
  const messagesRef = useRef<ChatMessage[]>([]);
  const transcriptRef = useRef<TranscriptItem[]>([]);

  const viewRef = useRef<ViewMode>("home");
  const transportRef = useRef<TransportMode>("none");
  const displayNameRef = useRef(displayName);
  const roomNameRef = useRef(roomName);
  const isGroupRef = useRef(isGroup);
  const isHostRef = useRef(isHost);
  const allowPeerInviteRef = useRef(allowPeerInvite);
  const callModeRef = useRef<CallMode>("chat");
  const inviteCodeRef = useRef("");
  const inviteOptionsRef = useRef<InviteOptions>(DEFAULT_INVITE_OPTIONS);
  const isBurningRef = useRef(false);
  const captionsOnRef = useRef(false);

  const countdownTimerRef = useRef<number | null>(null);
  const callTimerRef = useRef<number | null>(null);
  const chatEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    viewRef.current = view;
  }, [view]);
  useEffect(() => {
    transportRef.current = transport;
  }, [transport]);
  useEffect(() => {
    const resolved = displayName.trim() || "Ghost";
    displayNameRef.current = resolved;
    const timer = window.setTimeout(() => {
      invoke("set_lan_display_name", { name: resolved }).catch(() => {});
    }, 400);
    return () => window.clearTimeout(timer);
  }, [displayName]);
  useEffect(() => {
    roomNameRef.current = roomName;
  }, [roomName]);
  useEffect(() => {
    isGroupRef.current = isGroup;
  }, [isGroup]);
  useEffect(() => {
    isHostRef.current = isHost;
  }, [isHost]);
  useEffect(() => {
    allowPeerInviteRef.current = allowPeerInvite;
  }, [allowPeerInvite]);
  useEffect(() => {
    callModeRef.current = callMode;
  }, [callMode]);
  useEffect(() => {
    inviteCodeRef.current = inviteCode;
  }, [inviteCode]);
  useEffect(() => {
    inviteOptionsRef.current = inviteOptions;
  }, [inviteOptions]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length]);

  // Close open modals with Escape for accessible keyboard navigation
  useEffect(() => {
    if (!showMcpModal && !showInviteModal) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        setShowMcpModal(false);
        setShowInviteModal(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showMcpModal, showInviteModal]);

  const appendChatMessage = useCallback(
    (
      sender: ChatMessage["sender"],
      senderName: string,
      text: string,
      id: string = crypto.randomUUID(),
      ts: number = Date.now()
    ) => {
      const entry: ChatMessage = { id, sender, senderName, text, ts };
      messagesRef.current.push(entry);
      setMessages([...messagesRef.current]);
    },
    []
  );

  const syncBackendCallStatus = useCallback(
    (
      overrideMode?: string,
      overrideDuration?: number,
      overrideInviteActive?: boolean,
      overrideExpires?: number
    ) => {
      const activePeersCount =
        transportRef.current === "loopback" ? 1 : peersRef.current.size;
      const connected = activePeersCount > 0;
      const modeLabel =
        overrideMode ??
        (viewRef.current === "chat"
          ? transportRef.current === "loopback"
            ? "loopback"
            : callModeRef.current === "chat"
              ? "chat"
              : "in-call"
          : viewRef.current);

      invoke("sync_call_status", {
        status: {
          mode: modeLabel,
          peer_connected: connected,
          peer_count: activePeersCount,
          call_mode: callModeRef.current,
          room_name: roomNameRef.current,
          transport: transportRef.current,
          call_duration_secs: overrideDuration ?? 0,
          invite_code_active: overrideInviteActive ?? Boolean(pendingInviteRef.current),
          expires_in_secs: overrideExpires ?? 0,
        },
      }).catch(() => {});
    },
    []
  );

  const syncPeerSummaries = useCallback(() => {
    const list: PeerSummary[] = [];
    if (transportRef.current === "loopback" && loopbackRef.current) {
      const rem = loopbackRef.current.remoteStream;
      const hasVideo = rem.getVideoTracks().some((t) => t.readyState === "live" && t.enabled);
      list.push({
        peerId: "loopback-peer",
        name: "Loopback Echo",
        callMode: hasVideo ? "video" : callModeRef.current,
        hasVideo,
        remoteStream: rem,
      });
    } else {
      peersRef.current.forEach((link) => {
        list.push({
          peerId: link.peerId ?? link.id,
          name: link.name,
          callMode: link.callMode,
          hasVideo: link.hasVideo,
          remoteStream: link.remoteStream,
        });
      });
    }
    setPeerSummaries(list);
  }, []);

  const findLinkByPeerId = useCallback((peerId: string): PeerLink | undefined => {
    for (const link of peersRef.current.values()) {
      if (link.peerId === peerId || link.id === peerId) {
        return link;
      }
    }
    return undefined;
  }, []);

  const sendToLink = useCallback((link: PeerLink, msg: GhostChannelMessage) => {
    if (link.dc && link.dc.readyState === "open") {
      try {
        link.dc.send(JSON.stringify(msg));
      } catch {
        // Ignore send failure on closing socket
      }
    }
  }, []);

  const broadcastToAllPeers = useCallback(
    (msg: GhostChannelMessage) => {
      if (transportRef.current === "loopback" && loopbackRef.current) {
        if (loopbackRef.current.dcA.readyState === "open") {
          try {
            loopbackRef.current.dcA.send(JSON.stringify(msg));
          } catch {
            // Ignore
          }
        }
        return;
      }
      peersRef.current.forEach((link) => sendToLink(link, msg));
    },
    [sendToLink]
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
        // Ignore
      }
      recognitionRef.current = null;
    }
    setCaptionStatus("Captions off");
  }, []);

  const stopCountdownTimer = useCallback(() => {
    if (countdownTimerRef.current !== null) {
      window.clearInterval(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }
  }, []);

  const stopCallTimer = useCallback(() => {
    if (callTimerRef.current !== null) {
      window.clearInterval(callTimerRef.current);
      callTimerRef.current = null;
    }
  }, []);

  const stopLocalMediaStreams = useCallback(() => {
    if (screenStreamRef.current) {
      screenStreamRef.current.getTracks().forEach((t) => t.stop());
      screenStreamRef.current = null;
    }
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((t) => t.stop());
      localStreamRef.current = null;
    }
    setLocalStreamState(null);
    setIsScreenSharing(false);
    setIsMicMuted(false);
    setIsCamOff(true);
  }, []);

  const closePeerLink = useCallback((link: PeerLink) => {
    if (link.disconnectTimer !== null) {
      window.clearTimeout(link.disconnectTimer);
      link.disconnectTimer = null;
    }
    if (link.ws) {
      try {
        link.ws.close();
      } catch {
        // Ignore
      }
      link.ws = null;
    }
    if (link.dc) {
      link.dc.onopen = null;
      link.dc.onmessage = null;
      link.dc.onclose = null;
      link.dc.onerror = null;
      try {
        link.dc.close();
      } catch {
        // Ignore
      }
      link.dc = null;
    }
    link.pc.onconnectionstatechange = null;
    link.pc.onnegotiationneeded = null;
    link.pc.ondatachannel = null;
    link.pc.ontrack = null;
    link.pc.onicecandidate = null;
    try {
      link.pc.close();
    } catch {
      // Ignore
    }
    link.remoteStream.getTracks().forEach((t) => t.stop());
  }, []);

  const teardownPendingInvite = useCallback(() => {
    stopCountdownTimer();
    if (pendingInviteRef.current) {
      closePeerLink(pendingInviteRef.current.link);
      pendingInviteRef.current = null;
    }
    invoke("lock_and_close_discovery").catch(() => {});
  }, [closePeerLink, stopCountdownTimer]);

  const addTranscriptLine = useCallback((speaker: string, text: string, ts = Date.now()) => {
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

  const burnAndReset = useCallback(
    (notifyPeers: boolean, notice?: string) => {
      if (isBurningRef.current) return;
      isBurningRef.current = true;

      try {
        if (notifyPeers) {
          broadcastToAllPeers({
            type: "burn",
            from: localPeerIdRef.current,
            fromName: displayNameRef.current,
          });
        }

        stopSpeechRecognition();
        stopCountdownTimer();
        stopCallTimer();

        if (pendingInviteRef.current) {
          closePeerLink(pendingInviteRef.current.link);
          pendingInviteRef.current = null;
        }
        if (joiningLinkRef.current) {
          closePeerLink(joiningLinkRef.current);
          joiningLinkRef.current = null;
        }
        pendingLanInvitesRef.current.forEach((link, inviteId) => {
          invoke("cancel_lan_invite", { inviteId }).catch(() => {});
          closePeerLink(link);
        });
        pendingLanInvitesRef.current.clear();
        pendingLanIceRef.current.clear();
        if (loopbackRef.current) {
          loopbackRef.current.close();
          loopbackRef.current = null;
        }

        peersRef.current.forEach((link) => closePeerLink(link));
        peersRef.current.clear();

        stopLocalMediaStreams();

        while (objectUrlsRef.current.length > 0) {
          const url = objectUrlsRef.current.pop();
          if (url) URL.revokeObjectURL(url);
        }

        messagesRef.current.fill({
          id: "",
          sender: "system",
          senderName: "",
          text: "",
          ts: 0,
        });
        messagesRef.current.length = 0;
        transcriptRef.current.fill({ id: "", speaker: "", text: "", ts: 0 });
        transcriptRef.current.length = 0;

        setMessages([]);
        setTranscript([]);
        setPeerSummaries([]);
        setAiSummary("");
        setAiError(null);
        setSavedNotice(false);
        setNoteInput("");
        setChatInput("");
        setShowNotesDrawer(false);
        setShowInviteModal(false);
        setShowGroupSetup(false);
        setGroupNameInput("");
        setInviteCode("");
        setGuestCodeInput("");
        setManualOfferToken("");
        setManualAnswerToken("");
        setCopiedCode(false);
        setCopiedManual(false);
        setShowManualFallback(false);
        setInviteExpired(false);
        setSecondsLeft(60);
        setCallMode("chat");
        setCallSeconds(0);
        setIncomingCallAlert(null);
        setReconnectingPeer(null);
        setIncomingLanInvite(null);
        setOutgoingLanNotice(null);
        setIsAcceptingLan(false);
        setIsBusy(false);
        setTransport("none");
        setRoomName("Ephemeral Chat");
        setIsGroup(false);
        setIsHost(true);
        setAllowPeerInvite(true);
        setJoinStatus("Ready");
        setInviteStatus("Ready");

        invoke("wipe_all_state").catch(() => {});

        setBurnNotice(notice ?? null);
        setView("home");
      } finally {
        isBurningRef.current = false;
      }
    },
    [
      broadcastToAllPeers,
      closePeerLink,
      stopCallTimer,
      stopCountdownTimer,
      stopLocalMediaStreams,
      stopSpeechRecognition,
    ]
  );

  const startOrSwitchCall = useCallback(
    async (targetMode: "audio" | "video") => {
      setIncomingCallAlert(null);
      stopLocalMediaStreams();

      const stream =
        targetMode === "video" ? await getLocalMediaStream() : await getAudioOnlyStream();

      localStreamRef.current = stream;
      setLocalStreamState(stream);

      const hasCamTrack = stream.getVideoTracks().length > 0;
      const hasMicTrack = stream.getAudioTracks().length > 0;
      setIsCamOff(!hasCamTrack);
      setIsMicMuted(!hasMicTrack);
      setCallMode(targetMode);
      callModeRef.current = targetMode;

      if (callTimerRef.current === null) {
        setCallSeconds(0);
        callTimerRef.current = window.setInterval(() => {
          setCallSeconds((prev) => {
            const next = prev + 1;
            syncBackendCallStatus(undefined, next);
            return next;
          });
        }, 1000);
      }

      if (transportRef.current === "loopback" && loopbackRef.current) {
        await loopbackRef.current.attachMedia(stream);
        syncPeerSummaries();
        appendChatMessage(
          "system",
          "GhostMeet",
          `Started ${targetMode === "video" ? "Video" : "Voice"} Call (Solo Loopback).`
        );
      } else {
        const videoTrack = stream.getVideoTracks()[0] ?? null;
        const audioTrack = stream.getAudioTracks()[0] ?? null;

        for (const link of peersRef.current.values()) {
          let needsManualRenegotiate = false;

          if (link.videoSender) {
            await link.videoSender.replaceTrack(videoTrack).catch(() => {});
          } else if (videoTrack) {
            link.videoSender = link.pc.addTrack(videoTrack, stream);
            needsManualRenegotiate = true;
          }

          if (link.audioSender) {
            await link.audioSender.replaceTrack(audioTrack).catch(() => {});
          } else if (audioTrack) {
            link.audioSender = link.pc.addTrack(audioTrack, stream);
            needsManualRenegotiate = true;
          }

          if (needsManualRenegotiate && link.dc?.readyState === "open" && !link.makingOffer) {
            try {
              link.makingOffer = true;
              const offer = await link.pc.createOffer();
              await link.pc.setLocalDescription(offer);
              sendToLink(link, {
                type: "renegotiate",
                from: localPeerIdRef.current,
                sdp: offer,
              });
            } catch {
              // Handled on subsequent negotiation
            } finally {
              link.makingOffer = false;
            }
          }
        }

        broadcastToAllPeers({
          type: "call-state",
          peerId: localPeerIdRef.current,
          name: displayNameRef.current,
          mode: targetMode,
        });
        appendChatMessage(
          "system",
          "GhostMeet",
          `You joined ${targetMode === "video" ? "Video" : "Voice"} Call.`
        );
      }

      syncBackendCallStatus(
        transportRef.current === "loopback" ? "loopback" : "in-call",
        0
      );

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
    [
      appendChatMessage,
      broadcastToAllPeers,
      selectedModel,
      sendToLink,
      stopLocalMediaStreams,
      syncBackendCallStatus,
      syncPeerSummaries,
    ]
  );

  const leaveCallToTextOnly = useCallback(async () => {
    stopSpeechRecognition();
    stopCallTimer();
    stopLocalMediaStreams();

    setCallMode("chat");
    callModeRef.current = "chat";
    setCallSeconds(0);

    if (transportRef.current === "loopback" && loopbackRef.current) {
      await loopbackRef.current.detachMedia();
      syncPeerSummaries();
    } else {
      for (const link of peersRef.current.values()) {
        let removed = false;
        if (link.videoSender) {
          try {
            link.pc.removeTrack(link.videoSender);
            removed = true;
          } catch {
            // Ignore
          }
          link.videoSender = null;
        }
        if (link.audioSender) {
          try {
            link.pc.removeTrack(link.audioSender);
            removed = true;
          } catch {
            // Ignore
          }
          link.audioSender = null;
        }

        if (removed && link.dc?.readyState === "open" && !link.makingOffer) {
          try {
            link.makingOffer = true;
            const offer = await link.pc.createOffer();
            await link.pc.setLocalDescription(offer);
            sendToLink(link, {
              type: "renegotiate",
              from: localPeerIdRef.current,
              sdp: offer,
            });
          } catch {
            // Ignore
          } finally {
            link.makingOffer = false;
          }
        }
      }

      broadcastToAllPeers({
        type: "call-state",
        peerId: localPeerIdRef.current,
        name: displayNameRef.current,
        mode: "chat",
      });
    }

    appendChatMessage("system", "GhostMeet", "Call ended — returned to text chat.");
    syncBackendCallStatus(undefined, 0);
  }, [
    appendChatMessage,
    broadcastToAllPeers,
    sendToLink,
    stopCallTimer,
    stopLocalMediaStreams,
    stopSpeechRecognition,
    syncBackendCallStatus,
    syncPeerSummaries,
  ]);

  const handleChannelMessageRef = useRef<
    (link: PeerLink, msg: GhostChannelMessage) => void
  >(() => {});

  const createChatPeerLink = useCallback(
    (
      name: string,
      polite: boolean,
      linkTransport: TransportMode,
      existingPeerId?: string
    ): PeerLink => {
      const pc = new RTCPeerConnection(ICE_SERVERS);
      const remoteStream = new MediaStream();
      const id = existingPeerId ?? `peer-${crypto.randomUUID()}`;

      const link: PeerLink = {
        id,
        peerId: existingPeerId ?? null,
        name,
        pc,
        dc: null,
        remoteStream,
        videoSender: null,
        audioSender: null,
        callMode: "chat",
        hasVideo: false,
        makingOffer: false,
        polite,
        transport: linkTransport,
        pendingIce: [],
        ws: null,
        hasOpened: false,
        disconnectTimer: null,
      };

      pc.onicecandidate = (iceEv) => {
        if (iceEv.candidate && link.dc?.readyState === "open") {
          sendToLink(link, {
            type: "ice",
            from: localPeerIdRef.current,
            candidate: iceEv.candidate.toJSON(),
          });
        }
      };

      if (callModeRef.current !== "chat" && localStreamRef.current) {
        const vTrack = localStreamRef.current.getVideoTracks()[0];
        const aTrack = localStreamRef.current.getAudioTracks()[0];
        if (vTrack) link.videoSender = pc.addTrack(vTrack, localStreamRef.current);
        if (aTrack) link.audioSender = pc.addTrack(aTrack, localStreamRef.current);
      }

      pc.ontrack = (event) => {
        if (event.streams && event.streams[0]) {
          event.streams[0].getTracks().forEach((track) => {
            if (!link.remoteStream.getTracks().some((t) => t.id === track.id)) {
              link.remoteStream.addTrack(track);
            }
          });
        } else if (!link.remoteStream.getTracks().some((t) => t.id === event.track.id)) {
          link.remoteStream.addTrack(event.track);
        }

        const refreshTrackState = () => {
          link.hasVideo = link.remoteStream
            .getVideoTracks()
            .some((t) => t.readyState === "live" && t.enabled);
          syncPeerSummaries();
        };

        event.track.onended = refreshTrackState;
        event.track.onmute = refreshTrackState;
        event.track.onunmute = refreshTrackState;
        refreshTrackState();
      };

      const finalizeDrop = (reason: string) => {
        if (link.disconnectTimer !== null) {
          window.clearTimeout(link.disconnectTimer);
          link.disconnectTimer = null;
        }
        setReconnectingPeer((prev) => (prev === link.name ? null : prev));

        if (pendingInviteRef.current?.link.id === link.id || joiningLinkRef.current?.id === link.id) {
          if (joiningLinkRef.current?.id === link.id) {
            closePeerLink(link);
            joiningLinkRef.current = null;
            invoke("lock_and_close_discovery").catch(() => {});
            setIsBusy(false);
            setJoinStatus(
              "Direct P2P handshake could not complete — click Retry below or try Manual SDP."
            );
          }
          return;
        }

        for (const [invId, lanLink] of pendingLanInvitesRef.current.entries()) {
          if (lanLink.id === link.id) {
            pendingLanInvitesRef.current.delete(invId);
            setOutgoingLanNotice((curr) => (curr?.inviteId === invId ? null : curr));
            closePeerLink(link);
            return;
          }
        }

        const wasConnected = peersRef.current.has(link.id);
        if (!wasConnected || !link.hasOpened) return;

        peersRef.current.delete(link.id);
        closePeerLink(link);
        syncPeerSummaries();

        if (!isGroupRef.current && peersRef.current.size === 0 && !pendingInviteRef.current) {
          burnAndReset(false, reason);
        } else {
          appendChatMessage("system", "GhostMeet", `${link.name} left the chat.`);
          syncBackendCallStatus();
        }
      };

      pc.onconnectionstatechange = () => {
        const state = pc.connectionState;
        if (state === "connected") {
          if (link.disconnectTimer !== null) {
            window.clearTimeout(link.disconnectTimer);
            link.disconnectTimer = null;
          }
          setReconnectingPeer((prev) => (prev === link.name ? null : prev));
          return;
        }

        if (state === "disconnected") {
          if (!link.hasOpened || !peersRef.current.has(link.id)) return;
          setReconnectingPeer(link.name);
          try {
            pc.restartIce();
          } catch {
            // Ignore if restartIce is unavailable in this state
          }
          if (link.disconnectTimer === null) {
            link.disconnectTimer = window.setTimeout(() => {
              link.disconnectTimer = null;
              if (
                pc.connectionState === "disconnected" ||
                pc.connectionState === "failed" ||
                pc.connectionState === "closed"
              ) {
                finalizeDrop(`${link.name} connection timed out. Chat & keys wiped from RAM.`);
              }
            }, 12000);
          }
          return;
        }

        if (state === "failed" || state === "closed") {
          finalizeDrop(`${link.name} disconnected. Chat & keys wiped from RAM.`);
        }
      };

      return link;
    },
    [
      appendChatMessage,
      burnAndReset,
      closePeerLink,
      sendToLink,
      syncBackendCallStatus,
      syncPeerSummaries,
    ]
  );

  const attachDataChannelToLink = useCallback(
    (link: PeerLink, dc: RTCDataChannel) => {
      link.dc = dc;

      dc.onopen = () => {
        link.hasOpened = true;
        if (link.disconnectTimer !== null) {
          window.clearTimeout(link.disconnectTimer);
          link.disconnectTimer = null;
        }
        setReconnectingPeer((prev) => (prev === link.name ? null : prev));

        if (!peersRef.current.has(link.id)) {
          peersRef.current.set(link.id, link);
        }

        // Route any subsequent ICE trickles (e.g. voice/video upgrade renegotiation) over DataChannel
        link.pc.onicecandidate = (iceEv) => {
          if (iceEv.candidate && link.dc?.readyState === "open") {
            sendToLink(link, {
              type: "ice",
              from: localPeerIdRef.current,
              candidate: iceEv.candidate.toJSON(),
            });
          }
        };

        if (pendingInviteRef.current?.link.id === link.id) {
          const opts = pendingInviteRef.current.options;
          pendingInviteRef.current = null;
          stopCountdownTimer();
          invoke("lock_and_close_discovery").catch(() => {});
          setShowInviteModal(false);
          setInviteStatus("Peer connected!");
          setAllowPeerInvite(opts.allowPeerInvite);
        }

        if (joiningLinkRef.current?.id === link.id) {
          joiningLinkRef.current = null;
          invoke("lock_and_close_discovery").catch(() => {});
        }

        for (const [invId, lanLink] of pendingLanInvitesRef.current.entries()) {
          if (lanLink.id === link.id) {
            pendingLanInvitesRef.current.delete(invId);
            pendingLanIceRef.current.delete(invId);
            setOutgoingLanNotice((curr) => (curr?.inviteId === invId ? null : curr));
          }
        }

        setIsBusy(false);
        setTransport(link.transport);
        setView("chat");

        sendToLink(link, {
          type: "hello",
          peerId: localPeerIdRef.current,
          name: displayNameRef.current,
          roomName: roomNameRef.current,
          isGroup: isGroupRef.current,
          callMode: callModeRef.current,
          allowPeerInvite: allowPeerInviteRef.current,
        });

        const otherPeers: Array<{ peerId: string; name: string }> = [];
        peersRef.current.forEach((existing) => {
          if (existing.id !== link.id && existing.peerId && existing.dc?.readyState === "open") {
            otherPeers.push({ peerId: existing.peerId, name: existing.name });
          }
        });
        if (otherPeers.length > 0) {
          sendToLink(link, { type: "peer-list", peers: otherPeers });
        }

        syncPeerSummaries();
        syncBackendCallStatus();
      };

      dc.onmessage = (event) => {
        try {
          const parsed = JSON.parse(String(event.data)) as GhostChannelMessage;
          handleChannelMessageRef.current(link, parsed);
        } catch {
          // Ignore malformed DataChannel frame
        }
      };

      dc.onclose = () => {
        if (link.disconnectTimer !== null) {
          window.clearTimeout(link.disconnectTimer);
          link.disconnectTimer = null;
        }
        setReconnectingPeer((prev) => (prev === link.name ? null : prev));
        if (!link.hasOpened || !peersRef.current.has(link.id)) return;
        peersRef.current.delete(link.id);
        closePeerLink(link);
        syncPeerSummaries();

        if (!isGroupRef.current && peersRef.current.size === 0 && !pendingInviteRef.current) {
          burnAndReset(false, "P2P channel closed. Chat & keys wiped from RAM.");
        } else {
          appendChatMessage("system", "GhostMeet", `${link.name} disconnected.`);
          syncBackendCallStatus();
        }
      };
    },
    [
      appendChatMessage,
      burnAndReset,
      closePeerLink,
      sendToLink,
      stopCountdownTimer,
      syncBackendCallStatus,
      syncPeerSummaries,
    ]
  );

  useEffect(() => {
    handleChannelMessageRef.current = async (link: PeerLink, msg: GhostChannelMessage) => {
      switch (msg.type) {
        case "hello": {
          link.peerId = msg.peerId;
          link.name = msg.name;
          link.callMode = msg.callMode;

          if (!isHostRef.current) {
            setRoomName(msg.roomName);
            setIsGroup(msg.isGroup);
            setAllowPeerInvite(msg.allowPeerInvite);
          }

          appendChatMessage("system", "GhostMeet", `${msg.name} joined the chat.`);

          if (msg.callMode !== "chat" && callModeRef.current === "chat") {
            if (!isHostRef.current && inviteOptionsRef.current.entryMode === "call") {
              startOrSwitchCall(msg.callMode).catch(() => {});
            } else {
              setIncomingCallAlert({ fromName: msg.name, mode: msg.callMode });
            }
          }
          syncPeerSummaries();
          syncBackendCallStatus();
          break;
        }

        case "peer-list": {
          for (const target of msg.peers) {
            if (target.peerId === localPeerIdRef.current) continue;
            if (findLinkByPeerId(target.peerId)) continue;

            const meshLink = createChatPeerLink(
              target.name,
              localPeerIdRef.current < target.peerId,
              link.transport,
              target.peerId
            );
            const dc = meshLink.pc.createDataChannel("ghostmeet-ephemeral", { ordered: true });
            attachDataChannelToLink(meshLink, dc);
            peersRef.current.set(meshLink.id, meshLink);

            try {
              const offer = await meshLink.pc.createOffer();
              await meshLink.pc.setLocalDescription(offer);
              const completeOffer = await waitForIceGathering(meshLink.pc, 2500);
              sendToLink(link, {
                type: "mesh-signal",
                from: localPeerIdRef.current,
                fromName: displayNameRef.current,
                to: target.peerId,
                sdp: completeOffer,
              });
            } catch {
              peersRef.current.delete(meshLink.id);
              closePeerLink(meshLink);
            }
          }
          break;
        }

        case "mesh-signal": {
          if (msg.to !== localPeerIdRef.current) {
            const targetLink = findLinkByPeerId(msg.to);
            if (targetLink) {
              sendToLink(targetLink, msg);
            }
            return;
          }

          if (msg.sdp.type === "offer") {
            let meshLink = findLinkByPeerId(msg.from);
            if (!meshLink) {
              meshLink = createChatPeerLink(
                msg.fromName,
                localPeerIdRef.current < msg.from,
                link.transport,
                msg.from
              );
              meshLink.pc.ondatachannel = (ev) => attachDataChannelToLink(meshLink!, ev.channel);
              peersRef.current.set(meshLink.id, meshLink);
            }

            await meshLink.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
            const answer = await meshLink.pc.createAnswer();
            await meshLink.pc.setLocalDescription(answer);
            const completeAnswer = await waitForIceGathering(meshLink.pc, 2500);
            sendToLink(link, {
              type: "mesh-signal",
              from: localPeerIdRef.current,
              fromName: displayNameRef.current,
              to: msg.from,
              sdp: completeAnswer,
            });
          } else if (msg.sdp.type === "answer") {
            const meshLink = findLinkByPeerId(msg.from);
            if (meshLink) {
              await meshLink.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
            }
          }
          break;
        }

        case "chat": {
          appendChatMessage("peer", msg.senderName, msg.text, msg.id, msg.ts);
          break;
        }

        case "caption": {
          addTranscriptLine(msg.speaker, msg.text, msg.ts);
          break;
        }

        case "call-state": {
          link.callMode = msg.mode;
          if (msg.mode === "chat") {
            link.hasVideo = false;
            appendChatMessage("system", "GhostMeet", `${msg.name} left the call.`);
          } else {
            appendChatMessage(
              "system",
              "GhostMeet",
              `${msg.name} started a ${msg.mode === "video" ? "Video" : "Voice"} Call.`
            );
            if (callModeRef.current === "chat") {
              setIncomingCallAlert({ fromName: msg.name, mode: msg.mode });
            }
          }
          syncPeerSummaries();
          break;
        }

        case "renegotiate": {
          try {
            const offerCollision =
              msg.sdp.type === "offer" &&
              (link.makingOffer || link.pc.signalingState !== "stable");

            if (offerCollision && !link.polite) {
              return;
            }

            await link.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
            while (link.pendingIce.length > 0) {
              const cand = link.pendingIce.shift();
              if (cand) {
                await link.pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {});
              }
            }
            if (msg.sdp.type === "offer") {
              const answer = await link.pc.createAnswer();
              await link.pc.setLocalDescription(answer);
              sendToLink(link, {
                type: "renegotiate",
                from: localPeerIdRef.current,
                sdp: answer,
              });
            }
          } catch {
            // Ignore transient renegotiation collision
          }
          break;
        }

        case "ice": {
          try {
            if (link.pc.remoteDescription) {
              await link.pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
            } else {
              link.pendingIce.push(msg.candidate);
            }
          } catch {
            // Ignore stale or duplicate trickle ICE candidate
          }
          break;
        }

        case "burn": {
          if (!isGroupRef.current) {
            burnAndReset(
              false,
              `${msg.fromName} ended and wiped the session. All messages erased from RAM.`
            );
          } else {
            peersRef.current.delete(link.id);
            closePeerLink(link);
            syncPeerSummaries();
            appendChatMessage("system", "GhostMeet", `${msg.fromName} wiped and left the group.`);
            syncBackendCallStatus();
          }
          break;
        }
      }
    };
  }, [
    addTranscriptLine,
    appendChatMessage,
    attachDataChannelToLink,
    burnAndReset,
    closePeerLink,
    createChatPeerLink,
    findLinkByPeerId,
    sendToLink,
    startOrSwitchCall,
    syncBackendCallStatus,
    syncPeerSummaries,
  ]);

  const attachP2pIceTrickler = useCallback((link: PeerLink) => {
    let buffer: RTCIceCandidateInit[] = [];
    let flushTimer: number | null = null;

    const flush = () => {
      if (flushTimer !== null) {
        window.clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (buffer.length === 0 || link.hasOpened) {
        buffer = [];
        return;
      }
      const batch = buffer;
      buffer = [];
      invoke("send_p2p_ice", {
        candidatesJson: JSON.stringify(batch),
      }).catch(() => {});
    };

    link.pc.onicecandidate = (iceEv) => {
      if (link.hasOpened) return;
      if (iceEv.candidate) {
        buffer.push(iceEv.candidate.toJSON());
        if (flushTimer === null) {
          flushTimer = window.setTimeout(flush, 180);
        }
      } else {
        flush();
      }
    };
  }, []);

  const generateFreshInvite = useCallback(
    async (opts: InviteOptions = inviteOptionsRef.current, pregeneratedCode?: string) => {
      teardownPendingInvite();

      setInviteExpired(false);
      setCopiedCode(false);
      setCopiedManual(false);
      setManualOfferToken("");
      setManualAnswerToken("");
      setInviteTotalSecs(opts.ttlSecs);
      setSecondsLeft(opts.ttlSecs);
      setInviteStatus("Generating single-use encrypted token & gathering P2P paths...");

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

        const link = createChatPeerLink("Invited Peer", false, "dht");
        const dc = link.pc.createDataChannel("ghostmeet-ephemeral", { ordered: true });
        attachDataChannelToLink(link, dc);

        const offer = await link.pc.createOffer();
        await link.pc.setLocalDescription(offer);
        const completeOffer = await waitForIceGathering(link.pc, 3000, false);

        setManualOfferToken(encodeSdpToken(completeOffer));
        pendingInviteRef.current = {
          link,
          code,
          ttlSecs: opts.ttlSecs,
          options: opts,
          answered: false,
        };

        try {
          await invoke("start_host_session", {
            code,
            offerSdp: JSON.stringify(completeOffer),
            ttlSecs: opts.ttlSecs,
          });
          attachP2pIceTrickler(link);
        } catch {
          setInviteStatus("Browser preview mode: use Manual SDP Fallback tab.");
          countdownTimerRef.current = window.setInterval(() => {
            setSecondsLeft((prev) => {
              if (prev <= 1) {
                teardownPendingInvite();
                setInviteExpired(true);
                setInviteStatus("Code expired. Generate a fresh code to invite someone.");
                return 0;
              }
              return prev - 1;
            });
          }, 1000);
        }

        syncBackendCallStatus(undefined, undefined, true, opts.ttlSecs);
      } catch (err) {
        setInviteStatus(`Invite error: ${String(err)}`);
      }
    },
    [
      attachDataChannelToLink,
      attachP2pIceTrickler,
      createChatPeerLink,
      syncBackendCallStatus,
      teardownPendingInvite,
    ]
  );

  const handleStartDirectChat = async (pregeneratedCode?: string) => {
    setBurnNotice(null);
    setRoomName("1-on-1 Ephemeral Chat");
    roomNameRef.current = "1-on-1 Ephemeral Chat";
    setIsGroup(false);
    isGroupRef.current = false;
    setIsHost(true);
    isHostRef.current = true;
    setAllowPeerInvite(true);
    allowPeerInviteRef.current = true;
    setTransport("dht");
    setCallMode("chat");
    setView("chat");
    setInviteTab("code");
    setShowInviteModal(true);
    appendChatMessage(
      "system",
      "GhostMeet",
      "Created RAM-only 1-on-1 chat. Share your invite code below."
    );
    await generateFreshInvite(inviteOptionsRef.current, pregeneratedCode);
  };

  const handleCreateGroupRoom = async (e: FormEvent) => {
    e.preventDefault();
    const chosenName = groupNameInput.trim() || "Ghost Group";
    setBurnNotice(null);
    setShowGroupSetup(false);
    setGroupNameInput("");
    setRoomName(chosenName);
    roomNameRef.current = chosenName;
    setIsGroup(true);
    isGroupRef.current = true;
    setIsHost(true);
    isHostRef.current = true;
    setAllowPeerInvite(inviteOptionsRef.current.allowPeerInvite);
    allowPeerInviteRef.current = inviteOptionsRef.current.allowPeerInvite;
    setTransport("dht");
    setCallMode("chat");
    setView("chat");
    setInviteTab("code");
    setShowInviteModal(true);
    appendChatMessage(
      "system",
      "GhostMeet",
      `Created group "${chosenName}". Invite peers anytime with "+ Invite".`
    );
    await generateFreshInvite(inviteOptionsRef.current);
  };

  const handleStartSoloLoopback = async () => {
    try {
      setBurnNotice(null);
      setRoomName("Solo Loopback Test");
      roomNameRef.current = "Solo Loopback Test";
      setIsGroup(false);
      isGroupRef.current = false;
      setIsHost(true);
      isHostRef.current = true;
      setAllowPeerInvite(false);
      setTransport("loopback");
      transportRef.current = "loopback";
      setCallMode("chat");
      callModeRef.current = "chat";
      setView("chat");

      const session = await createSoloLoopback(
        () => syncPeerSummaries(),
        (msg) => {
          if (msg.type === "chat") {
            appendChatMessage("peer", msg.senderName, msg.text, msg.id, msg.ts);
          } else if (msg.type === "caption") {
            addTranscriptLine(msg.speaker, msg.text, msg.ts);
          }
        },
        () => {
          syncPeerSummaries();
          syncBackendCallStatus("loopback", 0, false, 0);
        }
      );

      loopbackRef.current = session;
      syncPeerSummaries();
      appendChatMessage(
        "system",
        "GhostMeet",
        "Solo Loopback ready! Send a text message below, or click Voice Call / Video Call above."
      );
    } catch (err) {
      burnAndReset(false, `Loopback failed: ${String(err)}`);
    }
  };

  const handleRescanLan = useCallback(async () => {
    try {
      const peers = await invoke<LanPeer[]>("rescan_lan");
      setLanPeers(peers);
    } catch {
      // Ignore if LAN discovery is unavailable
    }
  }, []);

  const handleInviteLanPeer = async (peer: LanPeer) => {
    try {
      setBurnNotice(null);
      const targetRoom =
        viewRef.current === "home" ? `Wi-Fi Chat (${peer.name})` : roomNameRef.current;

      if (viewRef.current === "home") {
        setRoomName(targetRoom);
        roomNameRef.current = targetRoom;
        setIsGroup(false);
        isGroupRef.current = false;
        setIsHost(true);
        isHostRef.current = true;
        setAllowPeerInvite(true);
        allowPeerInviteRef.current = true;
        setTransport("lan");
        setCallMode("chat");
        setView("chat");
      }

      const link = createChatPeerLink(peer.name, false, "lan");
      const dc = link.pc.createDataChannel("ghostmeet-ephemeral", { ordered: true });
      attachDataChannelToLink(link, dc);
      setShowInviteModal(false);

      const offer = await link.pc.createOffer();
      await link.pc.setLocalDescription(offer);
      const completeOffer = await waitForIceGathering(link.pc, 900, true);

      const inviteId = await invoke<string>("send_lan_invite", {
        peerId: peer.id,
        roomName: targetRoom,
        isGroup: isGroupRef.current,
        offerSdp: JSON.stringify(completeOffer),
      });

      pendingLanInvitesRef.current.set(inviteId, link);
      setOutgoingLanNotice({ inviteId, peerName: peer.name });

      link.pc.onicecandidate = (iceEv) => {
        if (iceEv.candidate && !link.hasOpened) {
          invoke("send_lan_ice", {
            inviteId,
            candidateJson: JSON.stringify(iceEv.candidate.toJSON()),
          }).catch(() => {});
        }
      };

      appendChatMessage(
        "system",
        "GhostMeet",
        `LAN invite sent to ${peer.name}. Waiting for them to press Accept...`
      );
    } catch (err) {
      setInviteStatus(`LAN invite failed: ${String(err)}`);
      appendChatMessage("system", "GhostMeet", `LAN invite failed: ${String(err)}`);
    }
  };

  const handleCancelOutgoingLanInvite = useCallback(() => {
    setOutgoingLanNotice((curr) => {
      if (curr) {
        const link = pendingLanInvitesRef.current.get(curr.inviteId);
        if (link) {
          pendingLanInvitesRef.current.delete(curr.inviteId);
          closePeerLink(link);
        }
        invoke("cancel_lan_invite", { inviteId: curr.inviteId }).catch(() => {});
      }
      return null;
    });
  }, [closePeerLink]);

  const handleAcceptLanInvite = async () => {
    const invite = incomingLanInvite;
    if (!invite || isAcceptingLan) return;
    setIsAcceptingLan(true);
    setIncomingLanInvite(null);
    setBurnNotice(null);

    try {
      if (viewRef.current !== "chat") {
        const targetRoom = invite.is_group
          ? invite.room_name
          : `Wi-Fi Chat (${invite.from_name})`;
        setRoomName(targetRoom);
        roomNameRef.current = targetRoom;
        setIsGroup(invite.is_group);
        isGroupRef.current = invite.is_group;
        setIsHost(false);
        isHostRef.current = false;
        setAllowPeerInvite(true);
        allowPeerInviteRef.current = true;
        setTransport("lan");
        setCallMode("chat");
        setView("chat");
      }

      const link = createChatPeerLink(invite.from_name, true, "lan");
      pendingLanInvitesRef.current.set(invite.invite_id, link);
      link.pc.ondatachannel = (dcEv) => attachDataChannelToLink(link, dcEv.channel);
      link.pc.onicecandidate = (iceEv) => {
        if (iceEv.candidate && !link.hasOpened) {
          invoke("send_lan_ice", {
            inviteId: invite.invite_id,
            candidateJson: JSON.stringify(iceEv.candidate.toJSON()),
          }).catch(() => {});
        }
      };

      const offer = JSON.parse(invite.offer_sdp) as RTCSessionDescriptionInit;
      await link.pc.setRemoteDescription(new RTCSessionDescription(offer));

      const earlyIce = pendingLanIceRef.current.get(invite.invite_id) ?? [];
      pendingLanIceRef.current.delete(invite.invite_id);
      for (const cand of [...earlyIce, ...link.pendingIce]) {
        await link.pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {});
      }
      link.pendingIce.length = 0;

      const answer = await link.pc.createAnswer();
      await link.pc.setLocalDescription(answer);
      const completeAnswer = await waitForIceGathering(link.pc, 900, true);

      await invoke("accept_lan_invite", {
        inviteId: invite.invite_id,
        answerSdp: JSON.stringify(completeAnswer),
      });

      appendChatMessage(
        "system",
        "GhostMeet",
        `Accepted invite from ${invite.from_name}. Opening encrypted LAN chat...`
      );
    } catch (err) {
      pendingLanInvitesRef.current.delete(invite.invite_id);
      appendChatMessage("system", "GhostMeet", `Failed to accept LAN invite: ${String(err)}`);
    } finally {
      setIsAcceptingLan(false);
    }
  };

  const handleDeclineLanInvite = () => {
    if (!incomingLanInvite) return;
    const id = incomingLanInvite.invite_id;
    setIncomingLanInvite(null);
    pendingLanIceRef.current.delete(id);
    invoke("decline_lan_invite", { inviteId: id }).catch(() => {});
  };

  useEffect(() => {
    const onBeforeUnload = () => {
      burnAndReset(true);
    };
    window.addEventListener("beforeunload", onBeforeUnload);

    invoke<McpServerInfo>("get_mcp_info")
      .then((info) => setMcpInfo(info))
      .catch(() => {});

    invoke<LocalPeerInfo>("start_lan_discovery")
      .then((info) => {
        setLocalLanInfo(info);
        return invoke<LanPeer[]>("get_lan_peers");
      })
      .then((peers) => {
        if (Array.isArray(peers)) setLanPeers(peers);
      })
      .catch(() => {});

    invoke("set_lan_display_name", { name: displayNameRef.current }).catch(() => {});

    const unlistenMcpReady = listen<McpServerInfo>("mcp-ready", (ev) => {
      setMcpInfo(ev.payload);
    });

    const unlistenMcpCreate = listen<string>("mcp-create-room", (ev) => {
      if (viewRef.current === "chat") {
        setShowInviteModal(true);
        generateFreshInvite(inviteOptionsRef.current, ev.payload).catch(() => {});
      } else {
        handleStartDirectChat(ev.payload).catch(() => {});
      }
    });

    const unlistenLanFound = listen<LanPeer>("lan-peer-found", (ev) => {
      const discovered = ev.payload;
      setLanPeers((prev) => [...prev.filter((p) => p.id !== discovered.id), discovered]);
    });

    const unlistenLanRemoved = listen<string>("lan-peer-removed", (ev) => {
      setLanPeers((prev) => prev.filter((p) => p.id !== ev.payload));
    });

    const unlistenLanInviteReceived = listen<IncomingLanInvite>("lan-invite-received", (ev) => {
      setIncomingLanInvite(ev.payload);
    });

    const unlistenLanInviteAccepted = listen<LanInviteAcceptedEvent>(
      "lan-invite-accepted",
      async (ev) => {
        const { invite_id, from_name, answer_sdp } = ev.payload;
        setOutgoingLanNotice((curr) => (curr?.inviteId === invite_id ? null : curr));
        const link = pendingLanInvitesRef.current.get(invite_id);
        if (!link) return;

        try {
          link.name = from_name || link.name;
          const answer = JSON.parse(answer_sdp) as RTCSessionDescriptionInit;
          await link.pc.setRemoteDescription(new RTCSessionDescription(answer));
          const buffered = pendingLanIceRef.current.get(invite_id) ?? [];
          pendingLanIceRef.current.delete(invite_id);
          for (const cand of [...buffered, ...link.pendingIce]) {
            await link.pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {});
          }
          link.pendingIce.length = 0;
          appendChatMessage(
            "system",
            "GhostMeet",
            `${link.name} accepted! Opening encrypted LAN chat...`
          );
        } catch (err) {
          appendChatMessage(
            "system",
            "GhostMeet",
            `Failed to apply ${link.name}'s LAN answer: ${String(err)}`
          );
        }
      }
    );

    const unlistenLanInviteDeclined = listen<LanInviteDeclinedEvent>(
      "lan-invite-declined",
      (ev) => {
        const { invite_id, from_name } = ev.payload;
        setOutgoingLanNotice((curr) => (curr?.inviteId === invite_id ? null : curr));
        const link = pendingLanInvitesRef.current.get(invite_id);
        if (link) {
          pendingLanInvitesRef.current.delete(invite_id);
          closePeerLink(link);
        }
        pendingLanIceRef.current.delete(invite_id);

        if (peersRef.current.size === 0 && !pendingInviteRef.current) {
          burnAndReset(false, `${from_name} declined the LAN invite.`);
        } else {
          appendChatMessage("system", "GhostMeet", `${from_name} declined the LAN invite.`);
        }
      }
    );

    const unlistenLanInviteCancelled = listen<string>("lan-invite-cancelled", (ev) => {
      const id = ev.payload;
      setIncomingLanInvite((curr) => (curr?.invite_id === id ? null : curr));
      pendingLanIceRef.current.delete(id);
      const link = pendingLanInvitesRef.current.get(id);
      if (link) {
        pendingLanInvitesRef.current.delete(id);
        closePeerLink(link);
      }
    });

    const unlistenLanInviteIce = listen<LanInviteIceEvent>("lan-invite-ice", async (ev) => {
      const { invite_id, candidate_json } = ev.payload;
      try {
        const candidate = JSON.parse(candidate_json) as RTCIceCandidateInit;
        const link = pendingLanInvitesRef.current.get(invite_id);
        if (link) {
          if (link.pc.remoteDescription) {
            await link.pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => {});
          } else {
            link.pendingIce.push(candidate);
          }
        } else {
          const buf = pendingLanIceRef.current.get(invite_id) ?? [];
          buf.push(candidate);
          pendingLanIceRef.current.set(invite_id, buf);
        }
      } catch {
        // Ignore malformed LAN ICE payload
      }
    });

    const lanIncomingSessions = new Map<string, PeerLink>();

    const unlistenWsSignal = listen<WsSignalEvent>("ws-signal-received", async (ev) => {
      const { session_id, payload } = ev.payload;
      try {
        if (payload.type === "offer" && payload.sdp) {
          setBurnNotice(null);
          if (viewRef.current === "home") {
            setRoomName(`Wi-Fi Chat (${payload.from ?? "Peer"})`);
            roomNameRef.current = `Wi-Fi Chat (${payload.from ?? "Peer"})`;
            setIsGroup(false);
            isGroupRef.current = false;
            setIsHost(false);
            isHostRef.current = false;
            setAllowPeerInvite(true);
            setCallMode("chat");
            setView("chat");
          }

          const link = createChatPeerLink(payload.from ?? "LAN Peer", true, "lan");
          lanIncomingSessions.set(session_id, link);
          link.pc.ondatachannel = (dcEv) => attachDataChannelToLink(link, dcEv.channel);
          link.pc.onicecandidate = (iceEv) => {
            if (iceEv.candidate) {
              invoke("send_ws_signal", {
                sessionId: session_id,
                message: JSON.stringify({ type: "ice", candidate: iceEv.candidate.toJSON() }),
              }).catch(() => {});
            }
          };

          await link.pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
          while (link.pendingIce.length > 0) {
            const cand = link.pendingIce.shift();
            if (cand) await link.pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {});
          }

          const answer = await link.pc.createAnswer();
          await link.pc.setLocalDescription(answer);
          await invoke("send_ws_signal", {
            sessionId: session_id,
            message: JSON.stringify({ type: "answer", sdp: answer }),
          });
        } else if (payload.type === "ice" && payload.candidate) {
          const link = lanIncomingSessions.get(session_id);
          if (link) {
            if (link.pc.remoteDescription) {
              await link.pc.addIceCandidate(new RTCIceCandidate(payload.candidate));
            } else {
              link.pendingIce.push(payload.candidate);
            }
          }
        }
      } catch (err) {
        appendChatMessage("system", "GhostMeet", `LAN signaling error: ${String(err)}`);
      }
    });

    const unlistenTick = listen<number>("invite-tick", (ev) => {
      if (pendingInviteRef.current && !pendingInviteRef.current.answered) {
        setSecondsLeft(ev.payload);
      }
    });

    const unlistenExpired = listen<string>("invite-expired", () => {
      if (pendingInviteRef.current) {
        if (pendingInviteRef.current.answered) {
          return;
        }
        teardownPendingInvite();
        setInviteExpired(true);
        setSecondsLeft(0);
        setInviteStatus("Code expired. Click Generate Fresh Code to invite someone.");
      } else if (viewRef.current === "joining") {
        setIsBusy(false);
        setJoinStatus("Code expired or unreachable — click Retry or try Manual SDP.");
      }
    });

    const unlistenStatus = listen<string>("p2p-status", (ev) => {
      if (viewRef.current === "joining") {
        setJoinStatus(ev.payload);
      } else {
        setInviteStatus(ev.payload);
      }
    });

    const unlistenOffer = listen<SignalPayload>("ghost-offer-received", async (ev) => {
      if (viewRef.current !== "joining" || joiningLinkRef.current) return;
      try {
        setJoinStatus("Host located! Negotiating direct DTLS-SRTP + TURN paths...");
        const link = createChatPeerLink("Host", true, "dht");
        joiningLinkRef.current = link;
        link.pc.ondatachannel = (dcEv) => attachDataChannelToLink(link, dcEv.channel);
        attachP2pIceTrickler(link);

        const offer = JSON.parse(ev.payload.sdp) as RTCSessionDescriptionInit;
        await link.pc.setRemoteDescription(new RTCSessionDescription(offer));
        while (link.pendingIce.length > 0) {
          const cand = link.pendingIce.shift();
          if (cand) await link.pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {});
        }

        const answer = await link.pc.createAnswer();
        await link.pc.setLocalDescription(answer);
        const completeAnswer = await waitForIceGathering(link.pc, 2500, false);

        setManualAnswerToken(encodeSdpToken(completeAnswer));
        await invoke("publish_guest_answer", {
          answerSdp: JSON.stringify(completeAnswer),
        });
      } catch (err) {
        setIsBusy(false);
        setJoinStatus(`Handshake failed: ${String(err)}`);
      }
    });

    const unlistenAnswer = listen<SignalPayload>("ghost-answer-received", async (ev) => {
      const pending = pendingInviteRef.current;
      if (!pending || pending.answered) return;
      if (normalizeInviteToken(ev.payload.code) !== normalizeInviteToken(pending.code)) return;

      pending.answered = true;
      stopCountdownTimer();
      try {
        const answer = JSON.parse(ev.payload.sdp) as RTCSessionDescriptionInit;
        await pending.link.pc.setRemoteDescription(new RTCSessionDescription(answer));
        while (pending.link.pendingIce.length > 0) {
          const cand = pending.link.pendingIce.shift();
          if (cand) {
            await pending.link.pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {});
          }
        }
        setInviteStatus("Peer answered! Completing encrypted P2P connection...");
      } catch (err) {
        pending.answered = false;
        setInviteStatus(`Failed to apply peer answer: ${String(err)}`);
      }
    });

    const unlistenIce = listen<IceSignalPayload>("ghost-ice-received", async (ev) => {
      try {
        const candidates = JSON.parse(ev.payload.candidates) as RTCIceCandidateInit[];
        if (!Array.isArray(candidates) || candidates.length === 0) return;

        let targetLink: PeerLink | null = null;
        if (
          pendingInviteRef.current &&
          normalizeInviteToken(ev.payload.code) === normalizeInviteToken(pendingInviteRef.current.code)
        ) {
          targetLink = pendingInviteRef.current.link;
        } else if (joiningLinkRef.current) {
          targetLink = joiningLinkRef.current;
        }

        if (!targetLink || targetLink.hasOpened) return;
        for (const cand of candidates) {
          if (targetLink.pc.remoteDescription) {
            await targetLink.pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {});
          } else {
            targetLink.pendingIce.push(cand);
          }
        }
      } catch {
        // Ignore malformed trickle ICE batch
      }
    });

    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      unlistenMcpReady.then((fn) => fn());
      unlistenMcpCreate.then((fn) => fn());
      unlistenLanFound.then((fn) => fn());
      unlistenLanRemoved.then((fn) => fn());
      unlistenLanInviteReceived.then((fn) => fn());
      unlistenLanInviteAccepted.then((fn) => fn());
      unlistenLanInviteDeclined.then((fn) => fn());
      unlistenLanInviteCancelled.then((fn) => fn());
      unlistenLanInviteIce.then((fn) => fn());
      unlistenWsSignal.then((fn) => fn());
      unlistenTick.then((fn) => fn());
      unlistenExpired.then((fn) => fn());
      unlistenStatus.then((fn) => fn());
      unlistenOffer.then((fn) => fn());
      unlistenAnswer.then((fn) => fn());
      unlistenIce.then((fn) => fn());
      if (
        peersRef.current.size > 0 ||
        pendingInviteRef.current !== null ||
        joiningLinkRef.current !== null ||
        pendingLanInvitesRef.current.size > 0 ||
        loopbackRef.current !== null
      ) {
        burnAndReset(false);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleOpenJoinScreen = () => {
    setBurnNotice(null);
    setGuestCodeInput("");
    setManualOfferToken("");
    setManualAnswerToken("");
    setShowManualFallback(false);
    setIsBusy(false);
    setJoinStatus("Paste the invite code (ghostmeet://GM-XXXX-XXXX) shared by your peer.");
    setView("joining");
  };

  const executeJoinWithCode = async () => {
    const cleaned = guestCodeInput.trim();
    if (!cleaned) {
      setJoinStatus("Please enter an invite code.");
      return;
    }

    if (joiningLinkRef.current) {
      closePeerLink(joiningLinkRef.current);
      joiningLinkRef.current = null;
    }

    setIsHost(false);
    isHostRef.current = false;
    setIsBusy(true);
    setTransport("dht");
    setJoinStatus("Locating peer across LAN + DHT + Decentralized Relays...");
    syncBackendCallStatus("joining", 0, false, 0);

    try {
      await invoke("join_with_code", { code: cleaned });
    } catch (err) {
      setIsBusy(false);
      setJoinStatus(`Automatic P2P unavailable (${String(err)}). Click Retry or expand Manual SDP.`);
    }
  };

  const handleJoinWithCode = async (e: FormEvent) => {
    e.preventDefault();
    await executeJoinWithCode();
  };

  const handleGuestManualOffer = async () => {
    if (!manualOfferToken.trim()) {
      setJoinStatus("Paste the host's manual SDP offer first.");
      return;
    }
    try {
      setIsHost(false);
      isHostRef.current = false;
      setIsBusy(true);
      setTransport("manual");
      setJoinStatus("Generating manual WebRTC answer...");

      const link = createChatPeerLink("Host", true, "manual");
      joiningLinkRef.current = link;
      link.pc.ondatachannel = (ev) => attachDataChannelToLink(link, ev.channel);

      const offer = decodeSdpToken(manualOfferToken);
      await link.pc.setRemoteDescription(new RTCSessionDescription(offer));

      const answer = await link.pc.createAnswer();
      await link.pc.setLocalDescription(answer);
      const completeAnswer = await waitForIceGathering(link.pc);

      setManualAnswerToken(encodeSdpToken(completeAnswer));
      setJoinStatus("Answer generated! Send it back to the host to enter the chat.");
      setIsBusy(false);
    } catch (err) {
      setIsBusy(false);
      setJoinStatus(`Invalid host offer token: ${String(err)}`);
    }
  };

  const handleHostApplyManualAnswer = async () => {
    const pending = pendingInviteRef.current;
    if (!pending || !manualAnswerToken.trim()) return;
    try {
      const answer = decodeSdpToken(manualAnswerToken);
      await pending.link.pc.setRemoteDescription(new RTCSessionDescription(answer));
      await invoke("lock_and_close_discovery").catch(() => {});
      setInviteStatus("Manual answer applied! Connecting into chat...");
    } catch (err) {
      setInviteStatus(`Invalid manual answer token: ${String(err)}`);
    }
  };

  const toggleMic = () => {
    const tracks = localStreamRef.current?.getAudioTracks() ?? [];
    if (tracks.length === 0) return;
    const nextMuted = !isMicMuted;
    tracks.forEach((t) => {
      t.enabled = !nextMuted;
    });
    setIsMicMuted(nextMuted);
  };

  const toggleCamera = async () => {
    if (callMode === "audio") {
      await startOrSwitchCall("video");
      return;
    }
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
    if (transportRef.current === "loopback" && loopbackRef.current) {
      await loopbackRef.current.replaceVideoTrack(camTrack);
    } else {
      for (const link of peersRef.current.values()) {
        if (link.videoSender) {
          await link.videoSender.replaceTrack(camTrack).catch(() => {});
        }
      }
    }
    setLocalStreamState(localStreamRef.current);
    setIsScreenSharing(false);
  }, []);

  const toggleScreenShare = async () => {
    if (isScreenSharing) {
      await stopScreenShare();
      return;
    }
    if (!navigator.mediaDevices?.getDisplayMedia) return;

    try {
      const displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: false,
      });
      const screenTrack = displayStream.getVideoTracks()[0];
      if (!screenTrack) return;

      screenStreamRef.current = displayStream;

      if (transportRef.current === "loopback" && loopbackRef.current) {
        await loopbackRef.current.replaceVideoTrack(screenTrack);
      } else {
        for (const link of peersRef.current.values()) {
          if (link.videoSender) {
            await link.videoSender.replaceTrack(screenTrack).catch(() => {});
          } else {
            link.videoSender = link.pc.addTrack(screenTrack, displayStream);
            if (link.dc?.readyState === "open" && !link.makingOffer) {
              link.makingOffer = true;
              try {
                const offer = await link.pc.createOffer();
                await link.pc.setLocalDescription(offer);
                sendToLink(link, {
                  type: "renegotiate",
                  from: localPeerIdRef.current,
                  sdp: offer,
                });
              } finally {
                link.makingOffer = false;
              }
            }
          }
        }
      }

      setLocalStreamState(displayStream);
      setIsScreenSharing(true);
      screenTrack.onended = () => {
        stopScreenShare().catch(() => {});
      };
    } catch {
      // Cancelled screen picker
    }
  };

  const handleSendChat = (e: FormEvent) => {
    e.preventDefault();
    const text = chatInput.trim();
    if (!text) return;

    const msgId = crypto.randomUUID();
    const ts = Date.now();
    const wireMsg: GhostChannelMessage = {
      type: "chat",
      id: msgId,
      senderId: localPeerIdRef.current,
      senderName: displayNameRef.current,
      text,
      ts,
    };

    broadcastToAllPeers(wireMsg);
    appendChatMessage("me", displayNameRef.current, text, msgId, ts);
    setChatInput("");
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
      setShowNotesDrawer(true);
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
          addTranscriptLine(displayNameRef.current, text, ts);
          broadcastToAllPeers({
            type: "caption",
            speaker: displayNameRef.current,
            text,
            ts,
          });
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

  const handleAddManualNote = (e: FormEvent) => {
    e.preventDefault();
    if (!noteInput.trim()) return;
    const ts = Date.now();
    addTranscriptLine(displayNameRef.current, noteInput.trim(), ts);
    broadcastToAllPeers({
      type: "caption",
      speaker: displayNameRef.current,
      text: noteInput.trim(),
      ts,
    });
    setNoteInput("");
  };

  const handleSummarizeOllama = async () => {
    setAiError(null);
    const formatted = transcriptRef.current
      .map((item) => `[${item.speaker}] ${item.text}`)
      .join("\n");

    if (!formatted.trim()) {
      setAiError("Transcript is empty. Turn on Captions or add notes first.");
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
      `# GhostMeet Ephemeral Notes — ${roomName}`,
      `- Exported: ${new Date().toISOString()}`,
      `- Mode: ${isGroup ? "Group Chat" : "1-on-1"} (${transportRef.current.toUpperCase()})`,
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

    setSavedNotice(true);
    window.setTimeout(() => setSavedNotice(false), 2000);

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
  const ringOffset =
    RING_CIRCUMFERENCE * (1 - Math.max(0, secondsLeft) / Math.max(1, inviteTotalSecs));

  const canInvitePeers = transport !== "loopback" && (isHost || allowPeerInvite);

  return (
    <div className="app-shell">
      <div className="ambient-glow" aria-hidden="true" />

      <header className="topbar">
        <div className="brand">
          <div className="brand-emblem">
            <Ghost size={17} strokeWidth={2} />
          </div>
          <span className="brand-name">GhostMeet</span>
          <span className="brand-tag">P2P</span>
        </div>

        <div className="topbar-right">
          <button
            type="button"
            className={`mcp-badge ${mcpInfo.running ? "online" : ""}`}
            onClick={() => setShowMcpModal((v) => !v)}
            title="View embedded Model Context Protocol (MCP) setup"
            aria-label="MCP Server Configuration"
          >
            <Cpu size={13} strokeWidth={1.8} />
            <span>MCP :{mcpInfo.port}</span>
            {mcpInfo.running && <span className="status-dot purple" />}
          </button>

          {view === "chat" && callMode !== "chat" && (
            <span className="live-badge">
              {callMode === "video" ? <Video size={13} /> : <Phone size={13} />}
              <span>
                {callMode === "video" ? "Video Call" : "Voice Call"} • {formatTimer(callSeconds)}
              </span>
            </span>
          )}

          {view === "chat" && pendingInviteRef.current && !inviteExpired && (
            <button
              type="button"
              className={`countdown-badge ${countdownSeverity}`}
              onClick={() => setShowInviteModal(true)}
            >
              Invite {formatTimer(secondsLeft)}
            </button>
          )}

          <span className="security-badge">
            <ShieldCheck size={13} strokeWidth={1.9} />
            <span>RAM-Only • Zero Server</span>
          </span>

          {view === "chat" && (
            <button
              className="btn-burn"
              onClick={() =>
                burnAndReset(true, "Session ended & wiped. No trace remains in RAM or disk.")
              }
            >
              <Flame size={15} strokeWidth={1.9} />
              <span>End &amp; Wipe</span>
            </button>
          )}
        </div>
      </header>

      {/* Incoming LAN Invite Prompt (Accept / Decline) */}
      {incomingLanInvite && (
        <div className="lan-invite-overlay" role="dialog" aria-modal="true" aria-label="Incoming LAN Invite">
          <div className="lan-invite-toast">
            <div className="lan-invite-info">
              <span className="icon-pill emerald">
                <Wifi size={18} />
              </span>
              <div>
                <h3>Incoming Wi-Fi Chat Invite</h3>
                <p className="muted">
                  <strong>{incomingLanInvite.from_name}</strong> invited you to{" "}
                  {incomingLanInvite.is_group
                    ? `group "${incomingLanInvite.room_name}"`
                    : "a direct RAM-only chat"}
                </p>
              </div>
            </div>
            <div className="lan-invite-actions">
              <button
                type="button"
                className="btn-accept"
                onClick={handleAcceptLanInvite}
                disabled={isAcceptingLan}
              >
                <Check size={15} />
                <span>{isAcceptingLan ? "Connecting..." : "Accept"}</span>
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={handleDeclineLanInvite}
                disabled={isAcceptingLan}
              >
                <X size={15} />
                <span>Decline</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MCP Setup Modal */}
      {showMcpModal && (
        <div className="modal-backdrop" onClick={() => setShowMcpModal(false)}>
          <div
            className="modal-card"
            role="dialog"
            aria-modal="true"
            aria-label="Embedded MCP Server"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div className="modal-title-row">
                <span className="icon-pill purple">
                  <Cpu size={16} />
                </span>
                <h3>Embedded MCP Server (100% Local)</h3>
              </div>
              <button
                className="btn-icon"
                onClick={() => setShowMcpModal(false)}
                aria-label="Close modal"
              >
                <X size={16} />
              </button>
            </div>
            <p className="muted">
              Connect Claude Desktop, Cursor, or Windsurf to GhostMeet on{" "}
              <code>{mcpInfo.sse_endpoint}</code> (Streamable HTTP:{" "}
              <code>{mcpInfo.http_endpoint}</code>, or <code>--mcp-stdio</code>).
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
                {copiedMcpConfig ? <Check size={15} /> : <Copy size={15} />}
                <span>{copiedMcpConfig ? "Copied JSON!" : "Copy MCP Config"}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* HOME SCREEN */}
      {view === "home" && (
        <main className="center-stage">
          <div className="hero">
            <div className="hero-eyebrow">
              <ShieldCheck size={14} strokeWidth={1.9} />
              <span>Serverless WebRTC • DTLS-SRTP • Zero Disk Persistence</span>
            </div>
            <h1>Ephemeral P2P chat first. Call on click.</h1>
            <p className="subtitle">
              Launch a private 1-on-1 chat or encrypted group mesh, invite peers with
              self-destructing options, and step into Voice or Video whenever you&apos;re ready.
            </p>

            {burnNotice && (
              <div className="burn-banner">
                <ShieldCheck size={16} />
                <span>{burnNotice}</span>
              </div>
            )}

            <div className="identity-bar">
              <label htmlFor="display-name">
                <User size={14} />
                <span>Ephemeral Identity (RAM-Only)</span>
              </label>
              <input
                id="display-name"
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                maxLength={28}
                placeholder="Ghost-1234"
              />
            </div>

            {showGroupSetup ? (
              <form className="group-create-box" onSubmit={handleCreateGroupRoom}>
                <div className="modal-header">
                  <div className="modal-title-row">
                    <span className="icon-pill purple">
                      <Users size={16} />
                    </span>
                    <h3>Create Ephemeral Chat Group</h3>
                  </div>
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => setShowGroupSetup(false)}
                  >
                    Cancel
                  </button>
                </div>
                <div className="join-form">
                  <input
                    type="text"
                    className="code-input"
                    value={groupNameInput}
                    onChange={(e) => setGroupNameInput(e.target.value)}
                    placeholder="Group Name (e.g. Design Sync)"
                    autoFocus
                    maxLength={40}
                  />
                  <button type="submit" className="btn-primary">
                    <span>Create Group &amp; Invite</span>
                    <ArrowRight size={15} />
                  </button>
                </div>
              </form>
            ) : (
              <div className="home-actions">
                <button className="action-card primary" onClick={() => handleStartDirectChat()}>
                  <div className="action-card-top">
                    <span className="action-icon primary">
                      <MessageSquarePlus size={19} strokeWidth={1.8} />
                    </span>
                    <ArrowRight size={16} className="action-arrow" />
                  </div>
                  <span className="action-title">New 1-on-1 Chat</span>
                  <span className="action-desc">
                    Open a private text chat with an ephemeral invite code, then click Voice or
                    Video anytime.
                  </span>
                </button>

                <button
                  className="action-card group"
                  onClick={() => setShowGroupSetup(true)}
                >
                  <div className="action-card-top">
                    <span className="action-icon group">
                      <Users size={19} strokeWidth={1.8} />
                    </span>
                    <ArrowRight size={16} className="action-arrow" />
                  </div>
                  <span className="action-title">Create Chat Group</span>
                  <span className="action-desc">
                    Launch a serverless P2P group room and invite multiple peers with custom
                    options.
                  </span>
                </button>

                <button className="action-card" onClick={handleOpenJoinScreen}>
                  <div className="action-card-top">
                    <span className="action-icon neutral">
                      <KeyRound size={19} strokeWidth={1.8} />
                    </span>
                    <ArrowRight size={16} className="action-arrow" />
                  </div>
                  <span className="action-title">Join Chat / Group</span>
                  <span className="action-desc">
                    Paste a <code>ghostmeet://</code> invite code or SDP token to enter an active
                    chat.
                  </span>
                </button>

                <button className="action-card loopback" onClick={handleStartSoloLoopback}>
                  <div className="action-card-top">
                    <span className="action-icon loopback">
                      <Repeat size={19} strokeWidth={1.8} />
                    </span>
                    <ArrowRight size={16} className="action-arrow" />
                  </div>
                  <span className="action-title">Test Solo Loopback</span>
                  <span className="action-desc">
                    Enter text chat immediately and test Voice Call, Video Call &amp; Ollama AI
                    solo.
                  </span>
                </button>
              </div>
            )}

            <section className="lan-card">
              <div className="lan-header">
                <div className="lan-title-wrap">
                  <span className="icon-pill emerald">
                    <Wifi size={15} />
                  </span>
                  <div>
                    <h3>Offline LAN Discovery (Same Wi-Fi)</h3>
                    <p className="muted">
                      Zero-internet UDP + mDNS + WebSocket — click Start Chat with zero copy-paste.
                    </p>
                  </div>
                </div>
                <div className="lan-header-actions">
                  {localLanInfo && (
                    <span className="lan-self">
                      {localLanInfo.name} · {localLanInfo.ip}:{localLanInfo.ws_port}
                    </span>
                  )}
                  <button
                    type="button"
                    className="btn-secondary btn-rescan"
                    onClick={handleRescanLan}
                  >
                    <RefreshCw size={13} />
                    <span>Rescan</span>
                  </button>
                </div>
              </div>

              {lanPeers.length === 0 ? (
                <p className="lan-empty">
                  <span className="pulse-dot" />
                  Scanning local Wi-Fi for nearby GhostMeet peers...
                </p>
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
                      <button className="btn-primary" onClick={() => handleInviteLanPeer(peer)}>
                        <span>Start Chat</span>
                        <ArrowRight size={14} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </main>
      )}

      {/* JOIN SCREEN */}
      {view === "joining" && (
        <main className="center-stage">
          <div className="panel">
            <div className="modal-header">
              <div className="modal-title-row">
                <span className="icon-pill blue">
                  <KeyRound size={17} />
                </span>
                <div>
                  <h2>Join Chat or Group</h2>
                  <p className="muted">
                    Paste the ephemeral invite code from your host to join the encrypted text
                    chat.
                  </p>
                </div>
              </div>
            </div>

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
                <span>{isBusy ? "Joining..." : "Join Chat"}</span>
                <ArrowRight size={15} />
              </button>
            </form>

            <p className="status-line">{joinStatus}</p>

            {!isBusy &&
              guestCodeInput.trim().length > 0 &&
              (joinStatus.toLowerCase().includes("timed out") ||
                joinStatus.toLowerCase().includes("expired") ||
                joinStatus.toLowerCase().includes("unavailable") ||
                joinStatus.toLowerCase().includes("could not complete") ||
                joinStatus.toLowerCase().includes("failed")) && (
                <div className="retry-row">
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={executeJoinWithCode}
                  >
                    <RefreshCw size={14} />
                    <span>Retry Automatic P2P</span>
                  </button>
                </div>
              )}

            <details
              className="fallback-box"
              open={showManualFallback}
              onToggle={(e) => setShowManualFallback((e.target as HTMLDetailsElement).open)}
            >
              <summary>
                <ChevronDown size={15} />
                <span>Strict NAT? Manual SDP Fallback</span>
              </summary>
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
                        onClick={() => {
                          navigator.clipboard.writeText(manualAnswerToken).catch(() => {});
                          setCopiedManual(true);
                          window.setTimeout(() => setCopiedManual(false), 1600);
                        }}
                      >
                        {copiedManual ? <Check size={14} /> : <Copy size={14} />}
                        <span>{copiedManual ? "Copied" : "Copy Answer"}</span>
                      </button>
                    </div>
                  </>
                )}
              </div>
            </details>

            <div className="panel-footer">
              <button className="btn-ghost" onClick={() => burnAndReset(false)}>
                <ArrowLeft size={15} />
                <span>Back to Home</span>
              </button>
            </div>
          </div>
        </main>
      )}

      {/* CHAT-FIRST WORKSPACE */}
      {view === "chat" && (
        <main className="chat-workspace">
          <div className="chat-main">
            <div className="room-header">
              <div className="room-title-group">
                <h2>{roomName}</h2>
                <span className="room-pill">
                  {transport === "loopback"
                    ? "Solo Loopback"
                    : isGroup
                      ? `Group • ${peerSummaries.length + 1} members`
                      : peerSummaries.length > 0
                        ? "1-on-1 Connected"
                        : "Waiting for peer"}
                </span>
              </div>

              <div className="room-actions">
                {callMode === "chat" ? (
                  <>
                    <button
                      className="btn-call voice"
                      onClick={() => startOrSwitchCall("audio")}
                      disabled={peerSummaries.length === 0}
                      title="Start Voice Call with connected peers"
                    >
                      <Phone size={15} strokeWidth={1.9} />
                      <span>Voice Call</span>
                    </button>
                    <button
                      className="btn-call video"
                      onClick={() => startOrSwitchCall("video")}
                      disabled={peerSummaries.length === 0}
                      title="Start Video Call with connected peers"
                    >
                      <Video size={15} strokeWidth={1.9} />
                      <span>Video Call</span>
                    </button>
                  </>
                ) : (
                  <button className="btn-burn-subtle" onClick={leaveCallToTextOnly}>
                    <PhoneOff size={15} strokeWidth={1.9} />
                    <span>Leave Call</span>
                  </button>
                )}

                {canInvitePeers && (
                  <button
                    className="btn-secondary"
                    onClick={() => {
                      setShowInviteModal(true);
                      if (!pendingInviteRef.current) {
                        generateFreshInvite(inviteOptionsRef.current).catch(() => {});
                      }
                    }}
                  >
                    <UserPlus size={15} strokeWidth={1.8} />
                    <span>Invite</span>
                  </button>
                )}

                <button
                  className={`dock-btn ${showNotesDrawer ? "active" : ""}`}
                  onClick={() => setShowNotesDrawer((v) => !v)}
                >
                  <Sparkles size={15} strokeWidth={1.8} />
                  <span>AI Notes</span>
                </button>
              </div>
            </div>

            <div className="participants-bar">
              <span className="participant-chip me">
                <span
                  className={`status-dot ${callMode === "chat" ? "emerald" : "blue"}`}
                />
                <span>
                  {displayName} (You •{" "}
                  {callMode === "video" ? "Video" : callMode === "audio" ? "Voice" : "Text"})
                </span>
              </span>
              {peerSummaries.map((peer) => (
                <span key={peer.peerId} className="participant-chip">
                  <span
                    className={`status-dot ${
                      peer.hasVideo || peer.callMode !== "chat" ? "blue" : "emerald"
                    }`}
                  />
                  <span>
                    {peer.name} •{" "}
                    {peer.hasVideo || peer.callMode === "video"
                      ? "Video"
                      : peer.callMode === "audio"
                        ? "Voice"
                        : "Text"}
                  </span>
                </span>
              ))}
              {peerSummaries.length === 0 && transport !== "loopback" && (
                <span className="muted-inline">
                  Waiting for someone to accept your invite...
                </span>
              )}
              {reconnectingPeer && (
                <span className="reconnecting-pill">
                  <RefreshCw size={12} />
                  <span>Reconnecting to {reconnectingPeer} (ICE recovery)...</span>
                </span>
              )}
            </div>

            {outgoingLanNotice && (
              <div className="outgoing-lan-banner">
                <div className="incoming-call-info">
                  <span className="icon-pill emerald">
                    <Wifi size={16} />
                  </span>
                  <span>
                    Waiting for <strong>{outgoingLanNotice.peerName}</strong> to press Accept on
                    local Wi-Fi...
                  </span>
                </div>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={handleCancelOutgoingLanInvite}
                >
                  <X size={14} />
                  <span>Cancel Invite</span>
                </button>
              </div>
            )}

            {incomingCallAlert && callMode === "chat" && (
              <div className="incoming-call-banner">
                <div className="incoming-call-info">
                  <span className="icon-pill blue">
                    <PhoneIncoming size={16} />
                  </span>
                  <span>
                    <strong>{incomingCallAlert.fromName}</strong> started a{" "}
                    {incomingCallAlert.mode === "video" ? "Video" : "Voice"} Call
                  </span>
                </div>
                <div className="incoming-call-actions">
                  <button
                    className="btn-call video"
                    onClick={() => startOrSwitchCall("video")}
                  >
                    <Video size={14} />
                    <span>Join Video</span>
                  </button>
                  <button
                    className="btn-call voice"
                    onClick={() => startOrSwitchCall("audio")}
                  >
                    <Phone size={14} />
                    <span>Join Voice</span>
                  </button>
                  <button
                    className="btn-ghost"
                    onClick={() => setIncomingCallAlert(null)}
                  >
                    Stay in Text
                  </button>
                </div>
              </div>
            )}

            {callMode !== "chat" && (
              <section className="call-stage-panel">
                <div className="call-grid">
                  <VideoTile
                    stream={localStreamState}
                    label={`${displayName} (You)`}
                    isMuted
                    isVideoActive={
                      isScreenSharing ||
                      (!isCamOff && Boolean(localStreamState?.getVideoTracks().length))
                    }
                    badge={
                      isScreenSharing
                        ? "Screen"
                        : callMode === "audio"
                          ? "Voice"
                          : isCamOff
                            ? "Cam Off"
                            : "HD"
                    }
                    isLocal
                  />

                  {peerSummaries.map((peer) => (
                    <VideoTile
                      key={peer.peerId}
                      stream={peer.remoteStream}
                      label={peer.name}
                      isVideoActive={peer.hasVideo}
                      badge={peer.hasVideo ? "Live" : peer.callMode === "audio" ? "Voice" : "Audio"}
                    />
                  ))}
                </div>

                <div className="control-dock">
                  <button
                    className={`dock-btn ${isMicMuted ? "off" : ""}`}
                    onClick={toggleMic}
                    aria-label={isMicMuted ? "Unmute microphone" : "Mute microphone"}
                  >
                    {isMicMuted ? <MicOff size={15} /> : <Mic size={15} />}
                    <span>{isMicMuted ? "Mic Off" : "Mic On"}</span>
                  </button>
                  <button
                    className={`dock-btn ${isCamOff ? "off" : ""}`}
                    onClick={toggleCamera}
                    aria-label={callMode === "audio" ? "Enable camera" : "Toggle camera"}
                  >
                    {isCamOff ? <VideoOff size={15} /> : <Video size={15} />}
                    <span>
                      {callMode === "audio"
                        ? "Enable Camera"
                        : isCamOff
                          ? "Camera Off"
                          : "Camera On"}
                    </span>
                  </button>
                  <button
                    className={`dock-btn ${isScreenSharing ? "active" : ""}`}
                    onClick={toggleScreenShare}
                    aria-label="Toggle screen sharing"
                  >
                    <MonitorUp size={15} />
                    <span>{isScreenSharing ? "Stop Share" : "Share Screen"}</span>
                  </button>
                  <button
                    className={`dock-btn ${captionsOn ? "active" : ""}`}
                    onClick={toggleCaptions}
                    aria-label="Toggle live captions"
                  >
                    <Captions size={15} />
                    <span>{captionsOn ? "Captions On" : "Captions"}</span>
                  </button>
                  <button className="btn-burn-subtle" onClick={leaveCallToTextOnly}>
                    <PhoneOff size={15} />
                    <span>Leave Call</span>
                  </button>
                </div>
              </section>
            )}

            <div className="chat-feed">
              {messages.length === 0 ? (
                <div className="chat-empty-card">
                  <span className="icon-pill emerald">
                    <ShieldCheck size={18} />
                  </span>
                  <p>
                    All messages travel point-to-point over encrypted WebRTC DataChannels
                    (RAM-only) and burn permanently on <strong>End &amp; Wipe</strong>.
                  </p>
                </div>
              ) : (
                messages.map((msg) => (
                  <div key={msg.id} className={`chat-bubble ${msg.sender}`}>
                    {msg.sender !== "system" && (
                      <span className="chat-sender">{msg.senderName}</span>
                    )}
                    <p>{msg.text}</p>
                    {msg.sender !== "system" && (
                      <span className="chat-time">
                        {new Date(msg.ts).toLocaleTimeString([], {
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </span>
                    )}
                  </div>
                ))
              )}
              <div ref={chatEndRef} />
            </div>

            <form className="chat-composer" onSubmit={handleSendChat}>
              <input
                type="text"
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                placeholder={
                  peerSummaries.length > 0
                    ? `Message ${roomName} (RAM-only P2P)...`
                    : "Invite a peer first to start chatting..."
                }
                disabled={peerSummaries.length === 0}
              />
              <button
                className="btn-primary"
                type="submit"
                disabled={peerSummaries.length === 0 || !chatInput.trim()}
                aria-label="Send message"
              >
                <Send size={15} />
                <span>Send</span>
              </button>
            </form>
          </div>

          {showNotesDrawer && (
            <aside className="side-drawer">
              <div className="drawer-header">
                <div className="modal-title-row">
                  <Sparkles size={15} />
                  <h3>AI Notes (Local Ollama)</h3>
                </div>
                <span className="ram-pill">RAM-Only</span>
              </div>

              <div className="notes-controls">
                <label htmlFor="ollama-model">Local Ollama Model (localhost:11434)</label>
                <div className="inline-row">
                  <select
                    id="ollama-model"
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
                    className="btn-icon"
                    aria-label="Refresh Ollama models"
                    onClick={() => {
                      invoke<string[]>("list_ollama_models")
                        .then((models) => {
                          if (models.length > 0) setOllamaModels(models);
                        })
                        .catch(() => {});
                    }}
                  >
                    <RefreshCw size={14} />
                  </button>
                </div>
                <p className="caption-hint">{captionStatus}</p>
              </div>

              <div className="transcript-list">
                {transcript.length === 0 ? (
                  <p className="chat-empty">
                    Turn on Captions during a call or add manual notes below. All notes live in
                    RAM.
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
                  placeholder="Add RAM-only note..."
                />
                <button
                  className="btn-secondary"
                  type="submit"
                  aria-label="Add manual note"
                >
                  <Plus size={14} />
                  <span>Add</span>
                </button>
              </form>

              <div className="ollama-actions">
                <button
                  type="button"
                  className="btn-primary"
                  onClick={handleSummarizeOllama}
                  disabled={isSummarizing}
                >
                  <Sparkles size={15} />
                  <span>{isSummarizing ? "Summarizing..." : "AI Summarize (Local Ollama)"}</span>
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={handleSaveMarkdownBeforeWipe}
                  disabled={transcript.length === 0 && !aiSummary}
                >
                  {savedNotice ? <Check size={14} /> : <Download size={14} />}
                  <span>{savedNotice ? "Saved .md!" : "Save .md Before Wipe"}</span>
                </button>
              </div>

              {aiError && <p className="ai-error">{aiError}</p>}
              {aiSummary && <pre className="ai-summary-box">{aiSummary}</pre>}
            </aside>
          )}
        </main>
      )}

      {/* INVITE SOMEONE MODAL WITH OPTIONS */}
      {showInviteModal && view === "chat" && (
        <div className="modal-backdrop" onClick={() => setShowInviteModal(false)}>
          <div
            className="modal-card invite-modal"
            role="dialog"
            aria-modal="true"
            aria-label="Invite Someone"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div className="modal-title-row">
                <span className="icon-pill blue">
                  <UserPlus size={17} />
                </span>
                <div>
                  <h3>Invite Someone to {roomName}</h3>
                  <p className="muted">
                    Configure invite options below — codes are single-use and expire
                    automatically.
                  </p>
                </div>
              </div>
              <button
                className="btn-icon"
                onClick={() => setShowInviteModal(false)}
                aria-label="Close invite modal"
              >
                <X size={16} />
              </button>
            </div>

            <div className="invite-options-box">
              <div className="option-row">
                <span className="option-label">Code Expiry:</span>
                <div className="option-pills">
                  <button
                    type="button"
                    className={`pill-btn ${inviteOptions.ttlSecs === 60 ? "active" : ""}`}
                    onClick={() => {
                      const next: InviteOptions = { ...inviteOptions, ttlSecs: 60 };
                      setInviteOptions(next);
                      generateFreshInvite(next).catch(() => {});
                    }}
                  >
                    60 Seconds (Strict)
                  </button>
                  <button
                    type="button"
                    className={`pill-btn ${inviteOptions.ttlSecs === 120 ? "active" : ""}`}
                    onClick={() => {
                      const next: InviteOptions = { ...inviteOptions, ttlSecs: 120 };
                      setInviteOptions(next);
                      generateFreshInvite(next).catch(() => {});
                    }}
                  >
                    2 Minutes
                  </button>
                </div>
              </div>

              <div className="option-row">
                <span className="option-label">Peer Entry Mode:</span>
                <div className="option-pills">
                  <button
                    type="button"
                    className={`pill-btn ${inviteOptions.entryMode === "chat" ? "active" : ""}`}
                    onClick={() => setInviteOptions((o) => ({ ...o, entryMode: "chat" }))}
                  >
                    Text Chat First
                  </button>
                  <button
                    type="button"
                    className={`pill-btn ${inviteOptions.entryMode === "call" ? "active" : ""}`}
                    onClick={() => setInviteOptions((o) => ({ ...o, entryMode: "call" }))}
                  >
                    Auto-Join Active Call
                  </button>
                </div>
              </div>

              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={inviteOptions.allowPeerInvite}
                  onChange={(e) =>
                    setInviteOptions((o) => ({ ...o, allowPeerInvite: e.target.checked }))
                  }
                />
                <span>Allow invited peer to invite others to this chat</span>
              </label>
            </div>

            <div className="invite-tabs">
              <button
                type="button"
                className={`tab-btn ${inviteTab === "code" ? "active" : ""}`}
                onClick={() => setInviteTab("code")}
              >
                <KeyRound size={14} />
                <span>Ephemeral Code</span>
              </button>
              <button
                type="button"
                className={`tab-btn ${inviteTab === "lan" ? "active" : ""}`}
                onClick={() => setInviteTab("lan")}
              >
                <Wifi size={14} />
                <span>Nearby LAN ({lanPeers.length})</span>
              </button>
              <button
                type="button"
                className={`tab-btn ${inviteTab === "manual" ? "active" : ""}`}
                onClick={() => setInviteTab("manual")}
              >
                <span>Manual SDP</span>
              </button>
            </div>

            {inviteTab === "code" && (
              <div className="invite-tab-body">
                <div className="panel-header">
                  <div>
                    <p className="status-line">{inviteStatus}</p>
                    {inviteExpired && (
                      <p className="ai-error">
                        Previous code expired. Generate a fresh code to invite someone.
                      </p>
                    )}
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
                  <span className="invite-code">
                    {inviteExpired ? "EXPIRED" : inviteCode || "ghostmeet://GM-....-...."}
                  </span>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={!inviteCode || inviteExpired}
                    onClick={() => {
                      navigator.clipboard.writeText(inviteCode).catch(() => {});
                      setCopiedCode(true);
                      window.setTimeout(() => setCopiedCode(false), 1800);
                    }}
                  >
                    {copiedCode ? <Check size={14} /> : <Copy size={14} />}
                    <span>{copiedCode ? "Copied!" : "Copy Code"}</span>
                  </button>
                </div>

                <div className="panel-footer">
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => generateFreshInvite(inviteOptions)}
                  >
                    <RefreshCw size={14} />
                    <span>Generate Fresh Code</span>
                  </button>
                </div>
              </div>
            )}

            {inviteTab === "lan" && (
              <div className="invite-tab-body">
                <div className="lan-tab-bar">
                  <span className="muted">
                    {lanPeers.length === 0
                      ? "Scanning UDP + mDNS on local network..."
                      : `${lanPeers.length} peer${lanPeers.length === 1 ? "" : "s"} nearby`}
                  </span>
                  <button
                    type="button"
                    className="btn-secondary btn-rescan"
                    onClick={handleRescanLan}
                  >
                    <RefreshCw size={13} />
                    <span>Rescan Wi-Fi</span>
                  </button>
                </div>
                {lanPeers.length === 0 ? (
                  <p className="lan-empty">
                    No nearby GhostMeet peers found on Wi-Fi yet. Keep both apps open on the
                    same LAN.
                  </p>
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
                          type="button"
                          className="btn-primary"
                          onClick={() => handleInviteLanPeer(peer)}
                        >
                          <span>Invite to Chat</span>
                          <ArrowRight size={14} />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {inviteTab === "manual" && (
              <div className="invite-tab-body fallback-body">
                <label>1. Copy Offer SDP &amp; send to peer:</label>
                <div className="inline-row">
                  <textarea readOnly value={manualOfferToken} placeholder="Generating offer..." />
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={!manualOfferToken}
                    onClick={() => {
                      navigator.clipboard.writeText(manualOfferToken).catch(() => {});
                      setCopiedManual(true);
                      window.setTimeout(() => setCopiedManual(false), 1600);
                    }}
                  >
                    {copiedManual ? <Check size={14} /> : <Copy size={14} />}
                    <span>{copiedManual ? "Copied" : "Copy Offer"}</span>
                  </button>
                </div>

                <label>2. Paste Guest&apos;s Answer SDP:</label>
                <textarea
                  value={manualAnswerToken}
                  onChange={(e) => setManualAnswerToken(e.target.value)}
                  placeholder="Paste answer token from peer..."
                />
                <button
                  type="button"
                  className="btn-primary"
                  disabled={!manualAnswerToken.trim()}
                  onClick={handleHostApplyManualAnswer}
                >
                  Connect Peer
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
