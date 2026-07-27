import Dashboard from "./Dashboard";

// Server Component (RSC): fetch the initial sandbox list on the SERVER at request
// time, then hand it to the client island that owns the live stream + migration.
// This is the correct RSC split — server does the one-shot initial fetch, the
// interactive/real-time UI is a "use client" component.
const CONTROL = process.env.CONTROL_BASE || "http://localhost:8080"; // reachable from the Next server
const API = process.env.NEXT_PUBLIC_API_BASE || "http://localhost:8080"; // reachable from the browser

export const dynamic = "force-dynamic"; // never cache — always reflect current state

export default async function Page() {
  let initial: any[] = [];
  try {
    const res = await fetch(`${CONTROL}/v1/sandboxes`, { cache: "no-store" });
    if (res.ok) initial = await res.json();
  } catch {
    /* control plane not reachable yet; the client island retries */
  }
  return <Dashboard apiBase={API} initial={initial} />;
}
