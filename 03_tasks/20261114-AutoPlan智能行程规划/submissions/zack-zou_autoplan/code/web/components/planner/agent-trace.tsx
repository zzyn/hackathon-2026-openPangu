"use client";

import { BrainCircuit, Check, ChevronRight, Database, Loader2, MessageSquareText, Route, ShieldCheck, Square, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";

export interface TraceStep {
  name: string;
  args: Record<string, unknown>;
  result?: Record<string, unknown>;
}

export interface TraceState {
  steps: TraceStep[];
  reasoning: string;
  draft: string;
  retries: string[];
  round: number;
  done: boolean;
  error: string | null;
  endedAt?: number;
}

export const EMPTY_TRACE: TraceState = { steps: [], reasoning: "", draft: "", retries: [], round: 0, done: false, error: null };

export const TOOL_LABEL: Record<string, string> = {
  parse_request: "理解需求",
  get_weather: "查询天气",
  search_pois: "检索景点",
  search_hotels: "检索酒店",
  get_intercity: "查询城际交通",
  find_places: "按条件找地点",
  plan_itinerary: "规划路线",
};

const PHASES = [
  { key: "understand", label: "理解需求", icon: MessageSquareText, tools: ["parse_request"] },
  { key: "query", label: "查询数据库", icon: Database, tools: ["get_weather", "search_pois", "search_hotels", "get_intercity", "find_places"] },
  { key: "plan", label: "规划路线", icon: Route, tools: ["plan_itinerary"] },
  { key: "verify", label: "核验输出", icon: ShieldCheck, tools: [] },
];

function summarize(step: TraceStep): string {
  const r = step.result;
  if (!r) return "执行中…";
  if (typeof r.error === "string") return `错误：${r.error}`;
  switch (step.name) {
    case "parse_request": {
      const p = r.party as { adults: number; seniors: number; children: number } | undefined;
      const needs = (r.needs_active as string[] | undefined)?.join("、");
      return [
        r.origin_name ? `${r.origin_name}→${r.city_name}` : r.city_name,
        r.date && `${r.date}${r.weekday ? `（${r.weekday}）` : ""}`,
        `${r.days} 天`,
        p && `${p.adults} 成人 ${p.seniors} 老人 ${p.children} 儿童`,
        needs && `需求：${needs}`,
      ]
        .filter(Boolean)
        .join(" · ");
    }
    case "get_weather":
      return r.available === false ? String(r.note) : `${r.city} ${r.date} ${r.condition} ${r.temp_min}~${r.temp_max}℃`;
    case "search_pois": {
      const pois = (r.pois as { closed_on_date: boolean }[]) ?? [];
      const closed = pois.filter((p) => p.closed_on_date).length;
      return `${r.count} 个景点${closed ? `，其中 ${closed} 个当天闭馆` : ""}`;
    }
    case "search_hotels":
      return `${(r.hotels as unknown[]).length} 家酒店`;
    case "find_places":
      return `满足条件 ${r.total_matched} 处，返回 ${(r.places as unknown[]).length} 处`;
    case "get_intercity":
      return `${(r.routes as unknown[]).length} 条线路`;
    case "plan_itinerary": {
      const days = (r.days as { timeline: string[] }[]) ?? [];
      return `${days.length} 天 · ${(r.warnings as string[]).length} 条提醒`;
    }
    default:
      return "完成";
  }
}

function StepRow({ step, index }: { step: TraceStep; index: number }) {
  const [open, setOpen] = useState(false);
  const err = step.result && typeof step.result.error === "string";
  const argText = Object.keys(step.args).length ? JSON.stringify(step.args) : "";
  return (
    <li className="animate-in fade-in slide-in-from-left-1">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-left hover:bg-muted/60"
      >
        <span
          className={cn(
            "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold",
            !step.result ? "bg-brand-soft text-primary" : err ? "bg-danger-soft text-destructive" : "bg-success-soft text-success",
          )}
        >
          {!step.result ? <Loader2 className="size-3 animate-spin" /> : err ? "!" : index + 1}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-[13px]">
            <span className="font-medium">{TOOL_LABEL[step.name] ?? step.name}</span>
            <code className="text-[11px] text-muted-foreground">{step.name}</code>
          </div>
          <div className={cn("truncate text-xs", err ? "text-destructive" : "text-muted-foreground")}>{summarize(step)}</div>
        </div>
        <ChevronRight className={cn("mt-1 size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
      </button>
      {open && (
        <div className="mx-2 mb-2 space-y-1.5 rounded-md bg-muted/60 p-2 font-mono text-[11px] leading-relaxed">
          {argText && (
            <div className="break-all">
              <span className="text-primary">参数</span> {argText}
            </div>
          )}
          {step.result && (
            <pre className="thin-scroll max-h-56 overflow-auto break-all whitespace-pre-wrap text-muted-foreground">
              {JSON.stringify(step.result, null, 1)}
            </pre>
          )}
        </div>
      )}
    </li>
  );
}

export function AgentTrace({
  trace,
  running,
  offline,
  startedAt,
  onStop,
}: {
  trace: TraceState;
  running: boolean;
  offline: boolean;
  startedAt?: number | null;
  onStop?: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [running]);
  const elapsed = startedAt ? Math.max(0, Math.round(((running ? now : trace.endedAt ?? now) - startedAt) / 1000)) : 0;
  const thinkRef = useRef<HTMLDivElement>(null);
  const [showThink, setShowThink] = useState(true);
  useEffect(() => {
    thinkRef.current?.scrollTo({ top: thinkRef.current.scrollHeight });
  }, [trace.reasoning]);

  const called = new Set(trace.steps.filter((s) => s.result).map((s) => s.name));
  const phaseState = PHASES.map((ph, i) => {
    if (ph.key === "verify") return trace.done ? "done" : called.has("plan_itinerary") && running ? "active" : "idle";
    const done = ph.tools.some((t) => called.has(t));
    const nextDone = PHASES.slice(i + 1).some((n) => n.tools.some((t) => called.has(t)));
    if (done && (nextDone || trace.done)) return "done";
    if (done || (running && i === 0 && !trace.steps.length)) return "active";
    return "idle";
  });

  return (
    <Card className="gap-3">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-sm">
          <BrainCircuit className="size-4 text-primary" />
          {offline ? "规则编排过程" : "Agent 编排过程"}
          {!offline && trace.round > 0 && <Badge variant="brand">第 {trace.round} 轮</Badge>}
          {running && <Loader2 className="size-3.5 animate-spin text-muted-foreground" />}
          {startedAt && (
            <span className="text-xs font-normal text-muted-foreground tabular-nums">
              {running ? "已用" : "用时"} {elapsed} 秒
            </span>
          )}
          {running && onStop && (
            <Button variant="outline" size="xs" className="ml-auto" onClick={onStop}>
              <Square className="fill-current" /> 停止
            </Button>
          )}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <ol className="grid grid-cols-4 gap-1.5">
          {PHASES.map((ph, i) => {
            const st = phaseState[i];
            const Icon = ph.icon;
            return (
              <li
                key={ph.key}
                className={cn(
                  "relative flex flex-col items-center gap-1 rounded-lg border px-1 py-2 text-[11px] transition-all",
                  st === "done" && "border-success/40 bg-success-soft/50 text-success",
                  st === "active" && "border-primary/50 bg-brand-soft text-primary shadow-[0_0_0_3px] shadow-primary/10",
                  st === "idle" && "text-muted-foreground",
                )}
              >
                {st === "done" ? <Check className="size-4" /> : st === "active" ? <Loader2 className="size-4 animate-spin" /> : <Icon className="size-4" />}
                <span className="font-medium">{ph.label}</span>
              </li>
            );
          })}
        </ol>

        {trace.steps.length > 0 && (
          <ul className="thin-scroll max-h-72 space-y-0.5 overflow-y-auto">
            {trace.steps.map((s, i) => (
              <StepRow key={i} step={s} index={i} />
            ))}
          </ul>
        )}

        {trace.retries.map((r, i) => (
          <div key={i} className="flex items-center gap-1.5 rounded-md bg-warning-soft px-2 py-1 text-xs text-warning">
            <TriangleAlert className="size-3.5" /> {r}，正在重试
          </div>
        ))}

        {trace.reasoning && (
          <div>
            <button
              type="button"
              onClick={() => setShowThink((v) => !v)}
              className="mb-1 flex cursor-pointer items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
            >
              <ChevronRight className={cn("size-3.5 transition-transform", showThink && "rotate-90")} />
              思维链（{trace.reasoning.length} 字）
            </button>
            {showThink && (
              <div
                ref={thinkRef}
                className="thin-scroll max-h-48 overflow-y-auto rounded-md border-l-2 border-primary/40 bg-muted/50 px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground"
              >
                {trace.reasoning}
              </div>
            )}
          </div>
        )}

        {running && trace.draft && (
          <div className="rounded-md bg-muted/50 px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap">
            {trace.draft}
            <span className="ml-0.5 inline-block h-3 w-1.5 animate-pulse bg-primary align-middle" />
          </div>
        )}
        {trace.error && <div className="rounded-md bg-danger-soft px-3 py-2 text-xs text-destructive">{trace.error}</div>}
      </CardContent>
    </Card>
  );
}
