import type { EnvironmentBuilding } from "@sky/shared";
import type { AgentRow, EnvironmentRow, LaneEnv } from "./model.js";
import type { CredentialList } from "./subscriptions.js";

/** The page's calls to `/v1`: every one carries the key as a bearer. The only writes are the credential order, the pool switch and an environment's account. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
  get notAllowed() {
    return this.status === 403;
  }
}

const MAX_PAGES = 10;

export function createApi(
  key: string,
  onUnauthorized: () => void,
  doFetch: typeof fetch = (...args) => fetch(...args),
) {
  async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await doFetch(path, {
      ...init,
      headers: {
        ...(init.body ? { "content-type": "application/json" } : {}),
        authorization: `Bearer ${key}`,
        accept: "application/json",
      },
    });
    if (res.status === 401) {
      onUnauthorized();
      throw new ApiError(401, "the key was refused");
    }
    if (!res.ok)
      throw new ApiError(res.status, `${path} answered ${res.status}`);
    return (await res.json()) as T;
  }
  return {
    environments: async () =>
      (await call<{ data: EnvironmentRow[] }>("/v1/environments")).data,
    agents: async () => {
      const rows: AgentRow[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const q = new URLSearchParams({ limit: "200", archived: "false" });
        if (cursor) q.set("cursor", cursor);
        const res = await call<{ data: AgentRow[]; nextCursor?: string }>(
          `/v1/agents?${q}`,
        );
        rows.push(...res.data);
        cursor = res.nextCursor;
        if (!cursor) break;
      }
      return rows;
    },
    /** Every environment's runs in the last four hours, for the lanes. */
    lanes: async () => (await call<{ data: LaneEnv[] }>("/v1/lanes")).data,
    /**
     * What an environment is building: with `wait`, after asking GitHub; without, from what Sky already
     * has. A `wait` within a minute of the last `ok` lookup gets that lookup's answer unless `refresh` is set;
     * after a failed one it asks GitHub again.
     */
    building: (id: string, wait: boolean, refresh = false) =>
      call<EnvironmentBuilding>(
        `/v1/environments/${encodeURIComponent(id)}/building?wait=${wait}${refresh ? "&refresh=true" : ""}`,
      ),
    credentials: () => call<CredentialList>("/v1/claude-credentials"),
    /** Ranks the credentials named, top first, the rest keeping their order after them; the server derives the weights. */
    setOrder: (order: string[]) =>
      call<{ order: string[] }>("/v1/claude-credentials/order", {
        method: "PUT",
        body: JSON.stringify({ order }),
      }),
    /** Sets the account an environment's runs use (`pool`, `default` or a name) or whether its pool may reach API keys; each write is its own call. */
    setEnvironment: (
      id: string,
      body:
        | { claudeCredential: string }
        | { claudeFallback: "api-key" | "none" },
    ) =>
      call<EnvironmentRow>(`/v1/environments/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      }),
    setExhaustFirst: (exhaustFirst: boolean) =>
      call<{ exhaustFirst: boolean }>("/v1/claude-credentials/pool", {
        method: "PUT",
        body: JSON.stringify({ exhaustFirst }),
      }),
  };
}
export type Api = ReturnType<typeof createApi>;
