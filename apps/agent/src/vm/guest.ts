import net from "node:net";

import { ExecResult } from "@ferry/agent-contract";

export const GUEST_AGENT_PORT = 9000;

export function guestRpc(hostIp: string, req: Record<string, unknown>): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(GUEST_AGENT_PORT, hostIp, () =>
      sock.write(`${JSON.stringify(req)}\n`),
    );
    let buf = "";
    sock.setTimeout(5000, () => sock.destroy(new Error("guest rpc timeout")));
    sock.on("error", reject);
    sock.on("data", (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      sock.end();
      try {
        resolve(ExecResult.parse(JSON.parse(buf.slice(0, nl))));
      } catch {
        reject(new Error("malformed guest reply"));
      }
    });
  });
}

export function tcpProbe(host: string, port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect(port, host, () => {
      sock.end();
      resolve(true);
    });
    sock.on("error", () => resolve(false));
    sock.setTimeout(timeoutMs, () => {
      sock.destroy();
      resolve(false);
    });
  });
}
