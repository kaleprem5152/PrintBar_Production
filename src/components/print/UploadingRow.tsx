import { Icon } from "@/components/ui/Icon";
import { fmtSize } from "./types";

/** The upload client reports 96 once the whole file is sent and the server is checking it. */
const SENT = 96;

/**
 * A file on its way to PrintBar. The arrow and the bar keep moving even when the percentage is
 * standing still on a slow connection, so the customer can see that the upload is still running.
 */
export function UploadingRow({ name, size, progress, onCancel }: { name: string; size: number; progress: number; onCancel: () => void }) {
  const checking = progress >= SENT;
  const sent = Math.min(size, Math.round((size * Math.min(progress, 95)) / 95));
  return (
    <div className="flex items-center gap-4 rounded-2xl p-3" aria-busy="true">
      <span className="relative h-[76px] w-[60px] shrink-0 overflow-hidden rounded-[10px] rounded-tr-[20px] border border-line bg-paper" aria-hidden="true">
        <span className="absolute inset-x-0 bottom-0 bg-signal-soft transition-[height] duration-500 ease-out" style={{ height: `${progress}%` }} />
        {checking ? (
          <span className="upload-scan absolute inset-x-0 top-0 h-[3px] bg-signal" />
        ) : (
          <>
            <Icon name="arrowUp" size={26} strokeWidth={2.4} className="upload-arrow absolute left-[17px] top-[25px] text-signal" />
            <Icon name="arrowUp" size={26} strokeWidth={2.4} className="upload-arrow upload-arrow-2 absolute left-[17px] top-[25px] text-signal" />
          </>
        )}
        {checking && (
          <span className="absolute inset-x-3 top-6 space-y-[7px]">
            {["w-full", "w-4/5", "w-full", "w-3/5"].map((w, i) => (
              <span key={i} className={`block h-[3px] rounded bg-ink/25 ${w}`} />
            ))}
          </span>
        )}
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[15px] font-semibold">{name}</p>
        <div className="mt-2 h-2 overflow-hidden rounded-full bg-line" role="progressbar" aria-label={`Uploading ${name}`} aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
          <div className="bar-moving h-full min-w-2 rounded-full bg-signal transition-[width] duration-500 ease-out" style={{ width: `${progress}%` }} />
        </div>
        <div className="mt-1.5 flex items-baseline justify-between gap-3 text-[13px] tabular-nums text-mute">
          <span>{checking ? "Checking your file" : `${fmtSize(sent)} of ${fmtSize(size)}`}</span>
          <span className="shrink-0 text-[16px] font-semibold text-ink">{progress}%</span>
        </div>
      </div>
      <button
        type="button"
        aria-label={`Cancel upload of ${name}`}
        onClick={onCancel}
        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-mute transition hover:bg-paper-2 hover:text-bad"
      >
        <Icon name="x" size={18} />
      </button>
    </div>
  );
}
