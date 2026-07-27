// TypeScript SDK for the control plane. Mirrors the ergonomics from the brief.
import { jsonFetch, sleep } from "../shared/http.ts";
import type { Migration } from "../shared/types.ts";

const TERMINAL = new Set(["done", "failed", "rolled-back", "cancelled"]);

export class FcClient {
  constructor(private readonly base: string) {}
  sandboxes = {
    create: async (spec: { region: string; cpu: number; memoryMb: number }) => {
      const s = await jsonFetch<{ id: string }>(`${this.base}/v1/sandboxes`, {
        method: "POST", body: JSON.stringify(spec),
      });
      return new Sandbox(this.base, s.id);
    },
    get: async (id: string) => new Sandbox(this.base, id),
  };
}

export class Sandbox {
  constructor(private readonly base: string, public readonly id: string) {}

  files = {
    write: (path: string, content: string) =>
      jsonFetch(`${this.base}/v1/sandboxes/${this.id}/files`, {
        method: "PUT", body: JSON.stringify({ path, content }),
      }),
  };

  commands = {
    run: (opts: { command: string; background?: boolean }) =>
      jsonFetch(`${this.base}/v1/sandboxes/${this.id}/commands`, {
        method: "POST", body: JSON.stringify(opts),
      }),
  };

  ports = {
    expose: (opts: { guestPort: number }) =>
      jsonFetch<{ guestPort: number; proxyPort: number }>(
        `${this.base}/v1/sandboxes/${this.id}/ports`,
        { method: "POST", body: JSON.stringify(opts) },
      ),
  };

  async migrate(opts: { destination: string }) {
    const m = await jsonFetch<Migration>(`${this.base}/v1/sandboxes/${this.id}/migrations`, {
      method: "POST", body: JSON.stringify(opts),
    });
    return new MigrationHandle(this.base, this.id, m.id);
  }

  inspect = () => jsonFetch(`${this.base}/v1/sandboxes/${this.id}`);
}

export class MigrationHandle {
  constructor(private base: string, private sandboxId: string, public readonly id: string) {}
  get = () => jsonFetch<Migration>(`${this.base}/v1/sandboxes/${this.sandboxId}/migrations/${this.id}`);

  // Poll progress until the migration reaches a terminal phase.
  async *watch(): AsyncGenerator<Migration> {
    let last = "";
    while (true) {
      const m = await this.get();
      const key = `${m.phase}:${m.bytesTransferred}`;
      if (key !== last) { last = key; yield m; }
      if (TERMINAL.has(m.phase)) return;
      await sleep(200);
    }
  }
}
