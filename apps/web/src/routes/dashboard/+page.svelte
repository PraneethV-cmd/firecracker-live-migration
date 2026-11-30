<script lang="ts">
  import { client, orpc } from "#lib/orpc.ts";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";

  import DiskProof from "../../components/dashboard/DiskProof.svelte";
  import EventLog from "../../components/dashboard/EventLog.svelte";
  import MigrationHistory from "../../components/dashboard/MigrationHistory.svelte";
  import RegionCards from "../../components/dashboard/RegionCards.svelte";
  import StatTiles from "../../components/dashboard/StatTiles.svelte";
  import { mb, TERMINAL, type GuestEvent, type LogItem, type Migration } from "../../components/dashboard/types";

  const SERVER_CMD = "python3 /opt/guest/server.py";
  const MARKER = "/root/ferry-marker";

  const queryClient = useQueryClient();
  const regions = createQuery(() => orpc.regions.queryOptions({ refetchInterval: 5000 }));
  const sandboxes = createQuery(() => orpc.sandboxes.list.queryOptions({ refetchInterval: 5000 }));
  const sandbox = $derived(sandboxes.data?.[0]);
  const history = createQuery(() => ({
    ...orpc.migrations.list.queryOptions({ input: { sandboxId: sandbox?.id ?? "" } }),
    enabled: !!sandbox,
    refetchInterval: 5000,
  }));

  const regionNames = $derived(regions.data?.map((r) => r.name) ?? []);
  const destination = $derived(regionNames.find((r) => r !== sandbox?.region));

  let events = $state<GuestEvent[]>([]);
  let log = $state<LogItem[]>([]);
  let migration = $state<Migration>();
  let marker = $state<string | null>(null);
  let busy = $state(false);
  const migrating = $derived(!!migration && !TERMINAL.has(migration.phase));

  const mark = (text: string, ok: boolean) => (log = [...log, { kind: "mark", text, ok }]);
  const refresh = () => queryClient.invalidateQueries();

  async function run(label: string, action: () => Promise<void>) {
    busy = true;
    try {
      await action();
    } catch (error) {
      mark(`${label} failed: ${error instanceof Error ? error.message : String(error)}`, false);
    } finally {
      busy = false;
    }
  }

  $effect(() => {
    const id = sandbox?.id;
    if (!id) return;
    const controller = new AbortController();
    (async () => {
      const stream = await client.sandboxes.events({ id }, { signal: controller.signal });
      for await (const event of stream) {
        events = [...events.slice(-120), event];
        log = [...log.slice(-300), { kind: "event", event, region: sandbox?.region ?? "" }];
      }
    })().catch(() => {});
    return () => controller.abort();
  });

  $effect(() => {
    if (sandbox?.id) void readMarker();
  });

  async function readMarker() {
    if (!sandbox) return;
    const result = await client.sandboxes.exec({ id: sandbox.id, command: `cat ${MARKER} 2>/dev/null` });
    marker = result.stdout?.trim() || null;
  }

  const provision = () =>
    run("provision", async () => {
      const region = regions.data?.find((r) => r.online)?.name;
      if (!region) throw new Error("no online region");
      const created = await client.sandboxes.create({ region, cpu: 2, memoryMb: 512 });
      await client.sandboxes.exec({ id: created.id, command: SERVER_CMD, background: true });
      await client.sandboxes.expose({ id: created.id, guestPort: 8080 });
      await refresh();
    });

  const migrate = (fault?: "restore") =>
    run("migration", async () => {
      if (!sandbox || !destination) return;
      const from = sandbox.region;
      const started = await client.migrations.start({ sandboxId: sandbox.id, destination, fault });
      for await (const m of await client.migrations.watch({ id: started.id })) migration = m;
      const m = migration;
      if (m?.phase === "done") {
        mark(`migrated ${from} → ${m.to} · pause ${m.pauseMs}ms · ${mb(m.bytesTransferred)} moved`, true);
      } else if (m) {
        mark(`migration ${m.phase}: ${m.error ?? ""}`, false);
      }
      await refresh();
      await readMarker();
    });

  const cancel = () => migration && client.migrations.cancel({ id: migration.id }).catch(() => {});

  const togglePause = () =>
    run("pause", async () => {
      if (!sandbox) return;
      if (sandbox.state === "paused") await client.sandboxes.resume({ id: sandbox.id });
      else await client.sandboxes.pause({ id: sandbox.id });
      await refresh();
    });

  const reset = () =>
    run("reset", async () => {
      if (!sandbox) return;
      events = [];
      await client.sandboxes.reset({ id: sandbox.id });
      await client.sandboxes.exec({ id: sandbox.id, command: SERVER_CMD, background: true });
      mark("reset — cold boot: new boot_id, counter back to 0, disk wiped", false);
      await readMarker();
      await refresh();
    });

  const writeMarker = (value: string) =>
    run("disk write", async () => {
      if (!sandbox) return;
      await client.sandboxes.writeFile({ id: sandbox.id, path: MARKER, content: value });
      await readMarker();
    });
</script>

<div class="mx-auto max-w-4xl space-y-5 px-4 py-8">
  <header>
    <h1 class="text-2xl font-bold">Live migration</h1>
    <p class="text-neutral-400">A running microVM moving between hosts — same process, continuous stream.</p>
  </header>

  <RegionCards regions={regions.data ?? []} current={sandbox?.region} />
  <StatTiles latest={events.at(-1)} count={events.length} {migration} />

  <section class="flex flex-wrap items-center gap-3">
    {#if !sandbox}
      <button class="btn" onclick={provision} disabled={busy || sandboxes.isPending}>
        {busy ? "Provisioning…" : "Provision VM"}
      </button>
    {:else}
      <button class="btn" onclick={() => migrate()} disabled={busy || !destination}>
        {migrating ? `Migrating… (${migration?.phase})` : `Migrate to ${destination ?? "—"}`}
      </button>
      <button
        class="btn-danger"
        onclick={() => migrate("restore")}
        disabled={busy || !destination}
        title="Pauses and snapshots the source, then forces the destination to fail. The real rollback path runs."
      >
        Demo failure &amp; rollback
      </button>
      <button class="btn-ghost" onclick={togglePause} disabled={busy}>
        {sandbox.state === "paused" ? "Resume" : "Pause"}
      </button>
      <button class="btn-ghost" onclick={reset} disabled={busy}>Reset (cold boot)</button>
    {/if}
    {#if migrating && migration}
      <progress class="min-w-32 flex-1" value={migration.bytesTransferred} max={migration.bytesTotal || 1}></progress>
      <button class="btn-danger" onclick={cancel}>Cancel</button>
    {/if}
  </section>

  {#if sandbox}
    <DiskProof value={marker} {busy} onWrite={writeMarker} onRead={() => run("disk read", readMarker)} />
  {/if}
  <EventLog items={log} regions={regionNames} />
  {#if history.data?.length}
    <MigrationHistory history={history.data} />
  {/if}
</div>
