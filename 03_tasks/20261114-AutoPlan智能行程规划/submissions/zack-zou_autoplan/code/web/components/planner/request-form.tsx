"use client";

import {
  Accessibility,
  Baby,
  Bus,
  CarFront,
  CarTaxiFront,
  Footprints,
  HeartPulse,
  Loader2,
  Minus,
  Plus,
  Sparkles,
  SquareParking,
  Toilet,
  User,
  UserRound,
  WandSparkles,
  Zap,
} from "lucide-react";
import type { ReactNode } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Textarea } from "@/components/ui/input";
import { Segmented } from "@/components/ui/segmented";
import { Switch } from "@/components/ui/switch";
import { Tip } from "@/components/ui/tooltip";
import type { Meta, NeedKey, Party, Pace, Transport, TripRequest } from "@/lib/types";
import { cn } from "@/lib/utils";
import { modelNames } from "@/components/meta-provider";

export interface FormState {
  city: string;
  origin: string;
  date: string;
  days: number;
  start_time: string;
  end_time: string;
  party: Party;
  needs: Record<NeedKey, boolean>;
  transport: Transport;
  pace: Pace;
  interests: string[];
}

export type FormKey = keyof FormState;

export const INTERESTS = ["历史", "自然", "博物馆", "亲子", "美食", "观景", "夜景", "购物", "艺术", "街区"];

export const NEED_META: { key: NeedKey; label: string; desc: string; icon: ReactNode }[] = [
  { key: "mobility", label: "腿脚不便", desc: "控制步行强度，排除高强度景点，长距离改打车并安排休息", icon: <Footprints /> },
  { key: "wheelchair", label: "轮椅", desc: "只安排可轮椅通行的景点，酒店需无障碍客房", icon: <Accessibility /> },
  { key: "aed", label: "AED", desc: "优先安排有 AED 急救设备记录的地点，并在路线中标出", icon: <HeartPulse /> },
  { key: "accessible_toilet", label: "无障碍厕所", desc: "优先安排有无障碍厕所的地点，并在路线中标出", icon: <Toilet /> },
  { key: "parking", label: "停车位", desc: "自驾出行，只安排有停车场的景点", icon: <SquareParking /> },
];

export function formFromRequest(r: TripRequest): FormState {
  return {
    city: r.city ?? "",
    origin: r.origin ?? "",
    date: r.date ?? "",
    days: r.days,
    start_time: r.start_time,
    end_time: r.end_time,
    party: { ...r.party },
    needs: { ...r.needs },
    transport: r.transport,
    pace: r.pace,
    interests: [...r.interests],
  };
}

export const EMPTY_FORM: FormState = {
  city: "",
  origin: "",
  date: "",
  days: 1,
  start_time: "09:00",
  end_time: "19:00",
  party: { adults: 1, seniors: 0, children: 0 },
  needs: { mobility: false, wheelchair: false, aed: false, accessible_toilet: false, parking: false },
  transport: "public",
  pace: "normal",
  interests: [],
};

interface Props {
  meta: Meta | null;
  text: string;
  onText: (t: string) => void;
  form: FormState;
  dirty: Set<FormKey>;
  onField: <K extends FormKey>(key: K, value: FormState[K]) => void;
  parsing: boolean;
  parsed: TripRequest | null;
  offline: boolean;
  onOffline: (v: boolean) => void;
  thinking: boolean;
  onThinking: (v: boolean) => void;
  running: boolean;
  onSubmit: () => void;
  onReset: () => void;
}

function Field({ label, dirty, children, hint }: { label: string; dirty?: boolean; children: ReactNode; hint?: string }) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        {label}
        {dirty && (
          <Tip content="已手动确认：规划时强制采用该值，模型不会改动">
            <span className="size-1.5 rounded-full bg-primary" />
          </Tip>
        )}
        {hint && <span className="ml-auto font-normal">{hint}</span>}
      </div>
      {children}
    </div>
  );
}

function Stepper({ icon, label, value, min, onChange }: { icon: ReactNode; label: string; value: number; min: number; onChange: (v: number) => void }) {
  return (
    <div className="flex flex-1 flex-col items-center gap-1 rounded-lg border bg-background px-2 py-2 dark:bg-input/20">
      <div className="flex items-center gap-1 text-xs text-muted-foreground [&_svg]:size-3.5">
        {icon}
        {label}
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          className="flex size-6 cursor-pointer items-center justify-center rounded-md border hover:bg-muted disabled:opacity-40"
          disabled={value <= min}
          onClick={() => onChange(value - 1)}
          aria-label={`减少${label}`}
        >
          <Minus className="size-3" />
        </button>
        <span className="w-5 text-center text-base font-semibold tabular-nums">{value}</span>
        <button
          type="button"
          className="flex size-6 cursor-pointer items-center justify-center rounded-md border hover:bg-muted disabled:opacity-40"
          disabled={value >= 20}
          onClick={() => onChange(value + 1)}
          aria-label={`增加${label}`}
        >
          <Plus className="size-3" />
        </button>
      </div>
    </div>
  );
}

export function RequestForm(p: Props) {
  const { meta, form, dirty } = p;
  const dest = meta?.cities.filter((c) => !c.originOnly) ?? [];
  const groupSize = form.party.adults + form.party.seniors + form.party.children;

  return (
    <Card className="gap-0 py-0">
      <CardHeader className="border-b py-4">
        <CardTitle className="flex items-center gap-2">
          <WandSparkles className="size-4 text-primary" />
          描述你的出行
        </CardTitle>
        <CardDescription>一句话即可，下方表单会实时解析；手动修改的项会以蓝点标记并强制生效</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 py-4">
        <div className="relative">
          <Textarea
            rows={3}
            value={p.text}
            maxLength={meta?.maxInputLen ?? 200}
            placeholder="例如：明天带爸妈在北京玩一天，我妈腿脚不好，需要无障碍厕所"
            onChange={(e) => p.onText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) p.onSubmit();
            }}
            className="pr-10 text-[15px]"
          />
          <div className="absolute right-2.5 bottom-2 text-[11px] text-muted-foreground tabular-nums">
            {p.parsing ? <Loader2 className="size-3.5 animate-spin" /> : `${p.text.length}/${meta?.maxInputLen ?? 200}`}
          </div>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {meta?.examples.map((ex) => (
            <Tip key={ex.text} content={ex.text}>
              <button
                type="button"
                onClick={() => p.onText(ex.text)}
                className="cursor-pointer rounded-full border border-dashed px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:border-primary hover:bg-brand-soft hover:text-primary"
              >
                {ex.label}
              </button>
            </Tip>
          ))}
        </div>

        {p.parsed && (p.parsed.missing.length > 0 || p.parsed.notes.length > 0) && (
          <div className="space-y-1 rounded-lg bg-muted/60 p-2.5 text-xs">
            {p.parsed.missing.map((m) => (
              <div key={m} className="text-destructive">缺少：{m}</div>
            ))}
            {p.parsed.notes.map((n) => (
              <div key={n} className="text-muted-foreground">· {n}</div>
            ))}
          </div>
        )}

        <div className="grid grid-cols-2 gap-3">
          <Field label="目的地" dirty={dirty.has("city")}>
            {/* 目的地会逐步增加，分段按钮放不下，改为按国家分组的下拉框 */}
            <select
              value={form.city}
              onChange={(e) => p.onField("city", e.target.value)}
              className="h-8 w-full cursor-pointer rounded-lg border border-input bg-background px-2 text-[13px] outline-none focus-visible:ring-3 focus-visible:ring-ring/30 dark:bg-input/30"
            >
              {Object.entries(
                dest.reduce<Record<string, typeof dest>>((groups, c) => {
                  (groups[c.country] ??= []).push(c);
                  return groups;
                }, {}),
              ).map(([country, list]) => (
                <optgroup key={country} label={country}>
                  {list.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </Field>
          <Field label="出发地（异地出行）" dirty={dirty.has("origin")}>
            <select
              value={form.origin}
              onChange={(e) => p.onField("origin", e.target.value)}
              className="h-8 w-full cursor-pointer rounded-lg border border-input bg-background px-2 text-[13px] outline-none focus-visible:ring-3 focus-visible:ring-ring/30 dark:bg-input/30"
            >
              <option value="">已在当地</option>
              {(() => {
                const known = meta?.cities
                  .filter((c) => c.id !== form.city)
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ));
                // 有扩充的全国城市时，给数据库已有的城市加分组标题，与估算班次的城市区分开
                return meta?.originCities?.length ? <optgroup label="已收录城际班次">{known}</optgroup> : known;
              })()}
              {/* 扩充的全国城市按省份分组；这些城市的城际交通为估算班次 */}
              {Object.entries(
                (meta?.originCities ?? []).reduce<Record<string, { id: string; name: string }[]>>((groups, c) => {
                  (groups[c.province] ??= []).push(c);
                  return groups;
                }, {}),
              ).map(([province, list]) => (
                <optgroup key={province} label={`${province}（城际为估算班次）`}>
                  {list.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </Field>
          <Field label="日期" dirty={dirty.has("date")} hint={meta ? `天气数据 ${meta.weatherRange[0].slice(5)}~${meta.weatherRange[1].slice(5)}` : undefined}>
            <Input
              type="date"
              value={form.date}
              min={meta?.today}
              onChange={(e) => p.onField("date", e.target.value)}
              className="h-8 text-[13px]"
            />
          </Field>
          <Field label="天数" dirty={dirty.has("days")}>
            <Segmented
              size="sm"
              value={form.days}
              options={[1, 2, 3].map((d) => ({ value: d, label: `${d} 天` }))}
              onChange={(v) => p.onField("days", v)}
            />
          </Field>
          <Field label="每日开始" dirty={dirty.has("start_time")}>
            <Input type="time" value={form.start_time} onChange={(e) => p.onField("start_time", e.target.value)} className="h-8 text-[13px]" />
          </Field>
          <Field label="每日结束" dirty={dirty.has("end_time")}>
            <Input type="time" value={form.end_time} onChange={(e) => p.onField("end_time", e.target.value)} className="h-8 text-[13px]" />
          </Field>
        </div>

        <Field label="同行人员" dirty={dirty.has("party")} hint={`共 ${groupSize} 人`}>
          <div className="flex gap-2">
            <Stepper icon={<User />} label="成人" value={form.party.adults} min={0} onChange={(v) => p.onField("party", { ...form.party, adults: v })} />
            <Stepper icon={<UserRound />} label="老人" value={form.party.seniors} min={0} onChange={(v) => p.onField("party", { ...form.party, seniors: v })} />
            <Stepper icon={<Baby />} label="儿童" value={form.party.children} min={0} onChange={(v) => p.onField("party", { ...form.party, children: v })} />
          </div>
        </Field>

        <Field label="特殊需求（将在路线中逐站标注）" dirty={dirty.has("needs")}>
          <div className="grid grid-cols-5 gap-1.5">
            {NEED_META.map((n) => {
              const on = form.needs[n.key];
              return (
                <Tip key={n.key} content={n.desc}>
                  <button
                    type="button"
                    aria-pressed={on}
                    onClick={() => {
                      const next = { ...form.needs, [n.key]: !on };
                      if (n.key === "wheelchair" && !on) next.mobility = true;
                      p.onField("needs", next);
                      if (n.key === "parking" && !on) p.onField("transport", "drive");
                    }}
                    className={cn(
                      "flex cursor-pointer flex-col items-center gap-1 rounded-lg border px-1 py-2 text-[11px] leading-tight transition-all [&_svg]:size-[18px]",
                      on
                        ? "border-primary bg-brand-soft font-medium text-primary shadow-xs"
                        : "text-muted-foreground hover:border-primary/40 hover:text-foreground",
                    )}
                  >
                    {n.icon}
                    {n.label}
                  </button>
                </Tip>
              );
            })}
          </div>
        </Field>

        <div className="grid grid-cols-2 gap-3">
          <Field label="市内交通" dirty={dirty.has("transport")}>
            <Segmented
              size="sm"
              value={form.transport}
              options={[
                { value: "public" as Transport, label: "公交", icon: <Bus /> },
                { value: "taxi" as Transport, label: "打车", icon: <CarTaxiFront /> },
                { value: "drive" as Transport, label: "自驾", icon: <CarFront /> },
              ]}
              onChange={(v) => p.onField("transport", v)}
            />
          </Field>
          <Field label="节奏" dirty={dirty.has("pace")}>
            <Segmented
              size="sm"
              value={form.pace}
              options={[
                { value: "relaxed" as Pace, label: "轻松" },
                { value: "normal" as Pace, label: "适中" },
                { value: "packed" as Pace, label: "紧凑" },
              ]}
              onChange={(v) => p.onField("pace", v)}
            />
          </Field>
        </div>

        <Field label="兴趣偏好" dirty={dirty.has("interests")}>
          <div className="flex flex-wrap gap-1.5">
            {INTERESTS.map((tag) => {
              const on = form.interests.includes(tag);
              return (
                <button
                  key={tag}
                  type="button"
                  aria-pressed={on}
                  onClick={() => p.onField("interests", on ? form.interests.filter((t) => t !== tag) : [...form.interests, tag])}
                  className={cn(
                    "cursor-pointer rounded-full border px-2.5 py-0.5 text-xs transition-colors",
                    on ? "border-primary bg-primary text-primary-foreground" : "text-muted-foreground hover:border-primary/50",
                  )}
                >
                  {tag}
                </button>
              );
            })}
          </div>
        </Field>

        <div className="space-y-2.5 rounded-lg border bg-muted/40 p-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm">
              <Sparkles className="size-4 text-primary" />
              <span className="font-medium">{modelNames(meta).short} 智能编排</span>
              {!meta?.hasApiKey && <Badge variant="warning">未配置 Key</Badge>}
            </div>
            <Switch checked={!p.offline} onCheckedChange={(v) => p.onOffline(!v)} disabled={!meta?.hasApiKey} />
          </div>
          <div className="flex items-center justify-between gap-2 text-sm">
            <span className={cn("text-muted-foreground", p.offline && "opacity-50")}>展示思维链（思考模式）</span>
            <Switch checked={p.thinking} onCheckedChange={p.onThinking} disabled={p.offline} />
          </div>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {p.offline
              ? "离线规则编排：不调用模型，按相同工具顺序查询数据库并规划，讲解由模板生成。"
              : "模型自主调用工具：解析需求 → 查天气/景点/交通/住宿 → 规划 → 讲解；数字全部经数据库核验。"}
          </p>
        </div>

        <div className="flex gap-2">
          <Button size="lg" className="flex-1" onClick={p.onSubmit} disabled={p.running || !p.text.trim()}>
            {p.running ? <Loader2 className="animate-spin" /> : <Zap />}
            {p.running ? "规划中…" : "生成行程"}
          </Button>
          <Button size="lg" variant="outline" onClick={p.onReset} disabled={p.running}>
            重置
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
