"use client";

import { createContext, useContext, useEffect, useMemo, useState } from "react";

import { api } from "@/lib/api";
import type { Meta, Source } from "@/lib/types";

interface MetaContextValue {
  meta: Meta | null;
  sources: Record<string, Source>;
  error: string | null;
}

const MetaContext = createContext<MetaContextValue>({ meta: null, sources: {}, error: null });

/** 全局加载一次：服务端配置 + 数据来源表（用于把来源 ID 显示为标题/链接） */
export function MetaProvider({ children }: { children: React.ReactNode }) {
  const [meta, setMeta] = useState<Meta | null>(null);
  const [sources, setSources] = useState<Source[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([api.meta(), api.sources()])
      .then(([m, s]) => {
        setMeta(m);
        setSources(s);
      })
      .catch((e: Error) => setError(`无法连接后端服务：${e.message}`));
  }, []);

  const value = useMemo(
    () => ({ meta, sources: Object.fromEntries(sources.map((s) => [s.id, s])), error }),
    [meta, sources, error],
  );
  return <MetaContext.Provider value={value}>{children}</MetaContext.Provider>;
}

export const useMeta = () => useContext(MetaContext);

/** 页面上显示的模型名：以后端为准，加载完成前用中性的「大模型」，避免先闪一下错误的名字 */
export function modelNames(meta: Meta | null): { label: string; short: string } {
  if (!meta) return { label: "大模型", short: "模型" };
  const label = meta.modelLabel ?? meta.model;
  return { label, short: meta.modelShort ?? label.split("-")[0] };
}

export const useModelNames = () => modelNames(useMeta().meta);
