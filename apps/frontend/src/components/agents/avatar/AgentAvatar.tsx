import { useCallback, useEffect, useId, useRef, useState, type CSSProperties } from "react";
import { ActionIcon } from "../../ActionIcon";
import type { AgentAvatarPortraitId } from "../../code-view/agents/agent-types";
import {
  isDocumentVisible,
  isReducedMotionPreferred,
  nextAmbientIntervalMs,
  releaseAmbientSlot,
  tryAcquireAmbientSlot,
} from "./avatar-motion-scheduler";
import { getAvatarPortraitSpec } from "./avatar-registry";
import "./agent-avatar.css";

export type AgentAvatarSize = "xs" | "sm" | "md" | "lg" | "xl" | "xxl";
export type AgentAvatarBadge = "star" | "running" | "unread" | "error" | null;

export interface AgentAvatarProps {
  portraitId: AgentAvatarPortraitId;
  size?: AgentAvatarSize;
  badge?: AgentAvatarBadge;
  /** Enables calm periodic idle micro-expressions (intended for hero/spotlight placements). */
  ambient?: boolean;
  /** Incrementing signal from a parent container (e.g. roster row hover) to trigger one quiet play. */
  motionSignal?: number;
  /** Incrementing tick during a randomize slot-reel roll to animate each incoming frame inside the Squircle mask. */
  rollTick?: number;
  className?: string;
}

const MOTION_ELIGIBLE_SIZES = new Set<AgentAvatarSize>(["md", "lg", "xl", "xxl"]);
const RUNNING_INTERVAL_MS = 5_500;
const HOVER_COOLDOWN_MS = 650;
const PLACEHOLDER_ICONS = { historical: "badge", prehistoric: "globe", mythic: "ai" } as const;

export function AgentAvatar({
  portraitId,
  size = "md",
  badge = null,
  ambient = false,
  motionSignal,
  rollTick,
  className = "",
}: AgentAvatarProps) {
  const portrait = getAvatarPortraitSpec(portraitId);
  const ownerId = useId();
  const canAnimate = Boolean(portrait.motionSrc) && MOTION_ELIGIBLE_SIZES.has(size);
  const isRunning = badge === "running";

  const [playingPortraitId, setPlayingPortraitId] = useState<AgentAvatarPortraitId | null>(null);
  const [readyPortraitId, setReadyPortraitId] = useState<AgentAvatarPortraitId | null>(null);
  const isPlaying = canAnimate && playingPortraitId === portraitId;
  const videoReady = isPlaying && readyPortraitId === portraitId;

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const lastEndedAtRef = useRef(0);
  const prevPortraitIdRef = useRef(portraitId);
  const prevSignalRef = useRef(motionSignal);

  const stopPlayback = useCallback(() => {
    setPlayingPortraitId(null);
    setReadyPortraitId(null);
    lastEndedAtRef.current = Date.now();
    releaseAmbientSlot(ownerId);
  }, [ownerId]);

  const startPlayback = useCallback((mode: "interactive" | "running" | "ambient") => {
    if (!canAnimate || !isDocumentVisible() || isReducedMotionPreferred()) {
      return;
    }
    if (mode === "interactive" && Date.now() - lastEndedAtRef.current < HOVER_COOLDOWN_MS) {
      return;
    }
    if (mode === "ambient" && !tryAcquireAmbientSlot(ownerId)) {
      return;
    }
    setReadyPortraitId(null);
    setPlayingPortraitId(portraitId);
  }, [canAnimate, ownerId, portraitId]);

  // Trigger playback whenever the mounted <video> element becomes active
  useEffect(() => {
    if (!isPlaying) return;
    const video = videoRef.current;
    if (!video) return;
    video.currentTime = 0;
    if (typeof video.play === "function") {
      void Promise.resolve(video.play()).catch(() => {
        stopPlayback();
      });
    }
  }, [isPlaying, portraitId, stopPlayback]);

  // Pause & release immediately if tab/window goes hidden or component unmounts
  useEffect(() => {
    if (!canAnimate) return;
    const handleVisibility = () => {
      if (!isDocumentVisible()) {
        stopPlayback();
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibility);
      releaseAmbientSlot(ownerId);
    };
  }, [canAnimate, ownerId, stopPlayback]);

  // Play one welcoming micro-expression when a spotlight/hero portrait switches character
  useEffect(() => {
    if (prevPortraitIdRef.current !== portraitId) {
      prevPortraitIdRef.current = portraitId;
      if (ambient && canAnimate) {
        const timer = window.setTimeout(() => {
          startPlayback("interactive");
        }, 120);
        return () => window.clearTimeout(timer);
      }
      releaseAmbientSlot(ownerId);
    }
    return undefined;
  }, [portraitId, ambient, canAnimate, ownerId, startPlayback]);

  // Allow parent controls (e.g. hovering a full roster button) to trigger one quiet play
  useEffect(() => {
    if (motionSignal !== undefined && motionSignal !== prevSignalRef.current) {
      prevSignalRef.current = motionSignal;
      if (!isPlaying) {
        const timer = window.setTimeout(() => {
          startPlayback("interactive");
        }, 0);
        return () => window.clearTimeout(timer);
      }
    }
    return undefined;
  }, [motionSignal, isPlaying, startPlayback]);

  // Calm periodic micro-expression while actively running
  useEffect(() => {
    if (!isRunning || !canAnimate) return;
    const initialTimer = window.setTimeout(() => {
      startPlayback("running");
    }, 280);
    const interval = window.setInterval(() => {
      startPlayback("running");
    }, RUNNING_INTERVAL_MS);
    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(interval);
    };
  }, [isRunning, canAnimate, startPlayback]);

  // Quiet single-slot ambient idle blink/glance for spotlight hero placements
  useEffect(() => {
    if (!ambient || isRunning || !canAnimate) return;
    let timerId: number | null = null;
    const scheduleNext = () => {
      timerId = window.setTimeout(() => {
        startPlayback("ambient");
        scheduleNext();
      }, nextAmbientIntervalMs());
    };
    scheduleNext();
    return () => {
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [ambient, isRunning, canAnimate, startPlayback]);

  const handleMouseEnter = () => {
    if (canAnimate && !isPlaying) {
      startPlayback("interactive");
    }
  };

  return (
    <span
      className={`agent-avatar agent-avatar--${size} ${isRunning ? "agent-avatar--is-running" : ""} ${isPlaying ? "agent-avatar--is-playing" : ""} ${className}`.trim()}
      style={{ "--avatar-backdrop": portrait.backgroundColor } as CSSProperties}
      aria-hidden="true"
      onMouseEnter={handleMouseEnter}
    >
      <span
        className={`agent-avatar-frame agent-avatar-tone--${portrait.id} ${portrait.isHidden ? "agent-avatar-frame--hidden" : ""}`.trim()}
        data-placeholder={portrait.placeholder}
      >
        {portrait.placeholder ? (
          <ActionIcon name={PLACEHOLDER_ICONS[portrait.placeholder]} className="agent-avatar-placeholder-icon" />
        ) : (
          <img
            key={rollTick ?? 0}
            src={portrait.src}
            alt=""
            className={`agent-avatar-img ${rollTick ? "agent-avatar-img--reel" : ""}`.trim()}
            decoding="async"
            draggable={false}
          />
        )}
        {isPlaying && portrait.motionSrc && (
          <video
            ref={videoRef}
            src={portrait.motionSrc}
            poster={portrait.src}
            className="agent-avatar-video"
            data-ready={videoReady ? "true" : "false"}
            muted
            playsInline
            preload="auto"
            disablePictureInPicture
            onPlaying={() => setReadyPortraitId(portraitId)}
            onEnded={stopPlayback}
            onError={stopPlayback}
          />
        )}
      </span>
      {badge === "star" && (
        <span className="agent-avatar-badge agent-avatar-badge--star">
          <svg viewBox="0 0 12 12" focusable="false">
            <path d="M6 1.2L7.45 4.14L10.7 4.61L8.35 6.9L8.9 10.14L6 8.61L3.1 10.14L3.65 6.9L1.3 4.61L4.55 4.14L6 1.2Z" />
          </svg>
        </span>
      )}
      {badge === "running" && (
        <span className="agent-avatar-badge agent-avatar-badge--running" />
      )}
      {badge === "unread" && (
        <span className="agent-avatar-badge agent-avatar-badge--unread" />
      )}
      {badge === "error" && (
        <span className="agent-avatar-badge agent-avatar-badge--error" />
      )}
    </span>
  );
}
