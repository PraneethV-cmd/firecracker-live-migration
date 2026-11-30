import { createAuthClient } from "better-auth/svelte";

import { ENV } from "../env.generated";

const internalUrl = typeof window === "undefined" ? process.env.SERVER_URL : undefined;

export const serverUrl = (internalUrl ?? ENV.PUBLIC_SERVER_URL).replace(/\/$/, "");

export const authClient = createAuthClient({ baseURL: `${serverUrl}/api/auth` });
