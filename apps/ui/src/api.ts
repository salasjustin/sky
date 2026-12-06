import type { AgentRow, EnvironmentRow } from "./model.js";

/** The page's read of `/v1`: every call carries the key as a bearer, and nothing here writes. */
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

export type RunSummary = {
  id: string;
  status: string;
  summary: string | null;
  usage: {
    costUsd: number;
    turns: number;
    durationMs: number;
    inputTokens: number;
    outputTokens: number;
  } | null;
  error: string | null;
  claudeCredential: string | null;
  createdAt: string;
  compareUrl: string | null;
  rollup: { published?: { branch: string } } | null;
  pendingRequest: import("./model.js").PendingRequest | null;
};

export type Credential = {
  name: string;
  kind: "subscription" | "api-key";
  limitedUntil: string | null;
  outOfCredit: boolean;
  runsToday: number;
  weight: number | null;
  usage: {
    fiveHour: { utilization: number; resetsAt: string | null } | null;
    sevenDay: { utilization: number; resetsAt: string | null } | null;
  } | null;
};

const MAX_PAGES = 10;

export function createApi(
  key: string,
  onUnauthorized: () => void,
  doFetch: typeof fetch = (...args) => fetch(...args),
) {
  async function get<T>(path: string): Promise<T> {
    const res = await doFetch(path, {
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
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
    get,
    environments: async () =>
      (await get<{ data: EnvironmentRow[] }>("/v1/environments")).data,
    agents: async () => {
      const rows: AgentRow[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const q = new URLSearchParams({ limit: "200", archived: "false" });
        if (cursor) q.set("cursor", cursor);
        const res = await get<{ data: AgentRow[]; nextCursor?: string }>(
          `/v1/agents?${q}`,
        );
        rows.push(...res.data);
        cursor = res.nextCursor;
        if (!cursor) break;
      }
      return rows;
    },
    runs: async (agentId: string) =>
      (
        await get<{ data: RunSummary[] }>(
          `/v1/agents/${encodeURIComponent(agentId)}/runs`,
        )
      ).data,
    credentials: async () =>
      (await get<{ data: Credential[] }>("/v1/claude-credentials")).data,
  };
}
export type Api = ReturnType<typeof createApi>;
