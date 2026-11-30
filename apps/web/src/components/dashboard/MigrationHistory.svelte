<script lang="ts">
  import { mb, secs, type Migration } from "./types";

  let { history }: { history: Migration[] } = $props();
</script>

<section class="card overflow-x-auto">
  <div class="mb-2 font-semibold">
    Migration history <span class="muted">per-phase timing shows where the time goes</span>
  </div>
  <table class="w-full text-left text-xs">
    <thead class="text-neutral-500">
      <tr>
        <th class="p-1.5">route</th>
        <th class="p-1.5">result</th>
        <th class="p-1.5">pause</th>
        <th class="p-1.5">moved</th>
        <th class="p-1.5">total</th>
        <th class="p-1.5">phases</th>
      </tr>
    </thead>
    <tbody>
      {#each history as m (m.id)}
        <tr class="border-t border-neutral-800 align-top">
          <td class="p-1.5">{m.from} → {m.to}</td>
          <td class="p-1.5 font-semibold {m.phase === 'done' ? 'text-emerald-400' : 'text-red-400'}">
            {m.phase}
          </td>
          <td class="p-1.5">{m.pauseMs != null ? secs(m.pauseMs) : "—"}</td>
          <td class="p-1.5">{m.bytesTransferred ? mb(m.bytesTransferred) : "—"}</td>
          <td class="p-1.5">
            {m.finishedAt ? secs(new Date(m.finishedAt).getTime() - new Date(m.startedAt).getTime()) : "—"}
          </td>
          <td class="flex flex-wrap gap-1 p-1.5">
            {#each m.timings.filter((t) => t.ms >= 50) as t (t.phase)}
              <span class="rounded bg-neutral-800 px-1.5">{t.phase} {secs(t.ms)}</span>
            {/each}
            {#if m.error}
              <span class="rounded bg-red-950 px-1.5 text-red-400">{m.error}</span>
            {/if}
          </td>
        </tr>
      {/each}
    </tbody>
  </table>
</section>
