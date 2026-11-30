<script lang="ts">
  import UserMenu from "./UserMenu.svelte";
</script>

<header class="flex items-center justify-between border-b border-neutral-800 px-4 py-2 md:px-6">
  <nav class="flex gap-4">
    <a href="/" class="font-semibold">Ferry</a>
    <a href="/dashboard" class="text-neutral-400 hover:text-neutral-100">Dashboard</a>
  </nav>
  <UserMenu />
</header>
