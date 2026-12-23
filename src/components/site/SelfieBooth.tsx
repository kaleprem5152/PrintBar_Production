"use client";

import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/ui/Icon";
import { FRAME, frameDots, frameFit, SELFIE_CONSENT } from "@/lib/selfie";
import { SUPPORT } from "./site-config";

type Photo = { blob: Blob; url: string };
type Step =
  | { name: "closed" | "starting" | "live" }
  | { name: "no-camera"; message: string }
  | { name: "review"; photo: Photo; sending: boolean; error?: string }
  | { name: "done"; code: string };

const PRIMARY =
  "inline-flex h-12 items-center justify-center gap-2 rounded-full bg-ink px-6 text-[15px] font-semibold text-paper transition hover:bg-ink-2 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40";
const SECONDARY =
  "inline-flex h-12 items-center justify-center rounded-full border border-ink/15 bg-white px-6 text-[15px] font-semibold transition hover:bg-paper disabled:opacity-40";

const REMOVAL_CONTACT = [SUPPORT.phone, SUPPORT.email].filter(Boolean).join(" or ") || "the PrintBar team at the kiosk";

function cameraProblem(err: unknown): string {
  const name = err instanceof DOMException ? err.name : "";
  if (name === "NotAllowedError") return "Camera access is blocked. Allow the camera for this site in your browser settings, or choose a photo instead.";
  if (name === "NotFoundError") return "No camera was found on this device. You can choose a photo instead.";
  return "The camera could not be opened. Close other apps that use it and try again, or choose a photo instead.";
}

const DOTS = frameDots();
const { photo: HOLE } = FRAME;
const pct = (part: number, whole: number) => `${(part / whole) * 100}%`;

/** The same frame as the saved picture, laid over the live camera. */
function FrameOverlay() {
  const { x, y, width: w, height: h, radius: r } = HOLE;
  const hole = `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${2 * r - w}a${r} ${r} 0 0 1 ${-r} ${-r}v${2 * r - h}a${r} ${r} 0 0 1 ${r} ${-r}z`;
  return (
    <svg viewBox={`0 0 ${FRAME.width} ${FRAME.height}`} className="absolute inset-0 h-full w-full" aria-hidden="true">
      <path d={`M0 0H${FRAME.width}V${FRAME.height}H0z${hole}`} fill="#000" fillRule="evenodd" />
      {DOTS.map((d) => <circle key={`${d.x},${d.y}`} cx={d.x} cy={d.y} r={FRAME.dotRadius} fill="#fff" />)}
    </svg>
  );
}

/** Draws the picture into the frame as a JPEG. This also removes hidden details such as the location a phone stores in its photos. */
async function framedJpeg(source: CanvasImageSource, width: number, height: number, mirror = false): Promise<Photo> {
  const { crop, scale } = frameFit(width, height);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(FRAME.width * scale);
  canvas.height = Math.round(FRAME.height * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx || !width || !height) throw new Error("no picture");
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.scale(scale, scale);
  ctx.save();
  // arcTo instead of roundRect: iPhones before iOS 16 do not have roundRect.
  const { x, y, width: w, height: h, radius: r } = HOLE;
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
  ctx.clip();
  ctx.imageSmoothingQuality = "high";
  if (mirror) {
    // Flips the photo only; the frame's lettering is drawn after ctx.restore().
    ctx.translate(2 * x + w, 0);
    ctx.scale(-1, 1);
  }
  ctx.drawImage(source, crop.x, crop.y, crop.width, crop.height, x, y, w, h);
  ctx.restore();
  ctx.fillStyle = "#fff";
  for (const d of DOTS) {
    ctx.beginPath();
    ctx.arc(d.x, d.y, FRAME.dotRadius, 0, Math.PI * 2);
    ctx.fill();
  }
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.88));
  if (!blob) throw new Error("no picture");
  return { blob, url: URL.createObjectURL(blob) };
}

export function SelfieBooth() {
  const dialog = useRef<HTMLDialogElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const stream = useRef<MediaStream | null>(null);
  /** Goes up whenever the box moves on, so a slow camera, photo or upload from before is ignored. */
  const turn = useRef(0);
  const [step, setStep] = useState<Step>({ name: "closed" });
  const [agreed, setAgreed] = useState(false);

  const stopCamera = () => {
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
  };

  const photoUrl = step.name === "review" ? step.photo.url : null;
  useEffect(() => () => { if (photoUrl) URL.revokeObjectURL(photoUrl); }, [photoUrl]);
  useEffect(() => () => {
    turn.current += 1;
    stream.current?.getTracks().forEach((t) => t.stop());
  }, []);

  const startCamera = async () => {
    const mine = ++turn.current;
    stopCamera();
    setAgreed(false);
    setStep({ name: "starting" });
    if (!navigator.mediaDevices?.getUserMedia) {
      setStep({ name: "no-camera", message: "This browser cannot open the camera here. You can choose a photo instead." });
      return;
    }
    try {
      const s = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: "user", width: { ideal: 1920 }, height: { ideal: 1440 } },
      });
      if (mine !== turn.current || !video.current) {
        s.getTracks().forEach((t) => t.stop());
        return;
      }
      stream.current = s;
      video.current.srcObject = s;
      await video.current.play();
      if (mine === turn.current) setStep({ name: "live" });
    } catch (err) {
      if (mine !== turn.current) return;
      stopCamera();
      setStep({ name: "no-camera", message: cameraProblem(err) });
    }
  };

  const open = () => {
    dialog.current?.showModal();
    void startCamera();
  };

  const onClosed = () => {
    turn.current += 1;
    stopCamera();
    setStep({ name: "closed" });
  };

  const review = async (make: () => Promise<Photo>) => {
    const mine = ++turn.current;
    try {
      const photo = await make();
      if (mine !== turn.current) {
        URL.revokeObjectURL(photo.url);
        return;
      }
      stopCamera();
      setAgreed(false);
      setStep({ name: "review", photo, sending: false });
    } catch {
      if (mine !== turn.current) return;
      stopCamera();
      setStep({ name: "no-camera", message: "That photo could not be opened. Please try again or choose another one." });
    }
  };

  const capture = () => {
    const v = video.current;
    // The live view is mirrored like any selfie camera, and the photo is saved the same way, so nothing swaps sides.
    if (v) void review(() => framedJpeg(v, v.videoWidth, v.videoHeight, true));
  };

  const choose = (picked: File) =>
    void review(async () => {
      const url = URL.createObjectURL(picked);
      try {
        const img = new Image();
        img.src = url;
        await img.decode();
        return await framedJpeg(img, img.naturalWidth, img.naturalHeight);
      } finally {
        URL.revokeObjectURL(url);
      }
    });

  const upload = async (photo: Photo) => {
    const mine = ++turn.current;
    setStep({ name: "review", photo, sending: true });
    let error = "No connection. Check your internet and try again.";
    try {
      const res = await fetch(`/api/selfies?consent=${SELFIE_CONSENT.version}`, { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: photo.blob });
      const data = (await res.json().catch(() => ({}))) as { code?: string; error?: string };
      if (mine !== turn.current) return;
      if (res.ok && data.code) {
        setStep({ name: "done", code: data.code });
        return;
      }
      error = data.error ?? "Your selfie could not be uploaded. Please try again.";
    } catch {
      if (mine !== turn.current) return;
    }
    setStep({ name: "review", photo, sending: false, error });
  };

  const camera = step.name === "starting" || step.name === "live";
  const sending = step.name === "review" && step.sending;

  return (
    <>
      <button type="button" onClick={open} className={`${PRIMARY} h-14 px-8 text-[16px]`}>
        <Icon name="camera" size={20} /> SnapShot
      </button>

      <dialog
        ref={dialog}
        onClose={onClosed}
        onCancel={(e) => { if (sending) e.preventDefault(); }}
        aria-labelledby="selfie-title"
        className="m-auto max-h-[calc(100dvh-1.5rem)] w-[calc(100%-1.5rem)] max-w-md overflow-y-auto rounded-3xl bg-white p-5 text-left text-ink shadow-2xl backdrop:bg-ink/50"
      >
        <div className="flex items-center justify-between">
          <h3 id="selfie-title" className="text-[18px] font-semibold">
            {step.name === "done" ? "Thank you!" : step.name === "review" ? "Happy with it?" : "PrintBar SnapShot"}
          </h3>
          <button type="button" onClick={() => dialog.current?.close()} disabled={sending} aria-label="Close" className="-mr-2 flex h-11 w-11 items-center justify-center rounded-full text-mute hover:text-ink disabled:opacity-40">
            <Icon name="x" size={20} />
          </button>
        </div>

        <div className={camera ? "mt-3" : "hidden"}>
          <div className="relative mx-auto overflow-hidden rounded-xl bg-ink-2" style={{ aspectRatio: `${FRAME.width} / ${FRAME.height}`, width: `min(100%, calc(60dvh * ${FRAME.width / FRAME.height}))` }}>
            <video ref={video} muted playsInline aria-label="Live camera" className={`absolute -scale-x-100 object-cover ${step.name === "live" ? "" : "invisible"}`}
              style={{ left: pct(HOLE.x, FRAME.width), top: pct(HOLE.y, FRAME.height), width: pct(HOLE.width, FRAME.width), height: pct(HOLE.height, FRAME.height) }} />
            <FrameOverlay />
            {step.name === "starting" && (
              <p role="status" className="absolute inset-0 flex items-center justify-center p-10 text-center text-[15px] text-paper/80">
                Opening the camera. Tap Allow if your phone asks.
              </p>
            )}
          </div>
          <button type="button" onClick={capture} disabled={step.name !== "live"} className={`${PRIMARY} mt-4 w-full`}>
            <Icon name="camera" size={18} /> Take photo
          </button>
        </div>

        {step.name === "no-camera" && (
          <div className="mt-3">
            <p role="alert" className="text-[15px] leading-relaxed text-ink/75">{step.message}</p>
            <div className="mt-5 grid grid-cols-2 gap-3">
              <button type="button" onClick={() => void startCamera()} className={SECONDARY}>Try again</button>
              <button type="button" onClick={() => file.current?.click()} className={PRIMARY}>Choose photo</button>
            </div>
          </div>
        )}
        <input
          ref={file}
          type="file"
          accept="image/*"
          hidden
          aria-label="Choose a photo"
          onChange={(e) => {
            const picked = e.target.files?.[0];
            e.target.value = "";
            if (picked) choose(picked);
          }}
        />

        {step.name === "review" && (
          <div className="mt-3">
            {/* eslint-disable-next-line @next/next/no-img-element -- a local blob, nothing for next/image to optimise */}
            <img src={step.photo.url} alt="Your selfie" className="mx-auto max-h-[50dvh] rounded-xl" />
            <label className="mt-4 flex cursor-pointer items-start gap-3 text-[14px] leading-relaxed">
              <input type="checkbox" checked={agreed} disabled={sending} onChange={(e) => setAgreed(e.target.checked)} className="mt-0.5 h-5 w-5 shrink-0 accent-ink" />
              <span>{SELFIE_CONSENT.text}</span>
            </label>
            {step.error && <p role="alert" className="mt-3 text-[14px] text-bad">{step.error}</p>}
            <div className="mt-4 grid grid-cols-2 gap-3">
              <button type="button" onClick={() => void startCamera()} disabled={sending} className={SECONDARY}>Retake</button>
              <button type="button" onClick={() => void upload(step.photo)} disabled={!agreed || sending} className={PRIMARY}>
                {sending ? "Uploading…" : "Upload"}
              </button>
            </div>
          </div>
        )}

        {step.name === "done" && (
          <div className="mt-2" role="status">
            <p className="text-[15px] leading-relaxed text-ink/75">Your selfie has been uploaded.</p>
            <p className="mt-4 text-[14px] text-mute">Your selfie code</p>
            <p className="text-[30px] font-semibold tracking-[0.12em]">{step.code}</p>
            <p className="mt-3 text-[14px] leading-relaxed text-mute">
              Changed your mind? Send this code to {REMOVAL_CONTACT} and we will delete the photo. Take a screenshot to keep it.
            </p>
            <button type="button" onClick={() => dialog.current?.close()} className={`${PRIMARY} mt-5 w-full`}>Done</button>
          </div>
        )}
      </dialog>
    </>
  );
}
