<script lang="ts">
  import { goto } from "$app/navigation";
  import { authClient } from "#lib/auth-client.ts";

  const session = authClient.useSession();

  const signOut = () => authClient.signOut({ fetchOptions: { onSuccess: () => goto("/") } });
</script>

{#if $session.isPending}
  <div class="h-8 w-24 animate-pulse rounded bg-neutral-800"></div>
{:else if $session.data?.user}
  <div class="flex items-center gap-3">
    <span class="hidden text-sm text-neutral-400 sm:inline">{$session.data.user.email}</span>
    <button class="btn-ghost" onclick={signOut}>Sign out</button>
  </div>
{:else}
  <a href="/login" class="btn">Sign in</a>
{/if}
