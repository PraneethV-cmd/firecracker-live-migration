import net from "node:net";

export class Proxy {
  private target: { host: string; port: number } | null = null;
  private readonly server = net.createServer((client) => void this.pipe(client));
  private readonly upstreams = new Set<net.Socket>();

  constructor(readonly port: number) {}

  listen() {
    return new Promise<void>((resolve) => this.server.listen(this.port, resolve));
  }

  close() {
    this.server.close();
    for (const u of this.upstreams) u.destroy();
  }

  setTarget(host: string, port: number) {
    this.target = { host, port };
    for (const u of this.upstreams) u.destroy();
  }

  private async pipe(client: net.Socket) {
    let upstream: net.Socket | null = null;
    client.on("error", () => {});
    client.on("data", (d) => upstream?.write(d));

    while (!client.destroyed) {
      if (!this.target) {
        await Bun.sleep(50);
        continue;
      }
      const { host, port } = this.target;
      const conn = net.connect(port, host);
      upstream = conn;
      this.upstreams.add(conn);
      conn.on("data", (d) => client.destroyed || client.write(d));
      await new Promise<void>((resolve) => {
        conn.on("close", () => resolve());
        conn.on("error", () => resolve());
      });
      this.upstreams.delete(conn);
      upstream = null;
      if (!client.destroyed) await Bun.sleep(100);
    }
  }
}
