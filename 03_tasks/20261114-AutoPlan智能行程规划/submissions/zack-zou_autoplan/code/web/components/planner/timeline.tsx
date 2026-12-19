"use client";

import { Fragment } from "react";
import { Armchair, CheckCircle2, Clock, Hourglass, Plane, Sparkles, Ticket, TrainFront, TriangleAlert, UtensilsCrossed, XCircle } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Tip } from "@/components/ui/tooltip";
import type { DayPlan, DepartItem, IntercityItem, MealItem, Nearby, NeedFlag, PlanItem, StopItem, TravelItem } from "@/lib/types";
import { cn } from "@/lib/utils";
import { FACILITIES, IntensityDots, MODE_META, NEED_ICON, SourceChip, money } from "./common";

const NEARBY_LABEL = { aed: "AED", accessible_toilet: "无障碍厕所" } as const;

/** OSM 周边设施：最近的 AED / 无障碍厕所及距离（社区数据，没有记录不代表没有） */
function NearbyChips({ nearby }: { nearby?: Nearby }) {
  if (!nearby) return null;
  const kinds = (["aed", "accessible_toilet"] as const).filter((k) => nearby[k]);
  return (
    <span className="flex flex-wrap items-center gap-1">
      <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
        附近 <SourceChip id="src_osm" />
      </span>
      {kinds.map((k) => {
        const f = nearby[k]!;
        return (
          <Tip key={k} content={`OpenStreetMap：约 ${f.distance_m} m 处有${NEARBY_LABEL[k]}${f.name ? `（${f.name}）` : ""}。社区数据，出行前请向场馆确认`}>
            <span className="inline-flex cursor-help items-center gap-1 rounded-md bg-sky-50 px-1.5 py-0.5 text-[11px] text-sky-700 dark:bg-sky-500/15 dark:text-sky-300 [&_svg]:size-3">
              {NEED_ICON[k]}
              {NEARBY_LABEL[k]} {f.distance_m} m
            </span>
          </Tip>
        );
      })}
    </span>
  );
}

function NeedFlags({ flags }: { flags: NeedFlag[] }) {
  if (!flags.length) return null;
  return (
    <div className="flex flex-wrap gap-1">
      {flags.map((f) => (
        <Tip key={f.need} content={f.detail ?? (f.ok ? `满足：${f.label}` : `数据库中无${f.label}记录`)}>
          <span
            className={cn(
              "inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium [&_svg]:size-3",
              f.ok ? "bg-success-soft text-success" : "bg-danger-soft text-destructive",
            )}
          >
            {NEED_ICON[f.need]}
            {f.label.replace(/（.*）/, "")}
            {f.ok ? <CheckCircle2 /> : <XCircle />}
          </span>
        </Tip>
      ))}
    </div>
  );
}

function TravelRow({ x }: { x: TravelItem }) {
  const m = MODE_META[x.mode];
  return (
    <div className="relative flex items-center gap-3 py-1.5 pl-[104px] text-xs text-muted-foreground">
      <span className="absolute left-[80px] flex size-6 -translate-x-1/2 items-center justify-center rounded-full border bg-background [&_svg]:size-3.5" style={{ color: m.color }}>
        {m.icon}
      </span>
      <span className="font-medium" style={{ color: m.color }}>
        {m.label}
      </span>
      <span>{x.minutes} 分钟</span>
      <span>{(x.distance_m / 1000).toFixed(1)} km</span>
      {x.cost > 0 && (
        <Tip content={x.formula}>
          <span className="cursor-help underline decoration-dotted underline-offset-2">{money(x.cost, x.currency)}</span>
        </Tip>
      )}
      {x.cost === 0 && x.mode !== "walk" && (
        <Tip content={x.formula}>
          <span className="cursor-help underline decoration-dotted underline-offset-2">费用说明</span>
        </Tip>
      )}
    </div>
  );
}

function IntercityRow({ x }: { x: IntercityItem }) {
  const Icon = x.mode === "飞机" ? Plane : TrainFront;
  return (
    <div className="relative flex gap-3 py-2">
      <div className="w-[52px] shrink-0 pt-2 text-right text-xs font-semibold tabular-nums">{x.depart}</div>
      <div className="relative z-10 mt-1.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-indigo-500 to-sky-500 text-white shadow-sm">
        <Icon className="size-4" />
      </div>
      <div className="min-w-0 flex-1 rounded-xl border border-dashed border-primary/40 bg-brand-soft/60 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold">
            {x.direction === "go" ? "去程" : "返程"} · {x.mode} {x.code}
          </span>
          <SourceChip id={x.source} />
        </div>
        <div className="mt-1 text-[13px]">
          {x.from} <span className="text-muted-foreground">{x.depart}</span> → {x.to}{" "}
          <span className="text-muted-foreground">{x.arrive}</span>
          <span className="ml-2 text-xs text-muted-foreground">
            约 {x.duration_min} 分钟{x.tz_shift_min ? `（时差 ${x.tz_shift_min > 0 ? "+" : ""}${x.tz_shift_min / 60} 小时，均为当地时间）` : ""}
          </span>
        </div>
        <div className="mt-1 text-xs text-muted-foreground">票价 {x.formula}</div>
      </div>
    </div>
  );
}

function StopCard({ x, index, active, onHover }: { x: StopItem; index: number; active: boolean; onHover: (id: string | null) => void }) {
  const bad = x.need_flags.some((f) => !f.ok);
  return (
    <div className="relative flex gap-3 py-2" onMouseEnter={() => onHover(x.poi_id)} onMouseLeave={() => onHover(null)}>
      <div className="w-[52px] shrink-0 pt-3 text-right tabular-nums">
        <div className="text-sm font-bold">{x.start}</div>
        <div className="text-[11px] text-muted-foreground">{x.end}</div>
      </div>
      <div
        className={cn(
          "relative z-10 mt-2.5 flex size-8 shrink-0 items-center justify-center rounded-full text-sm font-bold text-white shadow-sm ring-4 ring-background transition-transform",
          bad ? "bg-warning" : "bg-primary",
          active && "scale-110",
        )}
      >
        {index}
      </div>
      <div
        className={cn(
          "min-w-0 flex-1 rounded-xl border bg-card p-3.5 shadow-xs transition-all",
          active && "border-primary/50 shadow-md",
          bad && "border-warning/40",
        )}
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <div className="flex items-center gap-2">
              <h4 className="text-[15px] font-semibold">{x.name}</h4>
              <Badge variant={x.indoor ? "brand" : "secondary"}>{x.indoor ? "室内" : "户外"}</Badge>
            </div>
            <div className="mt-0.5 text-xs text-muted-foreground">
              {x.area} · {x.tags.join(" / ")}
            </div>
          </div>
          <NeedFlags flags={x.need_flags} />
        </div>

        <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-4">
          <div>
            <div className="mb-0.5 flex items-center gap-1 text-muted-foreground">
              <Clock className="size-3" /> 开放 <SourceChip id={x.sources.hours} />
            </div>
            <Tip content={x.hours.note}>
              <div className="cursor-help font-medium">
                {x.hours.open}–{x.hours.close}
                <span className="ml-1 font-normal text-muted-foreground">末入 {x.hours.last_entry}</span>
              </div>
            </Tip>
          </div>
          <div>
            <div className="mb-0.5 flex items-center gap-1 text-muted-foreground">
              <Hourglass className="size-3" /> 排队 <SourceChip id={x.sources.queue} />
            </div>
            <div className="font-medium">
              {x.queue_min} 分钟 <span className="font-normal text-muted-foreground">{x.queue_label}</span>
            </div>
          </div>
          <div>
            <div className="mb-0.5 flex items-center gap-1 text-muted-foreground">
              <Ticket className="size-3" /> 门票 <SourceChip id={x.sources.ticket} />
            </div>
            <Tip content={x.ticket.note}>
              <div className="cursor-help font-medium">{x.ticket.total ? money(x.ticket.total, x.ticket.currency) : "免费"}</div>
            </Tip>
            {x.ticket.total > 0 && <div className="text-[11px] text-muted-foreground">{x.ticket.formula}</div>}
          </div>
          <div>
            <div className="mb-0.5 flex items-center gap-1 text-muted-foreground">
              步行强度 <SourceChip id={x.sources.walking} />
            </div>
            <Tip content={x.walking.note}>
              <div className="cursor-help font-medium">
                <IntensityDots level={x.walking.intensity} />
              </div>
            </Tip>
            <div className="text-[11px] text-muted-foreground">
              园内约 {x.walking.walk_m} m{x.walking.stairs ? " · 有台阶" : ""}
            </div>
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t pt-2.5">
          <span className="mr-0.5 flex items-center gap-1 text-[11px] text-muted-foreground">
            设施 <SourceChip id={x.sources.access} />
          </span>
          {FACILITIES.map((f) => (
            <Tip key={f.key} content={`${f.label}：${x.access[f.key] ? "有" : "无记录"}${f.key === "wheelchair" ? `。${x.access.note}` : ""}`}>
              <span
                className={cn(
                  "inline-flex size-6 items-center justify-center rounded-md [&_svg]:size-3.5",
                  x.access[f.key] ? "bg-success-soft text-success" : "bg-muted text-muted-foreground/40 line-through",
                )}
              >
                {f.icon}
              </span>
            </Tip>
          ))}
          <NearbyChips nearby={x.nearby} />
          {x.why.length > 0 && (
            <span className="ml-auto flex flex-wrap gap-1">
              {x.why.map((w) => (
                <Badge key={w} variant="brand">
                  <Sparkles />
                  {w}
                </Badge>
              ))}
            </span>
          )}
        </div>
        {x.warnings.length > 0 && (
          <div className="mt-2 space-y-1">
            {x.warnings.map((w) => (
              <div key={w} className="flex items-start gap-1.5 rounded-md bg-warning-soft px-2 py-1 text-xs text-warning">
                <TriangleAlert className="mt-0.5 size-3 shrink-0" />
                {w.replace(/^⚠\s*/, "")}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function MealRow({ x }: { x: MealItem }) {
  return (
    <div className="relative flex gap-3 py-1.5">
      <div className="w-[52px] shrink-0 pt-2 text-right text-xs font-semibold tabular-nums">{x.start}</div>
      <div className="relative z-10 mt-1 flex size-8 shrink-0 items-center justify-center rounded-full bg-orange-100 text-orange-600 ring-4 ring-background dark:bg-orange-500/20 dark:text-orange-300">
        <UtensilsCrossed className="size-4" />
      </div>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 rounded-xl bg-muted/50 px-3 py-2">
        <span className="text-sm font-medium">
          {x.label} · {x.name}
        </span>
        {x.cuisine && <span className="text-xs text-muted-foreground">{x.cuisine}</span>}
        {x.local && <Badge variant="success">当地特色</Badge>}
        {x.cost > 0 ? (
          <Tip content={x.formula}>
            <span className="cursor-help text-xs underline decoration-dotted underline-offset-2">{money(x.cost, x.currency)}</span>
          </Tip>
        ) : (
          <span className="text-xs text-muted-foreground">{x.formula}</span>
        )}
        {x.source && <SourceChip id={x.source} />}
        <NearbyChips nearby={x.nearby} />
        <div className="ml-auto">
          <NeedFlags flags={x.need_flags} />
        </div>
      </div>
    </div>
  );
}

function DepartRow({ x }: { x: DepartItem }) {
  const Icon = x.kind === "air" ? Plane : TrainFront;
  return (
    <div className="relative flex gap-3 py-2">
      <div className="w-[52px] shrink-0 pt-2 text-right text-xs font-semibold tabular-nums">{x.time}</div>
      <div className="relative z-10 mt-1 flex size-8 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-indigo-500 to-sky-500 text-white shadow-sm">
        <Icon className="size-4" />
      </div>
      <div className="min-w-0 flex-1 rounded-xl border border-dashed border-primary/40 bg-brand-soft/60 px-3 py-2">
        <div className="text-sm font-semibold">
          从{x.hub}乘{x.kind === "air" ? "飞机" : "火车"}离开
        </div>
        <div className="text-xs text-muted-foreground">{x.note}</div>
      </div>
    </div>
  );
}

function SmallRow({ time, icon, text }: { time: string; icon: React.ReactNode; text: string }) {
  return (
    <div className="relative flex items-center gap-3 py-1 text-xs text-muted-foreground">
      <div className="w-[52px] shrink-0 text-right tabular-nums">{time}</div>
      <span className="relative z-10 flex size-8 shrink-0 items-center justify-center [&_svg]:size-3.5">
        <span className="flex size-6 items-center justify-center rounded-full border bg-background">{icon}</span>
      </span>
      <span>{text}</span>
    </div>
  );
}

export function DayTimeline({ day, hover, onHover }: { day: DayPlan; hover: string | null; onHover: (id: string | null) => void }) {
  let n = 0;
  // 城际去程排在「出发」之前、城际返程排在「抵达」之后
  const first = day.items.findIndex((x) => x.type !== "intercity" && x.type !== "depart");
  const last = day.items.findLastIndex((x) => x.type !== "intercity" && x.type !== "depart" && !("phase" in x && x.phase === "leave"));
  const startRow = <SmallRow key="start" time={day.start.time} icon={<span className="size-2 rounded-full bg-primary" />} text={`从 ${day.start.name} 出发`} />;
  const endRow = <SmallRow key="end" time={day.end.time} icon={<span className="size-2 rounded-full bg-primary" />} text={`抵达 ${day.end.name}`} />;
  return (
    <div className="relative">
      <div className="absolute top-3 bottom-3 left-[80px] w-px -translate-x-1/2 bg-gradient-to-b from-primary/40 via-border to-primary/40" />
      {day.items.map((x: PlanItem, i) => (
        <Fragment key={i}>
          {i === first && startRow}
          {renderItem(x, i)}
          {i === last && endRow}
        </Fragment>
      ))}
    </div>
  );

  function renderItem(x: PlanItem, i: number) {
        switch (x.type) {
          case "travel":
            return <TravelRow key={i} x={x} />;
          case "intercity":
            return <IntercityRow key={i} x={x} />;
          case "stop":
            n += 1;
            return <StopCard key={i} x={x} index={n} active={hover === x.poi_id} onHover={onHover} />;
          case "meal":
            return <MealRow key={i} x={x} />;
          case "rest":
            return <SmallRow key={i} time={x.start} icon={<Armchair />} text={`休息 ${x.minutes} 分钟 · ${x.reason}`} />;
          case "wait":
            return <SmallRow key={i} time={x.start} icon={<Hourglass />} text={`${x.reason}（${x.minutes} 分钟）`} />;
          case "depart":
            return <DepartRow key={i} x={x} />;
        }
  }
}
