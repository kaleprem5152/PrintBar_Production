import { rupees } from "@/lib/config";

/** Small sheet of paper labelled with the file's type. */
export function FileTile({ name }: { name: string }) {
  const ext = (name.includes(".") ? name.split(".").pop()! : "file").slice(0, 4).toUpperCase();
  const tone = ext === "PDF" ? "bg-signal" : ["JPG", "JPEG", "PNG"].includes(ext) ? "bg-ok" : "bg-brand-700";
  return (
    <span className="relative flex h-12 w-10 shrink-0 flex-col justify-end overflow-hidden rounded-[7px] rounded-tr-[14px] border border-line bg-paper" aria-hidden="true">
      <span className="absolute left-2 right-3.5 top-2.5 h-[2px] rounded bg-ink/20" />
      <span className="absolute left-2 right-2 top-4 h-[2px] rounded bg-ink/20" />
      <span className="absolute left-2 right-3 top-[22px] h-[2px] rounded bg-ink/20" />
      <span className={`py-[3px] text-center text-[9px] font-bold leading-none tracking-wide text-white ${tone}`}>{ext}</span>
    </span>
  );
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export type TicketJob = {
  documents: { name: string; selected: number }[];
  totalPages: number;
  copies: number;
  sheets: number;
  pagesPerSheet: number;
  paperSize: string;
  sides: string;
  colorMode: string;
};

/** The print job as a tear-off ticket: files, counts, settings and, below the cut, the money. */
export function JobTicket({ orderId, job, amountLabel, amount }: { orderId: string; job: TicketJob | null; amountLabel: string; amount: number }) {
  return (
    <section aria-label="Order details" className="rounded-[22px] border border-line bg-white">
      {job ? (
        <>
          <ul className="space-y-3 px-5 pt-5">
            {job.documents.map((d, i) => (
              <li key={`${d.name}-${i}`} className="flex items-center gap-3.5">
                <FileTile name={d.name} />
                <span className="min-w-0">
                  <span className="block truncate text-[15.5px] font-semibold text-ink">{d.name}</span>
                  <span className="block text-[13.5px] text-mute">{count(d.selected, "page")}</span>
                </span>
              </li>
            ))}
          </ul>
          <dl className="mx-5 mt-5 grid grid-cols-3 divide-x divide-line rounded-2xl bg-paper/70 py-3.5">
            {[
              [job.totalPages === 1 ? "Page" : "Pages", job.totalPages],
              [job.copies === 1 ? "Copy" : "Copies", job.copies],
              [job.sheets === 1 ? "Sheet" : "Sheets", job.sheets],
            ].map(([k, v]) => (
              <div key={k} className="flex flex-col-reverse px-4">
                <dt className="text-[13px] text-mute">{k}</dt>
                <dd className="text-[24px] font-semibold leading-tight tabular-nums tracking-tight text-ink">{v}</dd>
              </div>
            ))}
          </dl>
          <p className="px-5 pb-5 pt-3.5 text-[14.5px] leading-relaxed text-ink/80">
            {job.colorMode === "bw" ? "Black & white" : "Colour"} on {job.paperSize}, {job.sides === "double" ? "double-sided" : "single-sided"}
            {job.pagesPerSheet > 1 ? `, ${job.pagesPerSheet} pages per side` : ""}
          </p>
        </>
      ) : (
        <div className="space-y-3 p-5" role="status" aria-label="Loading your order details">
          <div className="h-12 w-2/3 animate-pulse rounded-xl bg-paper-2" />
          <div className="h-16 animate-pulse rounded-2xl bg-paper-2" />
        </div>
      )}
      <div className="ticket-cut" aria-hidden="true" />
      <div className="flex items-end justify-between gap-4 px-5 pb-5 pt-4">
        <div className="min-w-0">
          <p className="text-[13px] text-mute">Order number</p>
          <p className="text-[15.5px] font-semibold tabular-nums text-ink">{orderId}</p>
        </div>
        <div className="text-right">
          <p className="text-[13px] text-mute">{amountLabel}</p>
          <p className="text-[30px] font-semibold leading-none tabular-nums tracking-tight text-ink">{rupees(amount)}</p>
        </div>
      </div>
    </section>
  );
}
