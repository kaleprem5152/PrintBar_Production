import { useEffect, useState } from "react";
import { Icon } from "@/components/ui/Icon";
import { fmtSize, type UDoc } from "./types";

/** The upload client reports 96 once the whole file is sent and the server is checking it. */
const SENT = 96;

/** Glides towards `value`, so a small file that uploads in one or two bursts still fills smoothly. */
function useGlide(value: number): number {
  const [shown, setShown] = useState(value);
  useEffect(() => {
    const id = setInterval(() => {
      setShown((s) => (value <= s || value - s < 0.4 ? value : s + (value - s) * 0.14));
    }, 50);
    return () => clearInterval(id);
  }, [value]);
  return shown;
}

/**
 * Files on their way to PrintBar: pages fly from the customer's phone into the kiosk for as long as
 * anything is uploading, also while the percentage stands still on a slow connection.
 */
export function UploadPanel({ docs, onCancel }: { docs: UDoc[]; onCancel: (d: UDoc) => void }) {
  const checking = docs.every((d) => d.progress >= SENT);
  return (
    <div className="overflow-hidden rounded-[18px] bg-ink text-paper" aria-busy="true">
      <UploadScene checking={checking} />
      <ul className="divide-y divide-paper/10">
        {docs.map((d) => (
          <UploadLine key={d.localId} doc={d} onCancel={() => onCancel(d)} />
        ))}
      </ul>
    </div>
  );
}

function UploadLine({ doc, onCancel }: { doc: UDoc; onCancel: () => void }) {
  const percent = useGlide(doc.progress);
  const shown = Math.round(percent);
  const checking = doc.progress >= SENT;
  const sent = Math.min(doc.size, (doc.size * Math.min(percent, 95)) / 95);
  return (
    <li className="px-5 pb-5 pt-4">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="truncate text-[15.5px] font-semibold">{doc.name}</p>
          <p className="mt-0.5 whitespace-nowrap text-[13.5px] tabular-nums text-paper/65">
            {checking ? "Uploaded. Counting pages" : `${fmtSize(sent)} of ${fmtSize(doc.size)}`}
          </p>
        </div>
        <p className="min-w-[72px] text-right text-[30px] font-semibold leading-none tabular-nums tracking-tight">
          {shown}
          <span className="text-[17px] text-paper/60">%</span>
        </p>
        <button
          type="button"
          aria-label={`Cancel upload of ${doc.name}`}
          onClick={onCancel}
          className="-mr-2 flex h-11 w-9 shrink-0 items-center justify-center rounded-full text-paper/60 transition hover:text-paper"
        >
          <Icon name="x" size={18} />
        </button>
      </div>
      <div className="mt-3.5 h-2 overflow-hidden rounded-full bg-paper/15" role="progressbar" aria-label={`Uploading ${doc.name}`} aria-valuenow={shown} aria-valuemin={0} aria-valuemax={100}>
        <div className="bar-moving h-full min-w-2 rounded-full bg-signal" style={{ width: `${percent}%` }} />
      </div>
    </li>
  );
}

function Sheet() {
  return (
    <>
      <path d="M-13 -17 H7 L13 -11 V17 H-13 Z" fill="#fff" />
      <path d="M7 -17 V-11 H13 Z" fill="#d5d0c4" />
      <rect x="-8" y="-9" width="11" height="2.4" rx="1.2" fill="#f2542d" />
      <rect x="-8" y="-3" width="16" height="2" rx="1" fill="#c9c5ba" />
      <rect x="-8" y="2" width="16" height="2" rx="1" fill="#c9c5ba" />
      <rect x="-8" y="7" width="10" height="2" rx="1" fill="#c9c5ba" />
    </>
  );
}

/** Phone on the left, PrintBar kiosk on the right. Pages leave the phone's screen and drop into the kiosk's slot. */
function UploadScene({ checking }: { checking: boolean }) {
  return (
    <svg viewBox="0 0 320 168" className="block w-full bg-ink-2" aria-hidden="true">
      <defs>
        {/* Pages come out from behind the phone's top edge and disappear at the kiosk's slot. */}
        <clipPath id="up-air">
          <path d="M0 0 H320 V72 H212 V168 H100 V66 H0 Z" />
        </clipPath>
        <linearGradient id="up-steel" x1="0" x2="1">
          <stop offset="0" stopColor="#c3c8ce" />
          <stop offset="0.4" stopColor="#eef0f2" />
          <stop offset="1" stopColor="#b4bac1" />
        </linearGradient>
      </defs>

      <path d="M66 58 C 96 6, 214 6, 250 66" fill="none" stroke="#f4f1ea" strokeOpacity="0.18" strokeWidth="2" strokeDasharray="1 7" strokeLinecap="round" />

      {/* kiosk */}
      <g>
        <path d="M282 34 L294 28 V146 L282 152 Z" fill="#050608" />
        <path d="M218 34 L230 28 H294 L282 34 Z" fill="#dfe2e6" />
        <rect x="218" y="34" width="64" height="118" fill="url(#up-steel)" />
        <rect x="218" y="124" width="64" height="28" fill="#14151a" />
        <rect x="225" y="41" width="50" height="24" rx="3" fill="#08090b" />
        {checking ? (
          <g>
            {[0, 1, 2].map((i) => (
              <circle key={i} className="upload-dot" cx={241 + i * 9} cy="53" r="2.6" fill="#f2542d" style={{ animationDelay: `${i * 0.16}s` }} />
            ))}
          </g>
        ) : (
          <path className="upload-tick" d="M250 60 V46 M244.5 51.5 L250 46 L255.5 51.5" fill="none" stroke="#f2542d" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
        )}
        <rect x="225" y="70" width="50" height="7" rx="2" fill="#0d0e10" />
      </g>

      {!checking && (
        <g clipPath="url(#up-air)">
          {[0, 1, 2].map((i) => (
            <g key={i} className="upload-x" style={{ animationDelay: `${i * -0.8}s` }}>
              <g className="upload-y" style={{ animationDelay: `${i * -0.8}s` }}>
                <Sheet />
              </g>
            </g>
          ))}
        </g>
      )}

      {/* phone */}
      <g>
        <rect x="38" y="58" width="56" height="96" rx="10" fill="#f4f1ea" />
        <rect x="42" y="62" width="48" height="88" rx="7" fill="#101216" />
        <rect x="58" y="65" width="16" height="3" rx="1.5" fill="#f4f1ea" opacity="0.35" />
        <g transform="translate(66 104) scale(1.15)">
          <Sheet />
        </g>
        <rect x="50" y="134" width="32" height="7" rx="3.5" fill="#f2542d" />
      </g>
    </svg>
  );
}
