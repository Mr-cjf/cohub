/** 宿主 React 18：video → 已解码 poster → 已解码社区帧 → MIT 原生。 */
import React, { createElement as h, useEffect, useRef, useState } from "react";
import type { OfficeIdleClipHostProps } from "../../../vendor/claude-office/src/officeSpriteOverride";
import { useDecodedImages } from "./decoded-images";

export function AnimatedIdleSkin({ clip, name, color, playing, state, fallback: base }: OfficeIdleClipHostProps & { clip: { clipId?: string } }) {
  const hostRef = useRef<HTMLSpanElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [visible, setVisible] = useState(true);
  const [hidden, setHidden] = useState(() => typeof document !== "undefined" && document.hidden);
  const [failed, setFailed] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [reduced, setReduced] = useState(() => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches);
  const posters = useDecodedImages(clip.posterUrl ? [clip.posterUrl] : []);
  const poster = posters.get(clip.posterUrl);
  const live = !!clip.videoUrl && playing && !failed && !reduced && visible && !hidden;
  const shown = (live && ready) || !!poster;

  useEffect(() => {
    const change = () => setHidden(document.hidden);
    document.addEventListener("visibilitychange", change);
    return () => document.removeEventListener("visibilitychange", change);
  }, []);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const media = matchMedia("(prefers-reduced-motion: reduce)");
    const change = () => setReduced(media.matches);
    change(); media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  useEffect(() => {
    const host = hostRef.current;
    if (!host || typeof IntersectionObserver !== "function") return;
    const observer = new IntersectionObserver(entries => entries.forEach(entry => setVisible(entry.isIntersecting)), { threshold: 0 });
    observer.observe(host); return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const retry = () => { setFailed(null); setReady(false); setAttempt(n => n + 1); };
    window.addEventListener("online", retry); window.addEventListener("focus", retry);
    return () => { window.removeEventListener("online", retry); window.removeEventListener("focus", retry); };
  }, []);
  useEffect(() => { setFailed(null); setReady(false); setAttempt(0); }, [clip.videoUrl, playing]);
  useEffect(() => {
    if (!failed || attempt >= 5) return;
    const timer = setTimeout(() => { setFailed(null); setReady(false); setAttempt(n => n + 1); }, 3000);
    return () => clearTimeout(timer);
  }, [failed, attempt]);
  useEffect(() => {
    setReady(false);
    const video = videoRef.current;
    if (!live || !video) return;
    let cancelled = false;
    try { video.play()?.catch(() => { if (!cancelled) setFailed("autoplay"); }); }
    catch { setFailed("unsupported"); }
    return () => {
      cancelled = true;
      try { video.pause(); video.removeAttribute("src"); video.load(); } catch { /* 已分离 */ }
    };
  }, [live, clip.videoUrl, attempt]);
  const videoUrl = attempt ? `${clip.videoUrl}${clip.videoUrl.includes("?") ? "&" : "?"}cohubRetry=${attempt}` : clip.videoUrl;
  return h("span", { style: { display: "contents" }, "data-clip-state": state, "data-clip-fallback": failed },
    !shown ? base : null,
    h("span", { ref: hostRef,
      className: "char-sprite char-idle-clip", role: shown ? "img" : undefined, "aria-label": shown ? name : undefined,
      "data-clip-id": clip.clipId ?? "deepseek-idle", "data-clip-playing": live ? "true" : "false",
      style: { ...clip.style, display: shown ? "block" : "none", imageRendering: "auto", background: "none",
        transform: clip.mirror ? "scaleX(-1)" : "none", filter: `drop-shadow(0 0 1px ${color}) drop-shadow(0 0 0.5px #000)` },
    },
      poster ? h("img", { src: poster, alt: "", draggable: false, "data-clip-poster": "true",
        style: { position: "absolute", inset: 0, width: "100%", height: "100%", display: "block", objectFit: "contain" } }) : null,
      live ? h("video", { key: videoUrl, ref: videoRef, src: videoUrl, autoPlay: true, loop: true, muted: true,
        playsInline: true, preload: "auto", disablePictureInPicture: true, "aria-hidden": "true", "data-clip-video": "true",
        onPlaying: () => setReady(true), onError: () => { setReady(false); setFailed("error"); },
        style: { position: "absolute", inset: 0, width: "100%", height: "100%", opacity: ready ? 1 : 0, objectFit: "contain", background: "transparent" },
      }) : null,
    ),
  );
}
export default AnimatedIdleSkin;
