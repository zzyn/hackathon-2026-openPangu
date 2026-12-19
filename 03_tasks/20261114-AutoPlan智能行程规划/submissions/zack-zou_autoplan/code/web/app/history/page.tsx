"use client";

import { Bot, History, Inbox, Loader2, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { ResultView } from "@/components/planner/result-view";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { api } from "@/lib/api";
import type { Audit, Plan } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useModelNames } from "@/components/meta-provider";

type Row = Awaited<ReturnType<typeof api.plans>>["plans"][number];
interface Detail {
  id: number;
  plan: Plan;
  answer: string;
  audit: Audit;
  mode: string;
}

export default function HistoryPage() {
  const model = useModelNames();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [active, setActive] = useState<number | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    api
      .plans()
      .then((r) => {
        setRows(r.plans);
        if (r.plans.length && active === null) setActive(r.plans[0].id);
      })
      .catch((e: Error) => setError(e.message));
  }, [active]);

  useEffect(load, [load]);

  useEffect(() => {
    if (active === null) return;
    setLoading(true);
    api
      .plan(active)
      .then((d) => setDetail(d as unknown as Detail))
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false));
  }, [active]);

  return (
    <div className="mx-auto max-w-[1600px] p-4 md:p-6">
      <header className="mb-5 flex items-end justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold tracking-tight">
            规划历史 <History className="size-5 text-primary" />
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">每次规划的需求、行程、讲解与核验结果都写入 SQLite 的 plans 表</p>
        </div>
        <Button variant="outline" size="sm" onClick={load}>
          <RefreshCw /> 刷新
        </Button>
      </header>
      {error && <div className="mb-4 rounded-lg bg-danger-soft px-3 py-2 text-sm text-destructive">{error}</div>}
      <div className="grid items-start gap-5 lg:grid-cols-[340px_1fr]">
        <Card className="gap-0 py-0 lg:sticky lg:top-0">
          <CardHeader className="border-b py-3">
            <CardTitle className="text-sm">共 {rows?.length ?? 0} 条</CardTitle>
          </CardHeader>
          <CardContent className="thin-scroll max-h-[calc(100vh-200px)] space-y-1 overflow-y-auto p-2">
            {rows === null && <Loader2 className="mx-auto my-6 size-5 animate-spin text-muted-foreground" />}
            {rows?.length === 0 && (
              <div className="flex flex-col items-center gap-2 py-10 text-sm text-muted-foreground">
                <Inbox className="size-8" />
                还没有规划记录
              </div>
            )}
            {rows?.map((r) => (
              <button
                key={r.id}
                onClick={() => setActive(r.id)}
                className={cn(
                  "w-full cursor-pointer rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-muted",
                  active === r.id && "bg-brand-soft hover:bg-brand-soft",
                )}
              >
                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] text-muted-foreground tabular-nums">#{r.id}</span>
                  <Badge variant={r.mode === "agent" ? "default" : "secondary"} className="px-1.5 py-0 text-[10px]">
                    <Bot />
                    {r.mode === "agent" ? model.short : "离线"}
                  </Badge>
                  <span className="ml-auto text-[11px] text-muted-foreground">{r.created_at.slice(5, 16)}</span>
                </div>
                <div className="mt-1 line-clamp-2 text-[13px]">{r.text}</div>
                <div className="mt-0.5 truncate text-[11px] text-muted-foreground">{r.title}</div>
              </button>
            ))}
          </CardContent>
        </Card>
        <div className="min-w-0">
          {loading && <Loader2 className="mx-auto my-10 size-6 animate-spin text-muted-foreground" />}
          {!loading && detail?.plan && (
            <ResultView key={detail.id} plan={detail.plan} answer={detail.answer} audit={detail.audit} mode={detail.mode} planId={detail.id} />
          )}
        </div>
      </div>
    </div>
  );
}
