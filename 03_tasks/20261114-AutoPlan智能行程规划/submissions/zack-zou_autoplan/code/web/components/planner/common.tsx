"use client";

import {
  Accessibility,
  Armchair,
  ArrowUpDown,
  CarFront,
  CarTaxiFront,
  Cloud,
  CloudDrizzle,
  CloudRain,
  CloudSun,
  Footprints,
  HeartPulse,
  SquareParking,
  Sun,
  Toilet,
  TramFront,
} from "lucide-react";
import type { ReactNode } from "react";

import { useMeta } from "@/components/meta-provider";
import { Tip } from "@/components/ui/tooltip";
import type { NeedKey, Weather } from "@/lib/types";
import { cn } from "@/lib/utils";

export const NEED_ICON: Record<NeedKey, ReactNode> = {
  mobility: <Footprints />,
  wheelchair: <Accessibility />,
  aed: <HeartPulse />,
  accessible_toilet: <Toilet />,
  parking: <SquareParking />,
};

export const FACILITIES: { key: "wheelchair" | "accessible_toilet" | "aed" | "parking" | "elevator" | "rest_seats"; label: string; icon: ReactNode }[] = [
  { key: "wheelchair", label: "轮椅通行", icon: <Accessibility /> },
  { key: "accessible_toilet", label: "无障碍厕所", icon: <Toilet /> },
  { key: "aed", label: "AED", icon: <HeartPulse /> },
  { key: "parking", label: "停车场", icon: <SquareParking /> },
  { key: "elevator", label: "电梯", icon: <ArrowUpDown /> },
  { key: "rest_seats", label: "休息座椅", icon: <Armchair /> },
];

export const MODE_META: Record<string, { label: string; icon: ReactNode; color: string; dash?: string }> = {
  walk: { label: "步行", icon: <Footprints />, color: "var(--chart-2)", dash: "4 4" },
  metro: { label: "地铁", icon: <TramFront />, color: "var(--chart-1)" },
  taxi: { label: "打车", icon: <CarTaxiFront />, color: "var(--chart-3)" },
  drive: { label: "自驾", icon: <CarFront />, color: "var(--chart-4)" },
};

export const CURRENCY: Record<string, { symbol: string; unit: string }> = {
  CNY: { symbol: "¥", unit: "元" },
  JPY: { symbol: "JP¥", unit: "日元" },
};

export function money(v: number, currency: string) {
  const c = CURRENCY[currency] ?? { symbol: "", unit: currency };
  return `${c.symbol}${v.toLocaleString("zh-CN", { maximumFractionDigits: 1 })}`;
}

export function WeatherIcon({ condition, className }: { condition: string; className?: string }) {
  const cls = cn("size-4", className);
  if (condition.includes("中雨") || condition.includes("大雨")) return <CloudRain className={cls} />;
  if (condition.includes("雨")) return <CloudDrizzle className={cls} />;
  if (condition === "晴") return <Sun className={cn(cls, "text-amber-500")} />;
  if (condition === "多云") return <CloudSun className={cls} />;
  return <Cloud className={cls} />;
}

export function WeatherInline({ w }: { w: Weather | null }) {
  if (!w) return <span className="text-xs text-muted-foreground">无天气数据</span>;
  return (
    <span className="inline-flex items-center gap-1.5 text-xs">
      <WeatherIcon condition={w.condition} />
      <span className="font-medium">{w.condition}</span>
      <span className="text-muted-foreground">
        {w.temp_min}~{w.temp_max}℃ · 降水 {w.precip_prob}% · 风力 {w.wind_level} 级
      </span>
      <SourceChip id={w.source} />
    </span>
  );
}

const KIND_STYLE = {
  official: { label: "官方", cls: "bg-success-soft text-success" },
  sample: { label: "样例", cls: "bg-warning-soft text-warning" },
  constant: { label: "常量", cls: "bg-brand-soft text-primary" },
  api: { label: "实时", cls: "bg-success-soft text-success" },
} as const;

/** 来源标签：悬停显示来源标题、覆盖内容与说明 */
export function SourceChip({ id, label }: { id: string; label?: string }) {
  const { sources } = useMeta();
  const s = sources[id];
  const kind = KIND_STYLE[s?.kind ?? "sample"];
  return (
    <Tip
      content={
        s ? (
          <div className="space-y-0.5">
            <div className="font-semibold">{s.title}</div>
            <div className="opacity-80">覆盖：{s.covers}</div>
            {s.note && <div className="opacity-80">{s.note}</div>}
            {s.url && <div className="break-all opacity-70">{s.url}</div>}
            <div className="opacity-60">来源 ID：{id}</div>
          </div>
        ) : (
          id
        )
      }
    >
      <a
        href={s?.url || undefined}
        target="_blank"
        rel="noreferrer"
        onClick={(e) => !s?.url && e.preventDefault()}
        className={cn("inline-flex cursor-help items-center gap-0.5 rounded px-1 py-px text-[10px] leading-4 font-medium", kind.cls)}
      >
        {label ? `${label}·` : ""}
        {kind.label}
      </a>
    </Tip>
  );
}

export function IntensityDots({ level }: { level: number }) {
  const label = ["", "低", "中", "高"][level];
  return (
    <span className="inline-flex items-center gap-1">
      <span className="inline-flex gap-0.5">
        {[1, 2, 3].map((i) => (
          <span
            key={i}
            className={cn(
              "h-2.5 w-1.5 rounded-sm",
              i <= level ? (level === 3 ? "bg-destructive" : level === 2 ? "bg-warning" : "bg-success") : "bg-muted-foreground/20",
            )}
          />
        ))}
      </span>
      <span>{label}</span>
    </span>
  );
}
