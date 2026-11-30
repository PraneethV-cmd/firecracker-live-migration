<script lang="ts">
  let {
    value,
    busy,
    onWrite,
    onRead,
  }: { value: string | null; busy: boolean; onWrite: (v: string) => void; onRead: () => void } =
    $props();

  let draft = $state("");
</script>

<section class="card space-y-2">
  <div class="font-semibold">
    Writable disk <span class="muted">survives migration · wiped by reset</span>
  </div>
  <div class="flex flex-wrap gap-2">
    <input class="input flex-1" bind:value={draft} placeholder="value to write to /root/ferry-marker" />
    <button class="btn" disabled={busy || !draft} onclick={() => onWrite(draft)}>Write</button>
    <button class="btn-ghost" disabled={busy} onclick={onRead}>Re-read</button>
  </div>
  <div class="font-mono text-sm">on disk now: <code>{value ?? "(empty)"}</code></div>
</section>
