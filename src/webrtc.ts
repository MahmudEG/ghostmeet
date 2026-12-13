export const ICE_SERVERS: RTCConfiguration = {
  iceServers: [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
    { urls: "stun:stun2.l.google.com:19302" },
  ],
};

export type GhostChannelMessage =
  | { type: "chat"; id: string; text: string; ts: number }
  | { type: "caption"; text: string; ts: number }
  | { type: "burn" };

export interface ChatMessage {
  id: string;
  sender: "me" | "peer";
  text: string;
  ts: number;
}

export interface TranscriptItem {
  id: string;
  speaker: "You" | "Peer";
  text: string;
  ts: number;
}

export interface LoopbackSession {
  pcA: RTCPeerConnection;
  pcB: RTCPeerConnection;
  dcA: RTCDataChannel;
  videoSender: RTCRtpSender | null;
  remoteStream: MediaStream;
  close: () => void;
}

/**
 * Rewrites ICE candidate priorities in SDP so IPv6 candidates (which contain ':' in the IP
 * address token) are preferred ahead of IPv4 candidates during connectivity checks.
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

    if (address.includes(":")) {
      const boosted = Math.min(2147483647, Math.max(priority, 2000000000) + 100000000);
      parts[3] = String(boosted);
    } else {
      const lowered = Math.max(1, Math.min(priority, 1900000000));
      parts[3] = String(lowered);
    }

    return parts.join(" ");
  });

  return rewritten.join(usesCrlf ? "\r\n" : "\n");
}

export function waitForIceGathering(
  pc: RTCPeerConnection,
  timeoutMs = 4000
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
    const done = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", onStateChange);
      pc.removeEventListener("icecandidate", onCandidate);
      finalize();
    };

    const timer = window.setTimeout(done, timeoutMs);

    const onStateChange = () => {
      if (pc.iceGatheringState === "complete" && pc.localDescription) {
        done();
      }
    };

    const onCandidate = (event: RTCPeerConnectionIceEvent) => {
      if (!event.candidate && pc.localDescription) {
        done();
      }
    };

    pc.addEventListener("icegatheringstatechange", onStateChange);
    pc.addEventListener("icecandidate", onCandidate);
  });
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
        try {
          return await navigator.mediaDevices.getUserMedia({ video: false, audio: true });
        } catch {
          return new MediaStream();
        }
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
 * Wires two in-memory RTCPeerConnection instances together locally so users can
 * test HD video, audio, screen share, DataChannel chat, captions, and Ollama notes solo.
 */
export async function createSoloLoopback(
  localStream: MediaStream,
  onRemoteStream: (stream: MediaStream, hasVideo: boolean) => void,
  onChannelMessage: (msg: GhostChannelMessage) => void,
  onConnected: () => void
): Promise<LoopbackSession> {
  const pcA = new RTCPeerConnection(ICE_SERVERS);
  const pcB = new RTCPeerConnection(ICE_SERVERS);
  const remoteStream = new MediaStream();
  let dcBRef: RTCDataChannel | null = null;

  let videoSender: RTCRtpSender | null = null;
  const videoTracks = localStream.getVideoTracks();
  if (videoTracks.length > 0) {
    videoSender = pcA.addTrack(videoTracks[0], localStream);
  } else {
    videoSender = pcA.addTransceiver("video", { direction: "sendrecv" }).sender;
  }

  const audioTracks = localStream.getAudioTracks();
  if (audioTracks.length > 0) {
    pcA.addTrack(audioTracks[0], localStream);
  }

  pcB.ontrack = (event) => {
    if (event.streams && event.streams[0]) {
      event.streams[0].getTracks().forEach((track) => {
        if (!remoteStream.getTracks().some((t) => t.id === track.id)) {
          remoteStream.addTrack(track);
        }
      });
    } else {
      remoteStream.addTrack(event.track);
    }
    onRemoteStream(remoteStream, remoteStream.getVideoTracks().length > 0);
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
            text: `[Loopback Echo] ${parsed.text}`,
            ts: Date.now(),
          };
          dcB.send(JSON.stringify(echo));
        }
      } catch {
        // Ignore malformed loopback frame
      }
    };
  };

  const offer = await pcA.createOffer();
  await pcA.setLocalDescription(offer);
  await pcB.setRemoteDescription(offer);

  const answer = await pcB.createAnswer();
  await pcB.setLocalDescription(answer);
  await pcA.setRemoteDescription(answer);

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

  return { pcA, pcB, dcA, videoSender, remoteStream, close };
}
