import type { AgentRow, EnvironmentRow } from "./model.js";
import type { Credential } from "./subscriptions.js";

/** The page's calls to `/v1`: every one carries the key as a bearer. The only write is a subscription's weight. */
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
    credentials: async () =>
      (await call<{ data: Credential[] }>("/v1/claude-credentials")).data,
    setWeight: (name: string, weight: number) =>
      call<{ name: string; weight: number }>(
        `/v1/claude-credentials/${encodeURIComponent(name)}/weight`,
        { method: "PUT", body: JSON.stringify({ weight }) },
      ),
  };
}
export type Api = ReturnType<typeof createApi>;
