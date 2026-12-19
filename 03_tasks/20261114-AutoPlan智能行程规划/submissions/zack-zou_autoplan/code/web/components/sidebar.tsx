"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { Database, History, Map, PanelLeftClose, PanelLeftOpen, Route, Sparkles } from "lucide-react";

import { cn } from "@/lib/utils";
import { useMeta } from "./meta-provider";
import { ThemeToggle } from "./theme-toggle";
import { Tip } from "./ui/tooltip";

const NAV = [
  { href: "/", label: "行程规划", icon: Route, desc: "一句话生成可追溯行程" },
  { href: "/history/", label: "规划历史", icon: History, desc: "SQLite 中保存的历次规划" },
  { href: "/data/", label: "数据与来源", icon: Database, desc: "浏览临时数据库与数据出处" },
];

export default function Sidebar() {
  const [collapsed, setCollapsed] = useState(false);
  const pathname = usePathname();
  const { meta, error } = useMeta();

  return (
    <aside
      className={cn(
        "hidden h-screen shrink-0 flex-col border-r border-sidebar-border bg-sidebar transition-all duration-300 ease-in-out md:flex",
        collapsed ? "w-16" : "w-60",
      )}
    >
      {/* Logo */}
      <div className={cn("flex h-16 items-center gap-2.5 border-b border-sidebar-border px-4", collapsed && "justify-center px-0")}>
        <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-sky-500 to-indigo-500 text-white shadow-sm">
          <Map className="size-5" />
        </div>
        {!collapsed && (
          <div className="min-w-0">
            <div className="truncate text-[15px] font-bold tracking-tight">AutoPlan</div>
            <div className="truncate text-xs text-muted-foreground">智能行程规划</div>
          </div>
        )}
      </div>

      {/* Navigation */}
      <nav className="thin-scroll flex-1 space-y-1 overflow-y-auto p-3">
        {NAV.map((item) => {
          const active = item.href === "/" ? pathname === "/" : pathname.startsWith(item.href.replace(/\/$/, ""));
          const Icon = item.icon;
          return (
            <Tip key={item.href} content={collapsed ? item.label : null} side="right">
              <Link
                href={item.href}
                className={cn(
                  "group flex items-center gap-3 rounded-lg px-2.5 py-2 text-sm transition-colors hover:bg-sidebar-accent",
                  active && "bg-sidebar-accent font-medium text-sidebar-primary",
                  collapsed && "justify-center px-0",
                )}
              >
                <Icon className="size-[18px] shrink-0" />
                {!collapsed && (
                  <div className="min-w-0">
                    <div className="truncate">{item.label}</div>
                    <div className="truncate text-[11px] font-normal text-muted-foreground">{item.desc}</div>
                  </div>
                )}
              </Link>
            </Tip>
          );
        })}
      </nav>

      {/* Model status */}
      {!collapsed && (
        <div className="mx-3 mb-3 rounded-lg border border-sidebar-border bg-background/60 p-3 text-xs">
          <div className="mb-1.5 flex items-center gap-1.5 font-medium">
            <Sparkles className="size-3.5 text-primary" />
            {meta?.modelLabel ?? meta?.model ?? "大模型"}
          </div>
          {error ? (
            <div className="text-destructive">{error}</div>
          ) : (
            <div className="flex items-center gap-1.5 text-muted-foreground">
              <span className={cn("size-1.5 rounded-full", meta?.hasApiKey ? "bg-success" : "bg-warning")} />
              {meta ? (meta.hasApiKey ? "API Key 已配置" : "未配置 Key · 仅离线模式") : "连接中…"}
            </div>
          )}
          {meta && <div className="mt-1 text-muted-foreground">基准日期 {meta.today}</div>}
        </div>
      )}

      <div className={cn("flex border-t border-sidebar-border p-3", collapsed ? "flex-col items-center gap-2" : "items-center justify-between")}>
        <ThemeToggle />
        <button
          onClick={() => setCollapsed((v) => !v)}
          className="flex size-9 cursor-pointer items-center justify-center rounded-md hover:bg-sidebar-accent"
          title={collapsed ? "展开侧边栏" : "收起侧边栏"}
        >
          {collapsed ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
        </button>
      </div>
    </aside>
  );
}

/** 小屏顶部导航 */
export function MobileNav() {
  const pathname = usePathname();
  return (
    <div className="sticky top-0 z-30 flex items-center gap-1 border-b bg-background/90 px-3 py-2 backdrop-blur md:hidden">
      <div className="mr-2 flex size-7 items-center justify-center rounded-lg bg-gradient-to-br from-sky-500 to-indigo-500 text-white">
        <Map className="size-4" />
      </div>
      {NAV.map((item) => {
        const active = item.href === "/" ? pathname === "/" : pathname.startsWith(item.href.replace(/\/$/, ""));
        return (
          <Link
            key={item.href}
            href={item.href}
            className={cn("rounded-md px-2.5 py-1 text-sm", active ? "bg-muted font-medium" : "text-muted-foreground")}
          >
            {item.label}
          </Link>
        );
      })}
      <div className="ml-auto">
        <ThemeToggle />
      </div>
    </div>
  );
}
