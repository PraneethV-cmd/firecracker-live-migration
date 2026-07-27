"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

const J = { "content-type": "application/json" };
const NODES: Record<string, { label: string; loc: string }> = {
  "worker-a": { label: "worker-a", loc: "us-east1 · Virginia" },
  "worker-b": { label: "worker-b", loc: "us-west1 · Oregon" },
};
const other = (r: string) => (r === "worker-a" ? "worker-b" : "worker-a");
const terminal = (p: string) => ["done", "failed", "rolled-back", "cancelled"].includes(p);

interface Ev {
  boot_id: string;
  pid: number;
  counter: number;
  time: string;
}
interface Sandbox {
  id: string;
  region: string;
  cpu: number;
  memoryMb: number;
  ports: { proxyPort: number }[];
}
interface Mig {
  id: string;
  phase: string;
  bytesTransferred: number;
  bytesTotal: number;
  pauseMs?: number;
  error?: string;
  from?: string;
  to?: string;
  startedAt?: number;
  finishedAt?: number;
  timings?: { phase: string; ms: number }[];
}
type LogItem =
  | { kind: "event"; ev: Ev; region: string }
  | { kind: "mark"; text: string; ok: boolean };

export default function Dashboard({
  apiBase,
  initial,
}: {
  apiBase: string;
  initial: Sandbox[];
}) {
  const post = (p: string, b: unknown) =>
    fetch(`${apiBase}${p}`, {
      method: "POST",
      headers: J,
      body: JSON.stringify(b),
    }).then((r) => r.json());
  const get = (p: string) => fetch(`${apiBase}${p}`).then((r) => r.json());

  const [sandbox, setSandbox] = useState<Sandbox | null>(initial[0] ?? null);
  const [events, setEvents] = useState<Ev[]>([]);
  const [log, setLog] = useState<LogItem[]>([]);
  const [mig, setMig] = useState<Mig | null>(null);
  const [history, setHistory] = useState<Mig[]>([]);
  const [busy, setBusy] = useState(false);
  const [paused, setPaused] = useState(false);
  const [diskMarker, setDiskMarker] = useState<string | null>(null);
  const [diskInput, setDiskInput] = useState("");
  const region = useRef(initial[0]?.region ?? "");
  const linesRef = useRef<HTMLDivElement>(null);

  // Retry: if there's no VM yet (or the control plane wasn't reachable at load),
  // poll until one appears. Fixes the "loaded before the tunnel was up" race.
  useEffect(() => {
    if (sandbox) return;
    const t = setInterval(async () => {
      try {
        const l = await get("/v1/sandboxes");
        if (l?.length) {
          region.current = l[0].region;
          setSandbox(l[0]);
        }
      } catch {
        /* keep retrying */
      }
    }, 3000);
    return () => clearInterval(t);
  }, [sandbox]);

  // Live guest stream via SSE — survives the migration.
  useEffect(() => {
    if (!sandbox) return;
    const es = new EventSource(`${apiBase}/v1/sandboxes/${sandbox.id}/events`);
    es.onmessage = (e) => {
      try {
        const ev: Ev = JSON.parse(e.data);
        setEvents((p) => [...p.slice(-120), ev]);
        setLog((p) => [
          ...p.slice(-300),
          { kind: "event", ev, region: region.current },
        ]);
      } catch {
        /* partial line */
      }
    };
    return () => es.close();
  }, [sandbox?.id, apiBase]);

  useEffect(() => {
    // Scroll only WITHIN the log box (not the page) so new events don't push
    // the whole page down.
    const el = linesRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [log.length]);

  // Migration history (poll lightly so CLI-triggered migrations show up too).
  useEffect(() => {
    const load = () =>
      get("/v1/migrations")
        .then(setHistory)
        .catch(() => {});
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, []);

  async function provision() {
    setBusy(true);
    try {
      const s: Sandbox = await post("/v1/sandboxes", {
        region: "worker-a",
        cpu: 2,
        memoryMb: 512,
      });
      await post(`/v1/sandboxes/${s.id}/commands`, {
        command: "python3 /opt/guest/server.py",
        background: true,
      });
      await post(`/v1/sandboxes/${s.id}/ports`, { guestPort: 8080 });
      region.current = s.region;
      setSandbox(s);
    } catch (e: any) {
      setLog((p) => [
        ...p,
        {
          kind: "mark",
          ok: false,
          text: `provision failed: ${e?.message ?? e}`,
        },
      ]);
    } finally {
      setBusy(false);
    }
  }

  async function migrate(fault?: string) {
    if (!sandbox) return;
    const from = sandbox.region,
      dest = other(from);
    setBusy(true);
    setMig({ id: "", phase: "starting", bytesTransferred: 0, bytesTotal: 0 });
    let started: Mig;
    try {
      started = await post(`/v1/sandboxes/${sandbox.id}/migrations`, {
        destination: dest,
        fault,
      });
    } catch (e: any) {
      setLog((p) => [
        ...p,
        {
          kind: "mark",
          ok: false,
          text: `migrate failed to start: ${e?.message ?? e}`,
        },
      ]);
      setMig(null);
      setBusy(false);
      return;
    }
    const timer = setInterval(async () => {
      let cur: Mig;
      try {
        cur = await get(`/v1/sandboxes/${sandbox.id}/migrations/${started.id}`);
      } catch {
        return; // transient poll error — keep polling, don't crash
      }
      setMig(cur);
      if (terminal(cur.phase)) {
        clearInterval(timer);
        if (cur.phase === "done") {
          region.current = dest;
          setSandbox((s) => (s ? { ...s, region: dest } : s));
          setLog((p) => [
            ...p,
            {
              kind: "mark",
              ok: true,
              text: `migrated ${from} → ${dest} · pause ${cur.pauseMs}ms · ${(cur.bytesTransferred / 1e6).toFixed(0)} MB moved`,
            },
          ]);
          readMarker(sandbox.id); // prove the writable disk came along
        } else {
          setLog((p) => [
            ...p,
            {
              kind: "mark",
              ok: false,
              text: `migration ${cur.phase}: ${cur.error ?? ""}`,
            },
          ]);
        }
        setBusy(false);
      }
    }, 400);
  }

  // Writable-disk proof: write a value to a file in the guest, read it back.
  // It survives migration (disk moves with the VM) and vanishes on reset.
  async function readMarker(id = sandbox?.id) {
    if (!id) return;
    try {
      const r = await post(`/v1/sandboxes/${id}/commands`, { command: "cat /root/fc-marker 2>/dev/null", background: false });
      setDiskMarker(((r?.stdout ?? "") as string).trim() || null);
    } catch { /* ignore */ }
  }
  async function writeMarker() {
    if (!sandbox || !diskInput) return;
    setBusy(true);
    try {
      await fetch(`${apiBase}/v1/sandboxes/${sandbox.id}/files`, {
        method: "PUT", headers: J, body: JSON.stringify({ path: "/root/fc-marker", content: diskInput }),
      });
      await readMarker();
    } finally { setBusy(false); }
  }
  async function pauseResume() {
    if (!sandbox) return;
    setBusy(true);
    try {
      await post(`/v1/sandboxes/${sandbox.id}/${paused ? "resume" : "pause"}`, {});
      setPaused(!paused);
    } finally { setBusy(false); }
  }

  useEffect(() => { readMarker(); }, [sandbox?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  async function reset() {
    if (!sandbox) return;
    setBusy(true);
    setEvents([]); // fresh boot — old counter/pid/boot_id are gone
    try {
      const s: Sandbox = await post(`/v1/sandboxes/${sandbox.id}/reset`, {});
      region.current = s.region;
      setSandbox(s);
      setLog((p) => [...p, { kind: "mark", ok: false, text: "reset — cold boot: new boot_id, counter back to 0, disk wiped" }]);
      readMarker(s.id); // fresh rootfs — marker is gone
    } catch (e: any) {
      setLog((p) => [...p, { kind: "mark", ok: false, text: `reset failed: ${e?.message ?? e}` }]);
    } finally {
      setBusy(false);
    }
  }

  async function cancel() {
    if (!sandbox || !mig?.id) return;
    try {
      await post(`/v1/sandboxes/${sandbox.id}/migrations/${mig.id}/cancel`, {});
    } catch {
      /* best-effort; the poll will reflect the outcome */
    }
  }

  const latest = events[events.length - 1];
  const migrating = !!mig && !terminal(mig.phase);

  return (
    <main className="wrap">
      <header>
        <h2>Firecracker Live Migration</h2>
        <p className="sub">
          A running microVM moving between regions — same process, continuous
          stream.
        </p>
      </header>

      <section className="nodes">
        {Object.entries(NODES).map(([key, n]) => (
          <div
            key={key}
            className={`node ${sandbox?.region === key ? "active" : ""}`}
          >
            <span className="dot" />
            <div>
              <strong>{n.label}</strong>
              <span className="loc">{n.loc}</span>
            </div>
            {sandbox?.region === key && <span className="here">VM here</span>}
          </div>
        ))}
      </section>

      <section className="tiles">
        <Tile
          label="counter"
          value={latest ? latest.counter : "—"}
          hint="in-memory, +1/s"
        />
        <Tile
          label="pid"
          value={latest ? latest.pid : "—"}
          hint="same = same process"
        />
        <Tile
          label="boot_id"
          value={latest ? latest.boot_id.slice(0, 8) : "—"}
          hint="same = same kernel"
        />
        <Tile
          label="events"
          value={events.length}
          hint="received on one conn"
        />
        <Tile
          label="last pause"
          value={mig?.pauseMs != null ? `${mig.pauseMs} ms` : "—"}
          hint="VM frozen"
        />
        <Tile
          label="moved"
          value={
            mig?.bytesTransferred
              ? `${(mig.bytesTransferred / 1e6).toFixed(0)} MB`
              : "—"
          }
          hint="snapshot + disk"
        />
      </section>

      <section className="controls">
        {!sandbox ? (
          <button onClick={provision} disabled={busy}>
            {busy ? "Provisioning…" : "Provision VM on worker-a"}
          </button>
        ) : (
          <>
            <button onClick={() => migrate()} disabled={busy}>
              {migrating
                ? `Migrating… (${mig!.phase})`
                : `Migrate to ${other(sandbox.region)}`}
            </button>
            <button
              className="danger"
              onClick={() => migrate("restore")}
              disabled={busy}
              title="Pauses + snapshots the source, then forces the destination to fail — the real rollback path runs and the VM stays put."
            >
              Demo failure &amp; rollback
            </button>
            <button
              className="ghost"
              onClick={pauseResume}
              disabled={busy || migrating}
              title="Freeze / unfreeze the VM — the counter stops and continues; boot_id and pid unchanged."
            >
              {paused ? "Resume" : "Pause"}
            </button>
            <button
              className="ghost"
              onClick={reset}
              disabled={busy}
              title="Cold-boot a fresh VM in place — boot_id and counter reset, disk wiped. The opposite of migration."
            >
              Reset (cold boot)
            </button>
          </>
        )}
        {migrating && (
          <>
            <progress
              value={mig!.bytesTransferred || undefined}
              max={mig!.bytesTotal || undefined}
            />
            <button className="danger" onClick={cancel} disabled={!mig!.id}>
              Cancel
            </button>
          </>
        )}
      </section>

      {sandbox && (
        <section className="disk card">
          <div className="log-head">
            Writable disk <span className="loc">survives migration · wiped by reset</span>
          </div>
          <div className="disk-row">
            <input
              value={diskInput}
              onChange={(e) => setDiskInput(e.target.value)}
              placeholder="value to write to /root/fc-marker in the guest"
            />
            <button onClick={writeMarker} disabled={busy || !diskInput}>Write to disk</button>
            <button className="ghost" onClick={() => readMarker()} disabled={busy}>Re-read</button>
          </div>
          <div className="disk-now">
            on disk now: <code>{diskMarker ?? "(empty)"}</code>
          </div>
        </section>
      )}

      <section className="log card">
        <div className="log-head">
          Event log <span className="loc">before / after migration</span>
        </div>
        <div className="lines" ref={linesRef}>
          {log.length === 0 && <div className="loc">waiting for events…</div>}
          {log.map((it, i) =>
            it.kind === "mark" ? (
              <div key={i} className={`mark ${it.ok ? "ok" : "bad"}`}>
                ⇄ {it.text}
              </div>
            ) : (
              <div key={i} className="line">
                <span className={`tag ${it.region}`}>{it.region}</span>
                <code>{JSON.stringify(it.ev)}</code>
              </div>
            ),
          )}
        </div>
      </section>

      {history.length > 0 && (
        <section className="log card">
          <div className="log-head">
            Migration history{" "}
            <span className="loc">
              per-phase timing shows where the time goes
            </span>
          </div>
          <table className="hist">
            <thead>
              <tr>
                <th>route</th>
                <th>result</th>
                <th>pause</th>
                <th>moved</th>
                <th>total</th>
                <th>phases</th>
              </tr>
            </thead>
            <tbody>
              {history.map((h) => (
                <tr key={h.id}>
                  <td>
                    {h.from} → {h.to}
                  </td>
                  <td>
                    <span className={`res ${h.phase}`}>{h.phase}</span>
                  </td>
                  <td>
                    {h.pauseMs != null
                      ? `${(h.pauseMs / 1000).toFixed(1)}s`
                      : "—"}
                  </td>
                  <td>
                    {h.bytesTransferred
                      ? `${(h.bytesTransferred / 1e6).toFixed(0)} MB`
                      : "—"}
                  </td>
                  <td>
                    {h.finishedAt && h.startedAt
                      ? `${((h.finishedAt - h.startedAt) / 1000).toFixed(1)}s`
                      : "—"}
                  </td>
                  <td className="phases">
                    {(h.timings ?? [])
                      .filter((t) => t.ms >= 50)
                      .map((t) => (
                        <span key={t.phase} className="chip">
                          {t.phase} {(t.ms / 1000).toFixed(1)}s
                        </span>
                      ))}
                    {h.error && <span className="chip err">{h.error}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <footer className="loc">control plane: {apiBase}</footer>
    </main>
  );
}

function Tile({
  label,
  value,
  hint,
}: {
  label: string;
  value: ReactNode;
  hint: string;
}) {
  return (
    <div className="tile card">
      <span className="loc">{label}</span>
      <div className="v">{value}</div>
      <span className="loc">{hint}</span>
    </div>
  );
}
