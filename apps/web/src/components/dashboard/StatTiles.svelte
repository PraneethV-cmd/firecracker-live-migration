<script lang="ts">
  import { mb, type GuestEvent, type Migration } from "./types";

  let { latest, count, migration }: { latest?: GuestEvent; count: number; migration?: Migration } =
    $props();

  const tiles = $derived([
    { label: "counter", value: latest?.counter ?? "—", hint: "in-memory, +1/s" },
    { label: "pid", value: latest?.pid ?? "—", hint: "same = same process" },
    { label: "boot_id", value: latest?.boot_id.slice(0, 8) ?? "—", hint: "same = same kernel" },
    { label: "events", value: count, hint: "on one connection" },
    {
      label: "last pause",
      value: migration?.pauseMs != null ? `${migration.pauseMs} ms` : "—",
      hint: "VM frozen",
    },
    {
      label: "moved",
      value: migration?.bytesTransferred ? mb(migration.bytesTransferred) : "—",
      hint: "snapshot + disk",
    },
  ]);
</script>

<section class="grid grid-cols-2 gap-3 sm:grid-cols-3">
  {#each tiles as tile (tile.label)}
    <div class="card">
      <div class="muted">{tile.label}</div>
      <div class="text-2xl font-bold tabular-nums">{tile.value}</div>
      <div class="muted">{tile.hint}</div>
    </div>
  {/each}
</section>
