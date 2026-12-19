"use client";

import { ExternalLink, ShieldAlert, ShieldCheck } from "lucide-react";
import { Fragment, type ReactNode } from "react";

import { useMeta } from "@/components/meta-provider";
import { Badge } from "@/components/ui/badge";
import { Tip } from "@/components/ui/tooltip";
import type { Audit, Plan, Source } from "@/lib/types";
import { cn } from "@/lib/utils";
import { CURRENCY, money } from "./common";

const CAT_COLOR: Record<string, string> = {
  门票: "var(--chart-1)",
  市内交通: "var(--chart-3)",
  餐饮: "var(--chart-5)",
  住宿: "var(--chart-4)",
  城际交通: "var(--chart-2)",
};

export function CostPanel({ plan }: { plan: Plan }) {
  const currencies = Object.keys(plan.cost.totals);
  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-2">
        {currencies.map((c) => (
          <div key={c} className="rounded-xl border bg-gradient-to-br from-brand-soft/70 to-transparent p-4">
            <div className="text-xs text-muted-foreground">合计（{CURRENCY[c]?.unit ?? c}）</div>
            <div className="mt-1 text-2xl font-bold tabular-nums">{money(plan.cost.totals[c], c)}</div>
            <div className="mt-0.5 text-xs text-muted-foreground">
              人均 {money(plan.cost.per_person[c], c)} · {plan.request.group_size} 人
            </div>
          </div>
        ))}
      </div>
      {currencies.map((c) => {
        const cats = Object.entries(plan.cost.by_category).filter(([, v]) => v[c]);
        const total = plan.cost.totals[c] || 1;
        return (
          <div key={c} className="space-y-2">
            <div className="flex h-3 overflow-hidden rounded-full bg-muted">
              {cats.map(([cat, v]) => (
                <Tip key={cat} content={`${cat} ${money(v[c], c)}`}>
                  <span style={{ width: `${(v[c] / total) * 100}%`, background: CAT_COLOR[cat] }} className="h-full" />
                </Tip>
              ))}
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
              {cats.map(([cat, v]) => (
                <span key={cat} className="flex items-center gap-1.5">
                  <span className="size-2.5 rounded-sm" style={{ background: CAT_COLOR[cat] }} />
                  {cat} <span className="font-medium tabular-nums">{money(v[c], c)}</span>
                </span>
              ))}
            </div>
          </div>
        );
      })}
      <div className="overflow-hidden rounded-xl border">
        <table className="w-full text-xs">
          <thead className="bg-muted/60 text-muted-foreground">
            <tr>
              <th className="px-3 py-2 text-left font-medium">类别</th>
              <th className="px-3 py-2 text-left font-medium">项目</th>
              <th className="px-3 py-2 text-left font-medium">计算公式（数据来自数据库）</th>
              <th className="px-3 py-2 text-right font-medium">金额</th>
            </tr>
          </thead>
          <tbody>
            {plan.cost.lines.map((l, i) => (
              <tr key={i} className="border-t">
                <td className="px-3 py-2 whitespace-nowrap">
                  <span className="mr-1.5 inline-block size-2 rounded-sm" style={{ background: CAT_COLOR[l.category] }} />
                  {l.category}
                </td>
                <td className="px-3 py-2">{l.label}</td>
                <td className="px-3 py-2 text-muted-foreground">{l.formula}</td>
                <td className="px-3 py-2 text-right font-medium whitespace-nowrap tabular-nums">{money(l.amount, l.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-[11px] text-muted-foreground">
        未计入：自驾油费与停车费、地铁儿童优惠、夜间出租车加价；餐饮按样例人均估算。
      </p>
    </div>
  );
}

const KIND_LABEL: Record<Source["kind"], { label: string; variant: "success" | "warning" | "brand"; desc: string }> = {
  official: { label: "官方公开信息", variant: "success", desc: "开放时间、闭馆日、票价、运价等，依据官网/主管部门公开信息整理" },
  sample: { label: "演示样例", variant: "warning", desc: "排队、无障碍标注、天气、酒店、餐厅等，为演示整理的样例，非实时数据" },
  constant: { label: "模型常量", variant: "brand", desc: "车速、步速、绕行系数等写在 planner.py 中的常量" },
  api: { label: "实时接口", variant: "success", desc: "按需从外部接口获取并缓存的实时数据（如 Open-Meteo 天气预报），每行记录抓取时间" },
};

export function SourcesPanel({ ids }: { ids: string[] }) {
  const { sources } = useMeta();
  const list = ids.map((id) => sources[id]).filter(Boolean);
  const groups = (["official", "api", "sample", "constant"] as const).map((k) => [k, list.filter((s) => s.kind === k)] as const);
  return (
    <div className="space-y-4">
      <p className="text-xs leading-relaxed text-muted-foreground">
        本次行程引用了 {list.length} 个数据来源。所有数据都存放在 SQLite 临时数据库中，每一行都以外键关联到 sources 表，没有来源的数据无法入库。
      </p>
      {groups.map(([k, items]) =>
        items.length ? (
          <div key={k} className="space-y-2">
            <div className="flex items-center gap-2">
              <Badge variant={KIND_LABEL[k].variant}>{KIND_LABEL[k].label}</Badge>
              <span className="text-xs text-muted-foreground">{KIND_LABEL[k].desc}</span>
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              {items.map((s) => (
                <div key={s.id} className="rounded-lg border p-3 text-xs">
                  <div className="flex items-start justify-between gap-2">
                    <div className="font-medium">{s.title}</div>
                    {s.url && (
                      <a href={s.url} target="_blank" rel="noreferrer" className="shrink-0 text-primary hover:underline">
                        <ExternalLink className="size-3.5" />
                      </a>
                    )}
                  </div>
                  <div className="mt-1 text-muted-foreground">{s.covers}</div>
                  {s.note && <div className="mt-1 text-muted-foreground/80">{s.note}</div>}
                  <code className="mt-1.5 inline-block rounded bg-muted px-1 text-[10px]">{s.id}</code>
                </div>
              ))}
            </div>
          </div>
        ) : null,
      )}
    </div>
  );
}

// ---------------------------------------------------------------- AI 讲解（极简 Markdown + 数字核验高亮）

const NUM = /\d{1,2}:\d{2}|\d{4}-\d{2}-\d{2}|\d+(?:,\d{3})*(?:\.\d+)?/g;

function highlight(text: string, unverified: Set<string>): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(NUM)) {
    const tok = m[0];
    const idx = m.index ?? 0;
    out.push(text.slice(last, idx));
    const small = !tok.includes(":") && !tok.includes("-") && Number(tok.replace(/,/g, "")) <= 10;
    if (small) out.push(tok);
    else if (unverified.has(tok))
      out.push(
        <Tip key={idx} content="数据库与工具返回中找不到这个数字的出处">
          <mark className="cursor-help rounded bg-danger-soft px-0.5 text-destructive">{tok}</mark>
        </Tip>,
      );
    else
      out.push(
        <Tip key={idx} content="已核验：该数字出自本次工具返回的数据库数据">
          <span className="cursor-help underline decoration-success/60 decoration-dotted underline-offset-[3px]">{tok}</span>
        </Tip>,
      );
    last = idx + tok.length;
  }
  out.push(text.slice(last));
  return out;
}

function inline(text: string, unverified: Set<string>): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, i) =>
    part.startsWith("**") && part.endsWith("**") ? (
      <strong key={i}>{highlight(part.slice(2, -2), unverified)}</strong>
    ) : (
      <Fragment key={i}>{highlight(part, unverified)}</Fragment>
    ),
  );
}

export function Answer({ text, audit }: { text: string; audit: Audit }) {
  const unverified = new Set(audit.unverified);
  const blocks: ReactNode[] = [];
  let list: ReactNode[] = [];
  const flush = () => {
    if (list.length) blocks.push(<ul key={`u${blocks.length}`} className="my-1.5 list-disc space-y-1 pl-5">{list}</ul>);
    list = [];
  };
  text.split("\n").forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return flush();
    if (/^#{1,4}\s/.test(line)) {
      flush();
      blocks.push(
        <h4 key={i} className="mt-3 mb-1 text-[13px] font-semibold text-primary first:mt-0">
          {line.replace(/^#+\s*/, "")}
        </h4>,
      );
    } else if (/^[-*]\s|^\d+\.\s/.test(line)) {
      list.push(<li key={i}>{inline(line.replace(/^([-*]|\d+\.)\s*/, ""), unverified)}</li>);
    } else {
      flush();
      blocks.push(
        <p key={i} className="my-1.5">
          {inline(line, unverified)}
        </p>,
      );
    }
  });
  flush();
  return <div className="text-sm leading-relaxed">{blocks}</div>;
}

export function AuditBadges({ audit }: { audit: Audit }) {
  const pc = audit.plan_checks;
  return (
    <div className="flex flex-wrap gap-1.5">
      {pc && (
        <Tip
          content={
            pc.ok
              ? "逐站回查数据库：闭馆日、开放时间窗、最晚入场、门票、排队时长、来源均一致"
              : `回查不一致：${pc.failures.join("；")}`
          }
        >
          <Badge variant={pc.ok ? "success" : "danger"} className="cursor-help">
            {pc.ok ? <ShieldCheck /> : <ShieldAlert />}
            数据库回查 {pc.passed}/{pc.checks}
          </Badge>
        </Tip>
      )}
      <Tip
        content={
          audit.ok
            ? "讲解中的每个数字都能在工具返回的数据库数据中找到出处"
            : `以下数字找不到出处（已在讲解中标红）：${audit.unverified.join("、")}`
        }
      >
        <Badge variant={audit.ok ? "success" : "danger"} className={cn("cursor-help")}>
          {audit.ok ? <ShieldCheck /> : <ShieldAlert />}
          数字溯源 {audit.verified}/{audit.checked}
        </Badge>
      </Tip>
    </div>
  );
}
