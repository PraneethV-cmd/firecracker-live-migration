<script lang="ts">
  import type { LogItem } from "./types";

  let { items, regions }: { items: LogItem[]; regions: string[] } = $props();
  let box = $state<HTMLDivElement>();

  const colors = ["bg-blue-700", "bg-emerald-700", "bg-amber-700", "bg-fuchsia-700"];
  const color = (region: string) => colors[regions.indexOf(region) % colors.length] ?? colors[0];

  $effect(() => {
    if (box && items.length) box.scrollTop = box.scrollHeight;
  });
</script>

<section class="card">
  <div class="mb-2 font-semibold">Event log <span class="muted">before / after migration</span></div>
  <div bind:this={box} class="max-h-80 overflow-y-auto font-mono text-xs">
    {#each items as item, i (i)}
      {#if item.kind === "mark"}
        <div class="my-1 rounded px-2 py-1 font-semibold {item.ok ? 'bg-emerald-950 text-emerald-400' : 'bg-red-950 text-red-400'}">
          ⇄ {item.text}
        </div>
      {:else}
        <div class="truncate border-b border-neutral-800 py-0.5">
          <span class="mr-2 rounded px-1.5 text-white {color(item.region)}">{item.region}</span>
          {JSON.stringify(item.event)}
        </div>
      {/if}
    {:else}
      <div class="muted">waiting for events…</div>
    {/each}
  </div>
</section>
