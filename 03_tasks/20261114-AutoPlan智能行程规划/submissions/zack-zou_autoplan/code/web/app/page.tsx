"use client";

import { Accessibility, BrainCircuit, Database, ShieldCheck, Sparkles } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { useMeta, useModelNames } from "@/components/meta-provider";
import { AgentTrace, EMPTY_TRACE, type TraceState } from "@/components/planner/agent-trace";
import { EMPTY_FORM, formFromRequest, RequestForm, type FormKey, type FormState } from "@/components/planner/request-form";
import { Answer, AuditBadges } from "@/components/planner/panels";
import { ResultView } from "@/components/planner/result-view";
import { Card } from "@/components/ui/card";
import { api, streamPlan } from "@/lib/api";
import type { FinalEvent, StreamEvent, TripRequest } from "@/lib/types";

const FEATURES = [
  {
    icon: Database,
    title: "SQLite 临时数据库",
    desc: "景点、开放时间、排队、步行强度、无障碍、天气、交通、住宿共 11 张表；每行数据外键关联来源，没有出处无法入库。",
  },
  {
    icon: BrainCircuit,
    title: "大模型自主编排",
    desc: "模型在一轮对话内调用 6 个工具：理解需求 → 查天气/景点/交通/住宿 → 规划 → 讲解，可自行修正参数并重新规划。",
  },
  {
    icon: ShieldCheck,
    title: "数字零编造",
    desc: "所有时间、价格、时长由规划器基于数据库计算；讲解中的每个数字都与数据库逐一核对，找不到出处即标红。",
  },
  {
    icon: Accessibility,
    title: "特殊人群友好",
    desc: "腿脚不便、轮椅、AED、无障碍厕所、停车位逐站标注；控制步行强度并自动安排休息，支持多人与老人儿童。",
  },
];

export default function PlannerPage() {
  const { meta } = useMeta();
  const model = useModelNames();
  const [text, setText] = useState("");
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [dirty, setDirty] = useState<Set<FormKey>>(new Set());
  const [parsed, setParsed] = useState<TripRequest | null>(null);
  const [parsing, setParsing] = useState(false);
  const [offline, setOffline] = useState(true);
  const [thinking, setThinking] = useState(true);
  const [running, setRunning] = useState(false);
  const [trace, setTrace] = useState<TraceState>(EMPTY_TRACE);
  const [final, setFinal] = useState<FinalEvent | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const resultRef = useRef<HTMLDivElement>(null);
  const autoRan = useRef(false);

  useEffect(() => {
    if (meta) {
      setOffline(!meta.hasApiKey);
      setThinking(meta.thinkingDefault);
    }
  }, [meta]);

  // 输入变化 → 规则解析预填表单（只覆盖用户没手动改过的字段）
  useEffect(() => {
    const t = text.trim();
    if (!t) {
      setParsed(null);
      return;
    }
    setParsing(true);
    const timer = setTimeout(() => {
      api
        .parse(t)
        .then(({ request }) => {
          setParsed(request);
          const next = formFromRequest(request);
          setForm((prev) => {
            const merged = { ...prev };
            (Object.keys(next) as FormKey[]).forEach((k) => {
              if (!dirty.has(k)) (merged as Record<FormKey, unknown>)[k] = next[k];
            });
            return merged;
          });
        })
        .catch(() => setParsed(null))
        .finally(() => setParsing(false));
    }, 350);
    return () => clearTimeout(timer);
  }, [text, dirty]);

  const onField = useCallback(<K extends FormKey>(key: K, value: FormState[K]) => {
    setForm((f) => ({ ...f, [key]: value }));
    setDirty((d) => new Set(d).add(key));
  }, []);

  const onEvent = useCallback((e: StreamEvent) => {
    setTrace((t) => {
      switch (e.type) {
        case "round":
          return { ...t, round: e.index, draft: "" };
        case "reasoning":
          return { ...t, reasoning: t.reasoning + e.delta };
        case "content":
          return { ...t, draft: t.draft + e.delta };
        case "retry":
          return { ...t, retries: [...t.retries, e.message], draft: "" };
        case "tool_call":
          return { ...t, steps: [...t.steps, { name: e.name, args: e.arguments }] };
        case "tool_result": {
          const steps = [...t.steps];
          const idx = steps.findLastIndex((s) => s.name === e.name && !s.result);
          if (idx >= 0) steps[idx] = { ...steps[idx], result: e.result };
          return { ...t, steps };
        }
        case "final":
          return { ...t, done: true };
        case "error":
          return { ...t, error: e.message };
      }
    });
    if (e.type === "final") {
      setFinal(e);
      setTimeout(() => resultRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 120);
    }
  }, []);

  const submit = useCallback(
    async (overrideText?: string) => {
      const t = (overrideText ?? text).trim();
      if (!t || running) return;
      const overrides: Record<string, unknown> = {};
      dirty.forEach((k) => {
        const v = form[k];
        if (k === "date" && !v) return;
        overrides[k] = v;
      });
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      setRunning(true);
      setFinal(null);
      setTrace(EMPTY_TRACE);
      setStartedAt(Date.now());
      try {
        await streamPlan({ text: t, overrides, offline, thinking }, onEvent, ctrl.signal);
      } catch (err) {
        const aborted = (err as Error).name === "AbortError";
        setTrace((tr) => ({ ...tr, error: aborted ? "已停止规划" : (err as Error).message }));
      } finally {
        setRunning(false);
        setTrace((tr) => ({ ...tr, endedAt: Date.now() }));
      }
    },
    [text, running, dirty, form, offline, thinking, onEvent],
  );

  // 支持 /?q=需求 直接发起规划
  useEffect(() => {
    if (!meta || autoRan.current) return;
    const q = new URLSearchParams(window.location.search).get("q");
    if (q) {
      autoRan.current = true;
      setText(q);
      setTimeout(() => submit(q), 500);
    }
  }, [meta, submit]);

  const reset = () => {
    abortRef.current?.abort();
    setText("");
    setForm(EMPTY_FORM);
    setDirty(new Set());
    setParsed(null);
    setTrace(EMPTY_TRACE);
    setFinal(null);
  };

  const started = running || trace.steps.length > 0 || trace.error;

  return (
    <div className="mx-auto max-w-[1600px] p-4 md:p-6">
      <header className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold tracking-tight">
            行程规划
            <Sparkles className="size-5 text-primary" />
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            理解需求 → 规划多站点路线 → 结合时间窗 / 天气 / 交通 / 住宿 → 输出可追溯的清晰行程
          </p>
        </div>
      </header>

      <div className="grid items-start gap-5 lg:grid-cols-[400px_1fr]">
        <div className="lg:sticky lg:top-0 print:hidden">
          <RequestForm
            meta={meta}
            text={text}
            onText={setText}
            form={form}
            dirty={dirty}
            onField={onField}
            parsing={parsing}
            parsed={parsed}
            offline={offline}
            onOffline={setOffline}
            thinking={thinking}
            onThinking={setThinking}
            running={running}
            onSubmit={() => submit()}
            onReset={reset}
          />
        </div>

        <div className="min-w-0 space-y-4">
          {started && (
            <div className="print:hidden">
              <AgentTrace
                trace={trace}
                running={running}
                offline={offline}
                startedAt={startedAt}
                onStop={() => abortRef.current?.abort()}
              />
            </div>
          )}
          <div ref={resultRef} className="scroll-mt-4">
            {final?.plan ? (
              <ResultView plan={final.plan} answer={final.answer} audit={final.audit} mode={final.mode} planId={final.planId} />
            ) : final ? (
              <Card className="gap-3 px-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-sm font-semibold">{final.mode === "agent" ? `${model.short} 回答` : "回答（模板生成）"}</div>
                  <AuditBadges audit={final.audit} />
                </div>
                <Answer text={final.answer} audit={final.audit} />
              </Card>
            ) : null}
          </div>
          {!started && !final && (
            <div className="space-y-4">
              <div className="relative overflow-hidden rounded-2xl border bg-gradient-to-br from-sky-500/10 via-indigo-500/5 to-transparent p-6 md:p-8">
                <div className="absolute -top-16 -right-16 size-64 rounded-full bg-sky-400/10 blur-3xl" />
                <div className="relative max-w-xl">
                  <div className="mb-2 inline-flex items-center gap-1.5 rounded-full border bg-background/70 px-2.5 py-0.5 text-xs text-muted-foreground backdrop-blur">
                    <Sparkles className="size-3 text-primary" /> {model.label} · Function Calling
                  </div>
                  <h2 className="text-xl font-bold tracking-tight md:text-2xl">说一句话，得到一份每个数字都有出处的行程</h2>
                  <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                    支持短途、城际、长途与出境；个人或多人同行；为腿脚不便、轮椅、需要 AED、无障碍厕所和停车位的同行者逐站标注。
                    试试左侧的示例，或直接描述你的出行。
                  </p>
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                {FEATURES.map((f) => (
                  <Card key={f.title} className="gap-2 px-4">
                    <div className="flex items-center gap-2.5">
                      <div className="flex size-9 items-center justify-center rounded-lg bg-brand-soft text-primary">
                        <f.icon className="size-[18px]" />
                      </div>
                      <div className="font-semibold">{f.title}</div>
                    </div>
                    <p className="text-xs leading-relaxed text-muted-foreground">{f.desc}</p>
                  </Card>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
