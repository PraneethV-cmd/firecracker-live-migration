import { browser } from "$app/env";
import type { AppRouterClient } from "@ferry/api/routers/index";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import { QueryClient } from "@tanstack/svelte-query";

import { serverUrl } from "./auth-client";

export const createQueryClient = () =>
  new QueryClient({ defaultOptions: { queries: { enabled: browser } } });

export const client: AppRouterClient = createORPCClient(
  new RPCLink({
    url: `${serverUrl}/rpc`,
    fetch: (url, options) => fetch(url, { ...options, credentials: "include" }),
  }),
);

export const orpc = createTanstackQueryUtils(client);
