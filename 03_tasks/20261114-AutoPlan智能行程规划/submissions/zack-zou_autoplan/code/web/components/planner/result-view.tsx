"use client";

import {
  BedDouble,
  Bot,
  CalendarDays,
  Database,
  Footprints,
  Info,
  ListOrdered,
  Map as MapIcon,
  Printer,
  Receipt,
  TriangleAlert,
  Users,
  Wallet,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tip } from "@/components/ui/tooltip";
import type { Audit, Plan } from "@/lib/types";
import { cn } from "@/lib/utils";
import { NEED_ICON, SourceChip, WeatherIcon, WeatherInline, money } from "./common";
import { Answer, AuditBadges, CostPanel, SourcesPanel } from "./panels";
import { RouteMap } from "./route-map";
import { DayTimeline } from "./timeline";
import { useMeta, useModelNames } from "@/components/meta-provider";

function Stat({ icon, label, value, sub }: { icon: ReactNode; label: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="flex items-start gap-3 rounded-xl border bg-card p-3">
      <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-primary [&_svg]:size-[18px]">{icon}</div>
      <div className="min-w-0">
        <div className="text-[11px] text-muted-foreground">{label}</div>
        <div className="truncate text-[15px] font-semibold tabular-nums">{value}</div>
        {sub && <div className="truncate text-[11px] text-muted-foreground">{sub}</div>}
      </div>
    </div>
  );
}

export function ResultView({
  plan,
  answer,
  audit,
  mode,
  planId,
}: {
  plan: Plan;
  answer: string;
  audit: Audit;
  mode: "agent" | "offline" | string;
  planId?: number | null;
}) {
  const model = useModelNames();
  const { sources } = useMeta();
  const firstWeather = plan.days[0].weather;
  const weatherNote = firstWeather && sources[firstWeather.source]?.kind === "api" ? "Open-Meteo 实时预报" : "天气为样例数据";
  const [dayIdx, setDayIdx] = useState(0);
  const [hover, setHover] = useState<string | null>(null);
  const day = plan.days[Math.min(dayIdx, plan.days.length - 1)];
  const req = plan.request;
  const stops = plan.days.reduce((s, d) => s + d.stats.stops, 0);
  const walk = plan.days.reduce((s, d) => s + d.stats.walk_m, 0);
  const totals = Object.entries(plan.cost.totals);

  return (
    <div className="space-y-4 animate-in fade-in slide-in-from-bottom-2 duration-500">
      {/* 标题 */}
      <Card className="overflow-hidden py-0">
        <div className="bg-gradient-to-r from-sky-500/10 via-indigo-500/10 to-transparent px-5 py-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="mb-1 flex flex-wrap items-center gap-1.5">
                <Badge variant={mode === "agent" ? "default" : "secondary"}>
                  <Bot />
                  {mode === "agent" ? `${model.short} 编排` : "离线规则编排"}
                </Badge>
                {planId && <Badge variant="outline">已存入 SQLite · #{planId}</Badge>}
                <Badge variant="outline">{plan.city.country}</Badge>
              </div>
              <h2 className="text-lg font-bold tracking-tight">{plan.title}</h2>
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                <span>{req.transport_label}</span>·<span>{req.pace_label}节奏</span>·
                <span>
                  {req.start_time}–{req.end_time}
                </span>
                {req.needs_active.map((n) => (
                  <Badge key={n} variant="brand">
                    {n}
                  </Badge>
                ))}
              </div>
            </div>
            <div className="flex flex-col items-end gap-2">
              <AuditBadges audit={audit} />
              <Button variant="ghost" size="xs" onClick={() => window.print()} className="print:hidden">
                <Printer /> 打印行程
              </Button>
            </div>
          </div>
        </div>
      </Card>

      {/* 概览 */}
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <Stat
          icon={day.weather ? <WeatherIcon condition={day.weather.condition} /> : <CalendarDays />}
          label={`${plan.days[0].date} ${plan.days[0].weekday}`}
          value={plan.days[0].weather ? `${plan.days[0].weather.condition} ${plan.days[0].weather.temp_min}~${plan.days[0].weather.temp_max}℃` : "无天气数据"}
          sub={plan.days.length > 1 ? `共 ${plan.days.length} 天 · ${weatherNote}` : weatherNote}
        />
        <Stat icon={<ListOrdered />} label="站点" value={`${stops} 个景点`} sub={`排队合计 ${plan.days.reduce((s, d) => s + d.stats.queue_min, 0)} 分钟`} />
        <Stat icon={<Footprints />} label="累计步行" value={`${(walk / 1000).toFixed(1)} km`} sub={`交通耗时 ${plan.days.reduce((s, d) => s + d.stats.travel_min, 0)} 分钟`} />
        <Stat
          icon={<Wallet />}
          label="预估费用"
          value={totals.map(([c, v]) => money(v, c)).join(" + ")}
          sub={
            <span className="inline-flex items-center gap-1">
              <Users className="size-3" />
              {req.group_size} 人 · 人均 {Object.entries(plan.cost.per_person).map(([c, v]) => money(v, c)).join(" + ")}
            </span>
          }
        />
      </div>

      {/* 特殊需求覆盖 */}
      {plan.needs_coverage.length > 0 && (
        <Card className="gap-3">
          <CardHeader>
            <CardTitle className="text-sm">特殊人群需求覆盖</CardTitle>
            <CardDescription>逐站对照数据库中的无障碍 / AED / 停车 / 步行强度标注</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {plan.needs_coverage.map((c) => {
              const full = c.covered === c.total;
              const pct = c.total ? (c.covered / c.total) * 100 : 100;
              return (
                <Tip key={c.need} content={c.missing.length ? `未满足：${c.missing.join("、")}` : "所有站点均满足"}>
                  <div className={cn("cursor-help rounded-lg border p-2.5", !full && "border-warning/40 bg-warning-soft/40")}>
                    <div className="flex items-center gap-2 text-xs font-medium [&_svg]:size-4">
                      <span className={full ? "text-success" : "text-warning"}>{NEED_ICON[c.need]}</span>
                      {c.label}
                      <span className="ml-auto tabular-nums">
                        {c.covered}/{c.total}
                      </span>
                    </div>
                    <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted">
                      <div className={cn("h-full rounded-full", full ? "bg-success" : "bg-warning")} style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                </Tip>
              );
            })}
          </CardContent>
        </Card>
      )}

      {/* AI 讲解 */}
      <Card className="gap-3">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <Bot className="size-4 text-primary" />
            {mode === "agent" ? `${model.short} 行程讲解` : "行程说明（模板生成）"}
          </CardTitle>
          <CardDescription>
            数字<span className="mx-1 underline decoration-success/60 decoration-dotted underline-offset-2">虚线下划</span>
            表示已在数据库中找到出处，<mark className="mx-1 rounded bg-danger-soft px-0.5 text-destructive">标红</mark>表示找不到出处
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Answer text={answer} audit={audit} />
        </CardContent>
      </Card>

      {/* 提醒 */}
      {(plan.warnings.length > 0 || plan.notes.length > 0 || plan.excluded.length > 0) && (
        <Card className="gap-2">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm">
              <TriangleAlert className="size-4 text-warning" />
              出行提醒
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-1.5 text-xs">
            {plan.warnings.map((w) => (
              <div key={w} className="flex gap-2 rounded-md bg-warning-soft/70 px-2.5 py-1.5 text-warning">
                <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
                {w}
              </div>
            ))}
            {plan.notes.map((n) => (
              <div key={n} className="flex gap-2 rounded-md bg-muted/60 px-2.5 py-1.5 text-muted-foreground">
                <Info className="mt-0.5 size-3.5 shrink-0" />
                {n}
              </div>
            ))}
            {plan.excluded.length > 0 && (
              <details className="rounded-md border px-2.5 py-1.5">
                <summary className="cursor-pointer text-muted-foreground">已排除 {plan.excluded.length} 个景点（闭馆 / 不满足需求）</summary>
                <ul className="mt-1.5 space-y-0.5 text-muted-foreground">
                  {plan.excluded.map((e) => (
                    <li key={e.id}>
                      <span className="font-medium text-foreground">{e.name}</span>：{e.reasons.join("、")}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </CardContent>
        </Card>
      )}

      {/* 行程主体 */}
      <Card className="gap-3">
        <CardHeader className="border-b pb-3">
          <CardTitle className="text-sm">行程详情</CardTitle>
          {plan.days.length > 1 && (
            <CardAction>
              <div className="flex gap-1">
                {plan.days.map((d, i) => (
                  <Button key={d.date} size="xs" variant={i === dayIdx ? "default" : "outline"} onClick={() => setDayIdx(i)}>
                    第 {d.index} 天 · {d.date.slice(5)}
                  </Button>
                ))}
              </div>
            </CardAction>
          )}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="text-xs font-medium">
              {day.date} {day.weekday}
            </span>
            <WeatherInline w={day.weather} />
          </div>
        </CardHeader>
        <CardContent>
          <Tabs defaultValue="timeline">
            <TabsList className="w-full sm:w-fit">
              <TabsTrigger value="timeline">
                <ListOrdered /> 时间线
              </TabsTrigger>
              <TabsTrigger value="map">
                <MapIcon /> 路线图
              </TabsTrigger>
              <TabsTrigger value="cost">
                <Receipt /> 费用
              </TabsTrigger>
              <TabsTrigger value="sources">
                <Database /> 数据来源
              </TabsTrigger>
            </TabsList>
            <TabsContent value="timeline" className="pt-2">
              <div className="grid gap-4 2xl:grid-cols-[1fr_340px]">
                <DayTimeline day={day} hover={hover} onHover={setHover} />
                <div className="hidden 2xl:block">
                  <div className="sticky top-4">
                    <RouteMap day={day} country={plan.city.country} hover={hover} onHover={setHover} />
                  </div>
                </div>
              </div>
            </TabsContent>
            <TabsContent value="map" className="pt-2">
              <RouteMap day={day} country={plan.city.country} hover={hover} onHover={setHover} />
            </TabsContent>
            <TabsContent value="cost" className="pt-2">
              <CostPanel plan={plan} />
            </TabsContent>
            <TabsContent value="sources" className="pt-2">
              <SourcesPanel ids={plan.sources_used} />
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>

      {plan.hotel && (
        <Card className="gap-3">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm">
              <BedDouble className="size-4 text-primary" />
              住宿推荐
              <SourceChip id={plan.hotel.source} />
            </CardTitle>
          </CardHeader>
          <CardContent className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
            <div>
              <div className="font-semibold">{plan.hotel.name}</div>
              <div className="text-xs text-muted-foreground">
                {plan.hotel.area} · {plan.hotel.tier} · 评分 {plan.hotel.rating}
              </div>
            </div>
            <div className="text-xs">
              <div className="font-medium">{money(plan.hotel.cost, plan.hotel.currency)}</div>
              <div className="text-muted-foreground">{plan.hotel.formula}</div>
            </div>
            <div className="flex flex-wrap gap-1">
              {(
                [
                  ["accessible_room", "无障碍客房"],
                  ["elevator", "电梯"],
                  ["aed", "AED"],
                  ["parking", "停车场"],
                ] as const
              ).map(([k, label]) => (
                <Badge key={k} variant={plan.hotel!.access[k] ? "success" : "secondary"} className={cn(!plan.hotel!.access[k] && "line-through opacity-60")}>
                  {label}
                </Badge>
              ))}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
