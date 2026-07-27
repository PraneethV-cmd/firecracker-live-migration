// Tiny HTTP helpers. Firecracker's API is HTTP over a unix socket, so we hit it
// with node:http + socketPath — no curl, no dependency.
import http from "node:http";

export function fcRequest(
  socketPath: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: string }> {
  const data = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    // Firecracker's HTTP server rejects chunked bodies — always send Content-Length.
    if (data !== undefined) headers["content-length"] = String(Buffer.byteLength(data));
    const req = http.request(
      { socketPath, method, path, headers },
      (res) => {
        let buf = "";
        res.on("data", (c) => (buf += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: buf }));
      },
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

// Await the FC API socket to exist and answer (it appears a moment after spawn).
export async function waitForSocket(socketPath: string, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      await fcRequest(socketPath, "GET", "/version");
      return;
    } catch {
      await sleep(50);
    }
  }
  throw new Error(`FC socket ${socketPath} not ready after ${timeoutMs}ms`);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// JSON fetch for the control-plane <-> worker-agent internal API.
export async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  if (!res.ok) throw new Error(`${init?.method ?? "GET"} ${url} -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}
