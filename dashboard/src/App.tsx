import { useEffect, useRef, useState, type ReactNode } from "react";

// Point at the control-plane. Override with VITE_API_BASE for a cloud host.
const API = (import.meta as any).env?.VITE_API_BASE || "http://localhost:8080";
const J = { "content-type": "application/json" };

const NODES: Record<string, { label: string; loc: string }> = {
  "worker-a": { label: "worker-a", loc: "us-east1 · Virginia" },
  "worker-b": { label: "worker-b", loc: "us-west1 · Oregon" },
};
const other = (r: string) => (r === "worker-a" ? "worker-b" : "worker-a");

interface Ev { boot_id: string; pid: number; counter: number; time: string }
interface Sandbox { id: string; region: string; cpu: number; memoryMb: number; ports: { proxyPort: number }[] }
interface Mig { id: string; phase: string; bytesTransferred: number; bytesTotal: number; pauseMs?: number; error?: string }
type LogItem = { kind: "event"; ev: Ev; region: string } | { kind: "mark"; text: string; ok: boolean };

const post = (p: string, b: unknown) => fetch(`${API}${p}`, { method: "POST", headers: J, body: JSON.stringify(b) }).then((r) => r.json());
const get = (p: string) => fetch(`${API}${p}`).then((r) => r.json());
const terminal = (p: string) => ["done", "failed", "rolled-back"].includes(p);

export default function App() {
  const [sandbox, setSandbox] = useState<Sandbox | null>(null);
  const [events, setEvents] = useState<Ev[]>([]);
  const [log, setLog] = useState<LogItem[]>([]);
  const [mig, setMig] = useState<Mig | null>(null);
  const [busy, setBusy] = useState(false);
  const region = useRef("");
  const logEnd = useRef<HTMLDivElement>(null);

  useEffect(() => { get("/v1/sandboxes").then((l) => { if (l?.length) { region.current = l[0].region; setSandbox(l[0]); } }).catch(() => {}); }, []);

  // Live stream of guest events via SSE — survives the migration.
  useEffect(() => {
    if (!sandbox) return;
    const es = new EventSource(`${API}/v1/sandboxes/${sandbox.id}/events`);
    es.onmessage = (e) => {
      try {
        const ev: Ev = JSON.parse(e.data);
        setEvents((p) => [...p.slice(-120), ev]);
        setLog((p) => [...p.slice(-300), { kind: "event", ev, region: region.current }]);
      } catch { /* ignore partial */ }
    };
    return () => es.close();
  }, [sandbox?.id]);

  useEffect(() => { logEnd.current?.scrollIntoView({ behavior: "smooth" }); }, [log.length]);

  async function provision() {
    setBusy(true);
    try {
      const s: Sandbox = await post("/v1/sandboxes", { region: "worker-a", cpu: 2, memoryMb: 512 });
      await post(`/v1/sandboxes/${s.id}/commands`, { command: "python3 /opt/guest/server.py", background: true });
      await post(`/v1/sandboxes/${s.id}/ports`, { guestPort: 8080 });
      region.current = s.region;
      setSandbox(s);
    } finally { setBusy(false); }
  }

  async function migrate() {
    if (!sandbox) return;
    const from = sandbox.region, dest = other(from);
    setBusy(true);
    setMig({ id: "", phase: "starting", bytesTransferred: 0, bytesTotal: 0 });
    const started: Mig = await post(`/v1/sandboxes/${sandbox.id}/migrations`, { destination: dest });
    const timer = setInterval(async () => {
      const cur: Mig = await get(`/v1/sandboxes/${sandbox.id}/migrations/${started.id}`);
      setMig(cur);
      if (terminal(cur.phase)) {
        clearInterval(timer);
        if (cur.phase === "done") {
          region.current = dest;
          setSandbox((s) => (s ? { ...s, region: dest } : s));
          setLog((p) => [...p, { kind: "mark", ok: true, text: `migrated ${from} → ${dest} · pause ${cur.pauseMs}ms · ${(cur.bytesTransferred / 1e6).toFixed(0)} MB moved` }]);
        } else {
          setLog((p) => [...p, { kind: "mark", ok: false, text: `migration ${cur.phase}: ${cur.error ?? ""}` }]);
        }
        setBusy(false);
      }
    }, 300);
  }

  const latest = events[events.length - 1];
  const migrating = !!mig && !terminal(mig.phase);

  return (
    <main className="container">
      <header>
        <h2>🔥 Firecracker Live Migration</h2>
        <p>A running microVM moving between regions — same process, continuous stream.</p>
      </header>

      {/* node row */}
      <div className="nodes">
        {Object.entries(NODES).map(([key, n]) => (
          <article key={key} className={`node ${sandbox?.region === key ? "active" : ""}`}>
            <div className="dot" />
            <div>
              <strong>{n.label}</strong>
              <small>{n.loc}</small>
            </div>
            {sandbox?.region === key && <span className="badge">VM here</span>}
          </article>
        ))}
      </div>

      {/* metric tiles */}
      <div className="tiles">
        <Tile label="counter" value={latest ? latest.counter : "—"} hint="in-memory, +1/s" />
        <Tile label="pid" value={latest ? latest.pid : "—"} hint="same = same process" />
        <Tile label="boot_id" value={latest ? latest.boot_id.slice(0, 8) : "—"} hint="same = same kernel" />
        <Tile label="events" value={events.length} hint="received on one conn" />
        <Tile label="last pause" value={mig?.pauseMs != null ? `${mig.pauseMs} ms` : "—"} hint="VM frozen" />
        <Tile label="moved" value={mig?.bytesTransferred ? `${(mig.bytesTransferred / 1e6).toFixed(0)} MB` : "—"} hint="snapshot + disk" />
      </div>

      {/* controls */}
      <div className="controls">
        {!sandbox ? (
          <button onClick={provision} aria-busy={busy} disabled={busy}>
            {busy ? "Provisioning…" : "Provision VM on worker-a"}
          </button>
        ) : (
          <button onClick={migrate} aria-busy={busy} disabled={busy}>
            {migrating ? `Migrating… (${mig!.phase})` : `Migrate to ${other(sandbox.region)}`}
          </button>
        )}
        {migrating && <progress value={mig!.bytesTransferred || undefined} max={mig!.bytesTotal || undefined} />}
      </div>

      {/* live log */}
      <article className="log">
        <header>Event log <small>(before / after migration)</small></header>
        <div className="lines">
          {log.length === 0 && <div className="empty">waiting for events…</div>}
          {log.map((it, i) =>
            it.kind === "mark" ? (
              <div key={i} className={`line mark ${it.ok ? "ok" : "bad"}`}>⇄ {it.text}</div>
            ) : (
              <div key={i} className="line">
                <span className={`tag ${it.region}`}>{it.region}</span>
                <code>{JSON.stringify(it.ev)}</code>
              </div>
            ),
          )}
          <div ref={logEnd} />
        </div>
      </article>

      <footer><small>control plane: {API}</small></footer>
    </main>
  );
}

function Tile({ label, value, hint }: { label: string; value: ReactNode; hint: string }) {
  return (
    <article className="tile">
      <small>{label}</small>
      <div className="v">{value}</div>
      <small className="hint">{hint}</small>
    </article>
  );
}
