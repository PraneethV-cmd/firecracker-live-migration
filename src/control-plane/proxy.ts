// The stable client-facing address. The client keeps ONE connection to this
// proxy for the whole migration. Internally the proxy holds an upstream
// connection to the CURRENT VM's published host:port; at cutover we repoint it
// to the destination host and it reconnects, keeping the client's socket alive.
import net from "node:net";
import { sleep } from "../shared/http.ts";

export class Proxy {
  private target: { host: string; port: number } | null = null;
  private server: net.Server;
  private upstreams = new Set<net.Socket>();

  constructor(public readonly listenPort: number) {
    this.server = net.createServer((client) => this.handleClient(client));
  }

  // host:port is the VM's address as reachable from THIS process — on two hosts
  // that's the worker host's IP and a published port (see agent /publish).
  setTarget(host: string, port: number) {
    this.target = { host, port };
    console.log(`[proxy :${this.listenPort}] target -> ${host}:${port}`);
    // The old VM is killed with SIGKILL at fencing, so its socket never sends
    // FIN/RST and would hang the loop. Drop current upstreams to force a
    // reconnect to the NEW target.
    for (const u of this.upstreams) u.destroy();
  }

  start(): Promise<void> {
    return new Promise((res) => this.server.listen(this.listenPort, () => res()));
  }
  stop() { this.server.close(); }

  private async handleClient(client: net.Socket) {
    client.on("error", () => {});
    let current: net.Socket | null = null;
    client.on("data", (d) => { if (current && !current.destroyed) current.write(d); });

    while (!client.destroyed) {
      if (!this.target) { await sleep(50); continue; }
      const { host, port } = this.target;
      const upstream = net.connect(port, host);
      current = upstream;
      this.upstreams.add(upstream);
      upstream.on("connect", () => console.log(`[proxy :${this.listenPort}] upstream connected ${host}:${port}`));
      upstream.on("error", () => {});
      await new Promise<void>((resolve) => {
        upstream.on("data", (d) => { if (!client.destroyed) client.write(d); });
        upstream.on("close", () => { console.log(`[proxy :${this.listenPort}] upstream closed ${host}:${port}`); resolve(); });
        upstream.on("error", resolve);
      });
      this.upstreams.delete(upstream);
      current = null;
      if (!client.destroyed) await sleep(100);
    }
  }
}
