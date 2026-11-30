import net from "node:net";
import readline from "node:readline";

import type { AppRouterClient } from "@ferry/api/routers/index";
import type { GuestEvent } from "@ferry/api/routers/sandboxes";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";

export const SERVER_URL = process.env.SERVER_URL ?? "http://127.0.0.1:3000";
export const GUEST_SERVER = "python3 /opt/guest/server.py";

export async function connect(): Promise<AppRouterClient> {
  const email = process.env.FERRY_EMAIL ?? "demo@ferry.local";
  const password = process.env.FERRY_PASSWORD ?? "ferry-demo-password";
  const post = (path: string, body: object) =>
    fetch(`${SERVER_URL}/api/auth/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  let res = await post("sign-in/email", { email, password });
  if (!res.ok) res = await post("sign-up/email", { email, password, name: "ferry demo" });
  const token = res.headers.get("set-auth-token");
  if (!token) throw new Error(`auth failed: ${res.status} ${await res.text()}`);

  return createORPCClient(
    new RPCLink({ url: `${SERVER_URL}/rpc`, headers: { authorization: `Bearer ${token}` } }),
  );
}

export type Received = GuestEvent & { receivedAt: number };

export function openStream(port: number, sink: Received[]) {
  const sock = net.connect(port, "127.0.0.1");
  sock.on("error", () => {});
  readline.createInterface({ input: sock }).on("line", (line) => {
    try {
      sink.push({ ...JSON.parse(line), receivedAt: Date.now() });
    } catch {}
  });
  return sock;
}
