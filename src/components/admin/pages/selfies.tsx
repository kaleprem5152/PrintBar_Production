"use client";

import { useState } from "react";
import { api, useApi, useCan } from "@/lib/client";
import { dateTime, num } from "@/lib/format";
import { Button, Card, cx, EmptyState, ErrorState, FOCUS, Icon, Notice, PageHeader, SearchInput, Skeleton, UpdatedAt, useUi } from "../ui";

type Selfie = { name: string; code: string; takenAt: string; size: number };
type Data = { rows: Selfie[]; usedBytes: number; limitBytes: number };

const STEP = 24;
const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
const photoUrl = (s: Selfie) => `/api/admin/selfies/${s.name}`;

export default function Selfies() {
  const { toast, confirm } = useUi();
  const canDelete = useCan()("settings.manage");
  const { data, error, loading, refreshing, updatedAt, reload } = useApi<Data>("/api/admin/selfies");
  const [q, setQ] = useState("");
  const [shown, setShown] = useState(STEP);
  const [deleting, setDeleting] = useState<string | null>(null);

  const code = q.trim().toUpperCase();
  const rows = (data?.rows ?? []).filter((s) => s.code.includes(code));

  const remove = async (s: Selfie) => {
    if (!(await confirm({ title: `Delete selfie ${s.code}?`, message: "The photo is removed for good. Download it first if you still need it.", confirmLabel: "Delete", tone: "danger" }))) return;
    setDeleting(s.name);
    try {
      await api(photoUrl(s), { method: "DELETE", body: {} });
      toast("success", `Selfie ${s.code} deleted`);
      await reload();
    } catch (e) {
      toast("error", (e as Error).message);
    } finally {
      setDeleting(null);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader title="Selfies" subtitle={data ? `${num(data.rows.length)} ${data.rows.length === 1 ? "photo" : "photos"} from customers. ${mb(data.usedBytes)} of ${mb(data.limitBytes)} space used.` : "Photos customers sent from your website."}
        actions={<UpdatedAt updatedAt={updatedAt} refreshing={refreshing} onRefresh={reload} failed={!!error} />} />
      <Notice tone="info" title="You can use these in your advertisements">The person who sent each photo confirmed that everyone in it agrees. If someone sends their code and asks you to remove it, delete the photo and stop using it.</Notice>
      <Card>
        <SearchInput value={q} onChange={(v) => { setQ(v); setShown(STEP); }} placeholder="Search photo code" />
        <div className="mt-4">
          {error && !data ? <ErrorState error={error} retry={reload} /> : loading && !data ? <Skeleton className="h-64" /> : rows.length === 0 ? (
            <EmptyState icon="camera" title={code ? "No selfie has this code" : "No selfies yet"} hint={code ? "Check the code and try again." : "Photos appear here when people send them on the website."} />
          ) : (
            <ul className="grid grid-cols-2 gap-4 sm:grid-cols-3 xl:grid-cols-4">
              {rows.slice(0, shown).map((s) => (
                <li key={s.name}>
                  <a href={photoUrl(s)} target="_blank" rel="noreferrer" aria-label={`Open selfie ${s.code}`} className={cx("block rounded-2xl", FOCUS)}>
                    {/* eslint-disable-next-line @next/next/no-img-element -- private photo behind the admin login */}
                    <img src={photoUrl(s)} alt={`Selfie ${s.code}`} loading="lazy" className="aspect-[1296/1804] w-full rounded-2xl bg-paper-2 object-contain" />
                  </a>
                  <p className="mt-3 text-[15.5px] font-semibold text-ink">{s.code}</p>
                  <p className="text-[13.5px] text-mute">{dateTime(s.takenAt)}</p>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    <a href={`${photoUrl(s)}?download`} className={cx("inline-flex min-h-11 items-center gap-2 rounded-full border border-ink/15 bg-white px-4 text-[14.5px] font-semibold text-ink hover:border-ink/35", FOCUS)}>
                      <Icon name="download" className="h-4 w-4" /> Download
                    </a>
                    {canDelete && <Button size="sm" variant="ghost" loading={deleting === s.name} disabled={deleting !== null} onClick={() => void remove(s)}>Delete</Button>}
                  </div>
                </li>
              ))}
            </ul>
          )}
          {rows.length > shown && <div className="mt-5 text-center"><Button onClick={() => setShown((n) => n + STEP)}>Show more</Button></div>}
        </div>
      </Card>
    </div>
  );
}
