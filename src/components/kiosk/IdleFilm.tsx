"use client";

import { useEffect, useRef, useState } from "react";
import { FILM_CLOSE_MS, IDLE_FILM } from "./idleFilm";

const RETRY_MS = 60_000;

/** Downloads the film once and keeps it in memory, so replays use no data and also work while the network is down. */
export function useIdleFilm(): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    let made: string | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const res = await fetch(IDLE_FILM.src);
        if (!res.ok) throw new Error(String(res.status));
        const blob = await res.blob();
        if (!alive) return;
        made = URL.createObjectURL(blob);
        setUrl(made);
      } catch {
        if (alive) retry = setTimeout(load, RETRY_MS);
      }
    };
    void load();
    return () => {
      alive = false;
      clearTimeout(retry);
      if (made) URL.revokeObjectURL(made);
    };
  }, []);
  return url;
}

/** Full-screen, silent, looping. KioskApp closes it on the first touch, click or key. */
export function IdleFilm({ url, closing, onFail }: { url: string; closing: boolean; onFail: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const fail = useRef(onFail);
  useEffect(() => {
    fail.current = onFail;
  });
  useEffect(() => {
    let alive = true;
    video.current?.play().catch(() => alive && fail.current());
    return () => {
      alive = false;
    };
  }, []);
  return (
    <div
      data-kiosk-film
      className="absolute inset-0 z-50 cursor-none transition-opacity ease-out"
      style={{ opacity: playing && !closing ? 1 : 0, transitionDuration: `${closing ? FILM_CLOSE_MS - 50 : 600}ms` }}
    >
      <video ref={video} src={url} muted loop playsInline preload="auto" className="h-full w-full object-cover" onPlaying={() => setPlaying(true)} onError={() => fail.current()} aria-label="How PrintBar works" />
    </div>
  );
}
