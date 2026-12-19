import type { Meta, Source, StreamEvent, TripRequest } from "./types";

async function getJSON<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error || `请求失败（${res.status}）`);
  return data as T;
}

export const api = {
  meta: () => getJSON<Meta>("/api/meta"),
  parse: (text: string) =>
    getJSON<{ request: TripRequest }>("/api/parse", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    }),
  plans: () =>
    getJSON<{ plans: { id: number; created_at: string; text: string; mode: string; city: string; title: string }[] }>(
      "/api/plans",
    ),
  plan: (id: number) => getJSON<Record<string, unknown>>(`/api/plans/${id}`),
  dbStats: () => getJSON<{ stats: Record<string, number>; path: string }>("/api/db/stats"),
  table: (name: string, limit = 500) =>
    getJSON<{ table: string; rows: Record<string, unknown>[] }>(`/api/db/table/${name}?limit=${limit}`),
  sources: async () => (await api.table("sources")).rows as unknown as Source[],
};

/** 读取 /api/plan/stream 的 SSE 事件流 */
export async function streamPlan(
  body: { text: string; overrides: Record<string, unknown>; offline: boolean; thinking: boolean },
  onEvent: (e: StreamEvent) => void,
  signal?: AbortSignal,
) {
  const res = await fetch("/api/plan/stream", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) {
    const data = await res.json().catch(() => ({}));
    throw new Error((data as { error?: string }).error || `请求失败（${res.status}）`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const chunk = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const line = chunk.split("\n").find((l) => l.startsWith("data:"));
      if (line) onEvent(JSON.parse(line.slice(5).trim()) as StreamEvent);
    }
  }
}
