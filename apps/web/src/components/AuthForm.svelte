<script lang="ts">
  import { goto } from "$app/navigation";
  import { authClient } from "#lib/auth-client.ts";
  import { z } from "zod";

  const SignIn = z.object({ email: z.email(), password: z.string().min(1, "Password is required") });
  const SignUp = SignIn.extend({
    name: z.string().min(2, "Name must be at least 2 characters"),
    password: z.string().min(8, "Password must be at least 8 characters"),
  });

  let mode = $state<"sign-in" | "sign-up">("sign-in");
  let name = $state("");
  let email = $state("");
  let password = $state("");
  let error = $state<string | null>(null);
  let pending = $state(false);

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    const parsed =
      mode === "sign-in"
        ? SignIn.safeParse({ email, password })
        : SignUp.safeParse({ name, email, password });
    if (!parsed.success) {
      error = parsed.error.issues[0]?.message ?? "Invalid input";
      return;
    }
    pending = true;
    error = null;
    const { error: failure } =
      mode === "sign-in"
        ? await authClient.signIn.email({ email, password })
        : await authClient.signUp.email({ name, email, password });
    pending = false;
    if (failure) error = failure.message ?? "Something went wrong";
    else await goto("/dashboard");
  }
</script>

<form class="card mx-auto mt-16 w-full max-w-sm space-y-4" onsubmit={submit}>
  <h1 class="text-2xl font-bold">{mode === "sign-in" ? "Welcome back" : "Create account"}</h1>

  {#if mode === "sign-up"}
    <label class="block space-y-1 text-sm">
      <span>Name</span>
      <input class="input" bind:value={name} autocomplete="name" />
    </label>
  {/if}
  <label class="block space-y-1 text-sm">
    <span>Email</span>
    <input class="input" type="email" bind:value={email} autocomplete="email" />
  </label>
  <label class="block space-y-1 text-sm">
    <span>Password</span>
    <input class="input" type="password" bind:value={password} autocomplete="current-password" />
  </label>

  {#if error}
    <p class="text-sm text-red-400" role="alert">{error}</p>
  {/if}

  <button class="btn w-full" type="submit" disabled={pending}>
    {pending ? "Please wait…" : mode === "sign-in" ? "Sign in" : "Sign up"}
  </button>
  <button
    type="button"
    class="w-full text-sm text-indigo-400 hover:text-indigo-300"
    onclick={() => (mode = mode === "sign-in" ? "sign-up" : "sign-in")}
  >
    {mode === "sign-in" ? "Need an account? Sign up" : "Have an account? Sign in"}
  </button>
</form>
