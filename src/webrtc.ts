export const ICE_SERVERS: RTCConfiguration = {
  iceCandidatePoolSize: 4,
  iceServers: [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
    { urls: "stun:stun.cloudflare.com:3478" },
    { urls: "stun:openrelay.metered.ca:80" },
    {
      urls: [
        "turn:openrelay.metered.ca:80",
        "turn:openrelay.metered.ca:443",
        "turn:openrelay.metered.ca:443?transport=tcp",
        "turns:openrelay.metered.ca:443?transport=tcp",
      ],
      username: "openrelayproject",
      credential: "openrelayproject",
    },
  ],
};

export type CallMode = "chat" | "audio" | "video";

export interface InviteOptions {
  ttlSecs: 60 | 120;
  entryMode: "chat" | "call";
  allowPeerInvite: boolean;
}

export interface PeerSummary {
  peerId: string;
  name: string;
  callMode: CallMode;
  hasVideo: boolean;
  remoteStream: MediaStream | null;
}

export type GhostChannelMessage =
  | {
      type: "hello";
      peerId: string;
      name: string;
      roomName: string;
      isGroup: boolean;
      callMode: CallMode;
      allowPeerInvite: boolean;
    }
  | { type: "peer-list"; peers: Array<{ peerId: string; name: string }> }
  | {
      type: "mesh-signal";
      from: string;
      fromName: string;
      to: string;
      sdp: RTCSessionDescriptionInit;
    }
  | {
      type: "chat";
      id: string;
      senderId: string;
      senderName: string;
      text: string;
      ts: number;
    }
  | { type: "caption"; speaker: string; text: string; ts: number }
  | { type: "call-state"; peerId: string; name: string; mode: CallMode }
  | { type: "renegotiate"; from: string; sdp: RTCSessionDescriptionInit }
  | { type: "ice"; from: string; candidate: RTCIceCandidateInit }
  | { type: "burn"; from: string; fromName: string };

export interface ChatMessage {
  id: string;
  sender: "me" | "peer" | "system";
  senderName: string;
  text: string;
  ts: number;
}

export interface TranscriptItem {
  id: string;
  speaker: string;
  text: string;
  ts: number;
}

export interface LoopbackSession {
  pcA: RTCPeerConnection;
  pcB: RTCPeerConnection;
  dcA: RTCDataChannel;
  remoteStream: MediaStream;
  attachMedia: (stream: MediaStream) => Promise<void>;
  detachMedia: () => Promise<void>;
  replaceVideoTrack: (track: MediaStreamTrack | null) => Promise<void>;
  close: () => void;
}

/**
 * Gently boosts globally routable IPv6 candidates (2xxx:/3xxx:) without disturbing IPv4
 * or elevating non-routable link-local (fe80::) / ULA addresses.
 */
export function prioritizeIpv6Sdp(sdp: string): string {
  const usesCrlf = sdp.includes("\r\n");
  const lines = sdp.split(/\r?\n/);

  const rewritten = lines.map((line) => {
    if (!line.startsWith("a=candidate:")) {
      return line;
    }

    const parts = line.split(" ");
    if (parts.length < 6) {
      return line;
    }

    const priority = Number.parseInt(parts[3], 10);
    const address = parts[4];
    if (!Number.isFinite(priority) || !address) {
      return line;
    }

    if (/^[23][0-9a-f]{0,3}:/i.test(address)) {
      const boosted = Math.min(2147483647, priority + 50000);
      parts[3] = String(boosted);
    }

    return parts.join(" ");
  });

  return rewritten.join(usesCrlf ? "\r\n" : "\n");
}

export function waitForIceGathering(
  pc: RTCPeerConnection,
  timeoutMs = 3000,
  lanOnly = false
): Promise<RTCSessionDescriptionInit> {
  return new Promise((resolve, reject) => {
    const finalize = () => {
      const desc = pc.localDescription;
      if (!desc) {
        reject(new Error("Local WebRTC description is unavailable"));
        return;
      }
      resolve({
        type: desc.type,
        sdp: prioritizeIpv6Sdp(desc.sdp),
      });
    };

    if (pc.iceGatheringState === "complete" && pc.localDescription) {
      finalize();
      return;
    }

    let settled = false;
    let settleTimer: number | null = null;
    let hasHost = false;
    let hasSrflx = false;
    let hasRelay = false;

    const done = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(hardTimer);
      if (settleTimer !== null) {
        window.clearTimeout(settleTimer);
        settleTimer = null;
      }
      pc.removeEventListener("icegatheringstatechange", onStateChange);
      pc.removeEventListener("icecandidate", onCandidate);
      finalize();
    };

    const scheduleSettle = (delayMs: number) => {
      if (settleTimer !== null) {
        window.clearTimeout(settleTimer);
      }
      settleTimer = window.setTimeout(done, delayMs);
    };

    const effectiveCap = lanOnly ? Math.min(timeoutMs, 900) : timeoutMs;
    const hardTimer = window.setTimeout(done, effectiveCap);

    const onStateChange = () => {
      if (pc.iceGatheringState === "complete" && pc.localDescription) {
        done();
      }
    };

    const onCandidate = (event: RTCPeerConnectionIceEvent) => {
      if (!event.candidate && pc.localDescription) {
        done();
        return;
      }
      const cand = event.candidate;
      if (!cand) return;

      const raw = cand.candidate || "";
      const cType =
        cand.type ||
        (raw.includes(" typ relay ")
          ? "relay"
          : raw.includes(" typ srflx ")
            ? "srflx"
            : raw.includes(" typ host ")
              ? "host"
              : "");

      if (lanOnly) {
        if (cType === "host" && !hasHost) {
          hasHost = true;
          scheduleSettle(250);
        }
        return;
      }

      if (cType === "srflx") {
        hasSrflx = true;
      } else if (cType === "relay") {
        hasRelay = true;
      }

      if (hasSrflx && hasRelay) {
        scheduleSettle(250);
      } else if (hasSrflx && settleTimer === null) {
        scheduleSettle(1100);
      }
    };

    pc.addEventListener("icegatheringstatechange", onStateChange);
    pc.addEventListener("icecandidate", onCandidate);
  });
}

export async function getAudioOnlyStream(): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) {
    return new MediaStream();
  }
  try {
    return await navigator.mediaDevices.getUserMedia({
      video: false,
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch {
    try {
      return await navigator.mediaDevices.getUserMedia({ video: false, audio: true });
    } catch {
      return new MediaStream();
    }
  }
}

export async function getLocalMediaStream(): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) {
    return new MediaStream();
  }

  const audioConstraints: MediaTrackConstraints = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  };

  try {
    return await navigator.mediaDevices.getUserMedia({
      video: {
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        frameRate: { ideal: 30 },
      },
      audio: audioConstraints,
    });
  } catch {
    try {
      return await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 30 },
        },
        audio: audioConstraints,
      });
    } catch {
      try {
        return await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
      } catch {
        return getAudioOnlyStream();
      }
    }
  }
}

export function encodeSdpToken(desc: RTCSessionDescriptionInit): string {
  return btoa(unescape(encodeURIComponent(JSON.stringify(desc))));
}

export function decodeSdpToken(token: string): RTCSessionDescriptionInit {
  const cleaned = token.trim();
  const parsed = JSON.parse(decodeURIComponent(escape(atob(cleaned)))) as RTCSessionDescriptionInit;
  if (!parsed || !parsed.type || !parsed.sdp) {
    throw new Error("Invalid SDP token format");
  }
  return {
    type: parsed.type,
    sdp: prioritizeIpv6Sdp(parsed.sdp),
  };
}

/**
 * Starts a chat-first in-memory WebRTC DataChannel loopback with on-demand
 * media attach/detach renegotiation so users can verify chat first, then click Voice or Video.
 */
export async function createSoloLoopback(
  onRemoteStream: (stream: MediaStream, hasVideo: boolean) => void,
  onChannelMessage: (msg: GhostChannelMessage) => void,
  onConnected: () => void
): Promise<LoopbackSession> {
  const pcA = new RTCPeerConnection(ICE_SERVERS);
  const pcB = new RTCPeerConnection(ICE_SERVERS);
  let remoteStream = new MediaStream();
  let dcBRef: RTCDataChannel | null = null;
  let videoSender: RTCRtpSender | null = null;
  let audioSender: RTCRtpSender | null = null;

  pcB.ontrack = (event) => {
    if (event.streams && event.streams[0]) {
      event.streams[0].getTracks().forEach((track) => {
        if (!remoteStream.getTracks().some((t) => t.id === track.id)) {
          remoteStream.addTrack(track);
        }
      });
    } else if (!remoteStream.getTracks().some((t) => t.id === event.track.id)) {
      remoteStream.addTrack(event.track);
    }

    event.track.onended = () => {
      const liveVideo = remoteStream
        .getVideoTracks()
        .some((t) => t.readyState === "live" && t.enabled);
      onRemoteStream(remoteStream, liveVideo);
    };

    const hasVideo = remoteStream.getVideoTracks().length > 0;
    onRemoteStream(remoteStream, hasVideo);
  };

  pcA.onicecandidate = (ev) => {
    if (ev.candidate && pcB.signalingState !== "closed") {
      pcB.addIceCandidate(ev.candidate).catch(() => {});
    }
  };

  pcB.onicecandidate = (ev) => {
    if (ev.candidate && pcA.signalingState !== "closed") {
      pcA.addIceCandidate(ev.candidate).catch(() => {});
    }
  };

  const dcA = pcA.createDataChannel("ghostmeet-loopback", { ordered: true });
  dcA.onopen = () => onConnected();
  dcA.onmessage = (ev) => {
    try {
      const parsed = JSON.parse(String(ev.data)) as GhostChannelMessage;
      onChannelMessage(parsed);
    } catch {
      // Ignore malformed loopback frame
    }
  };

  pcB.ondatachannel = (ev) => {
    const dcB = ev.channel;
    dcBRef = dcB;
    dcB.onmessage = (msgEv) => {
      try {
        const parsed = JSON.parse(String(msgEv.data)) as GhostChannelMessage;
        if (parsed.type === "chat" && dcB.readyState === "open") {
          const echo: GhostChannelMessage = {
            type: "chat",
            id: crypto.randomUUID(),
            senderId: "loopback-peer",
            senderName: "Loopback Echo",
            text: parsed.text,
            ts: Date.now(),
          };
          dcB.send(JSON.stringify(echo));
        }
      } catch {
        // Ignore malformed loopback frame
      }
    };
  };

  const renegotiate = async () => {
    if (pcA.signalingState === "closed" || pcB.signalingState === "closed") return;
    const offer = await pcA.createOffer();
    await pcA.setLocalDescription(offer);
    await pcB.setRemoteDescription(offer);
    const answer = await pcB.createAnswer();
    await pcB.setLocalDescription(answer);
    await pcA.setRemoteDescription(answer);
  };

  await renegotiate();

  const attachMedia = async (stream: MediaStream) => {
    let needsRenegotiate = false;
    const videoTrack = stream.getVideoTracks()[0] ?? null;
    const audioTrack = stream.getAudioTracks()[0] ?? null;

    if (videoSender) {
      await videoSender.replaceTrack(videoTrack);
    } else if (videoTrack) {
      videoSender = pcA.addTrack(videoTrack, stream);
      needsRenegotiate = true;
    }

    if (audioSender) {
      await audioSender.replaceTrack(audioTrack);
    } else if (audioTrack) {
      audioSender = pcA.addTrack(audioTrack, stream);
      needsRenegotiate = true;
    }

    if (needsRenegotiate) {
      await renegotiate();
    }
  };

  const detachMedia = async () => {
    let needsRenegotiate = false;
    if (videoSender) {
      pcA.removeTrack(videoSender);
      videoSender = null;
      needsRenegotiate = true;
    }
    if (audioSender) {
      pcA.removeTrack(audioSender);
      audioSender = null;
      needsRenegotiate = true;
    }
    remoteStream.getTracks().forEach((t) => t.stop());
    remoteStream = new MediaStream();
    if (needsRenegotiate) {
      await renegotiate();
    }
    onRemoteStream(remoteStream, false);
  };

  const replaceVideoTrack = async (track: MediaStreamTrack | null) => {
    if (videoSender) {
      await videoSender.replaceTrack(track);
    } else if (track) {
      videoSender = pcA.addTrack(track, new MediaStream([track]));
      await renegotiate();
    }
  };

  const close = () => {
    dcA.onopen = null;
    dcA.onmessage = null;
    dcA.onclose = null;
    if (dcBRef) {
      dcBRef.onmessage = null;
      dcBRef.onclose = null;
      try {
        dcBRef.close();
      } catch {
        // Ignore
      }
    }
    try {
      dcA.close();
    } catch {
      // Ignore
    }
    pcA.onicecandidate = null;
    pcB.onicecandidate = null;
    pcB.ontrack = null;
    pcB.ondatachannel = null;
    try {
      pcA.close();
      pcB.close();
    } catch {
      // Ignore
    }
    remoteStream.getTracks().forEach((t) => t.stop());
  };

  return {
    pcA,
    pcB,
    dcA,
    remoteStream,
    attachMedia,
    detachMedia,
    replaceVideoTrack,
    close,
  };
}
