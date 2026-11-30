<script lang="ts">
  import type { Region } from "./types";

  let { regions, current }: { regions: Region[]; current?: string } = $props();
</script>

<section class="grid grid-cols-2 gap-4">
  {#each regions as region (region.name)}
    {@const active = region.name === current}
    <div class="card flex items-center gap-3 {active ? 'border-indigo-500' : 'opacity-60'}">
      <span class="size-2.5 rounded-full {region.online ? 'bg-emerald-500' : 'bg-red-500'}"></span>
      <div>
        <div class="font-semibold">{region.name}</div>
        <div class="muted">{region.online ? "online" : "offline"}</div>
      </div>
      {#if active}
        <span class="ml-auto rounded border border-indigo-500 px-2 text-xs text-indigo-400">VM here</span>
      {/if}
    </div>
  {/each}
</section>
