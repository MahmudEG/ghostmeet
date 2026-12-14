import { useEffect, useRef } from "react";
import { Mic, MonitorUp, Video, VideoOff } from "lucide-react";

interface VideoTileProps {
  stream: MediaStream | null;
  label: string;
  isMuted?: boolean;
  isVideoActive: boolean;
  badge?: string;
  isLocal?: boolean;
}

function initialsFor(label: string): string {
  const parts = label.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "GM";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
}

export function VideoTile({
  stream,
  label,
  isMuted = false,
  isVideoActive,
  badge,
  isLocal = false,
}: VideoTileProps) {
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    if (el.srcObject !== stream) {
      el.srcObject = stream;
    }
  }, [stream, isVideoActive]);

  const BadgeIcon =
    badge === "Screen"
      ? MonitorUp
      : badge === "Voice" || badge === "Audio"
        ? Mic
        : isVideoActive
          ? Video
          : VideoOff;

  return (
    <div className={`video-tile ${isLocal ? "local" : "remote"}`}>
      <video
        ref={videoRef}
        className={`tile-video ${isVideoActive ? "visible" : "hidden"}`}
        autoPlay
        playsInline
        muted={isMuted}
      />

      {!isVideoActive && (
        <div className="tile-avatar">
          <div className="avatar-ring">
            <div className="avatar-circle">{initialsFor(label)}</div>
          </div>
          <span className="avatar-hint">
            <BadgeIcon size={13} strokeWidth={1.8} />
            {badge || "Voice"}
          </span>
        </div>
      )}

      <div className="tile-scrim" />

      <div className="tile-footer">
        <span className="tile-label">{label}</span>
        {badge && (
          <span className={`tile-badge ${isVideoActive ? "live" : ""}`}>
            <BadgeIcon size={12} strokeWidth={1.8} />
            {badge}
          </span>
        )}
      </div>
    </div>
  );
}
