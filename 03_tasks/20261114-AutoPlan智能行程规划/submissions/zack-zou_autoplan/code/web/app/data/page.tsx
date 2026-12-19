"use client";

import { Database, KeyRound, Loader2, Search, Table2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { SourceChip } from "@/components/planner/common";
import { SourcesPanel } from "@/components/planner/panels";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useMeta } from "@/components/meta-provider";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";

const TABLES: { name: string; label: string; desc: string; cols?: string[] }[] = [
  { name: "pois", label: "景点", desc: "开放时间、闭馆日、门票、步行强度、无障碍/AED/停车，每组字段各自指向来源",
    cols: ["id", "name", "city_id", "open_time", "close_time", "last_entry", "closed_weekdays", "hours_source", "ticket_adult", "ticket_senior", "ticket_child", "ticket_source", "intensity", "walk_m", "walking_source", "wheelchair", "accessible_toilet", "aed", "parking", "elevator", "access_source"] },
  { name: "poi_queue", label: "排队时长", desc: "工作日/周末 × 上午/午间/下午" },
  { name: "weather", label: "天气", desc: "逐日天气：演示样例，或 Open-Meteo 实时预报（见来源与抓取时间）" },
  { name: "restaurants", label: "餐厅", desc: "虚构样例，含营业时间、人均与无障碍设施" },
  { name: "hotels", label: "酒店", desc: "虚构样例，含无障碍客房、停车、AED" },
  { name: "intercity_routes", label: "城际线路", desc: "高铁/航班线路、时长与票价" },
  { name: "intercity_departures", label: "班次", desc: "每条线路的去程/返程出发时刻" },
  { name: "cities", label: "城市", desc: "币种、出租车与地铁运价规则" },
  { name: "hubs", label: "交通枢纽", desc: "车站与机场坐标" },
  { name: "plans", label: "规划历史", desc: "运行期写入", cols: ["id", "created_at", "mode", "city", "title", "text"] },
];

function Cell({ col, value }: { col: string; value: unknown }) {
  if (value === null || value === undefined) return <span className="text-muted-foreground/50">NULL</span>;
  if (col.endsWith("source") && typeof value === "string")
    return (
      <span className="inline-flex items-center gap-1">
        <code className="text-[10px]">{value}</code>
        <SourceChip id={value} />
      </span>
    );
  if (["wheelchair", "accessible_toilet", "aed", "parking", "elevator", "rest_seats", "indoor", "stairs", "accessible_room", "origin_only"].includes(col))
    return <span className={cn("font-medium", value ? "text-success" : "text-muted-foreground/60")}>{value ? "✓" : "✗"}</span>;
  const s = String(value);
  return <span title={s}>{s.length > 40 ? s.slice(0, 40) + "…" : s}</span>;
}

function TableView({ name, cols }: { name: string; cols?: string[] }) {
  const [rows, setRows] = useState<Record<string, unknown>[] | null>(null);
  const [q, setQ] = useState("");
  useEffect(() => {
    api.table(name).then((r) => setRows(r.rows));
  }, [name]);
  const columns = useMemo(() => cols ?? (rows?.[0] ? Object.keys(rows[0]) : []), [rows, cols]);
  const filtered = useMemo(
    () => rows?.filter((r) => !q || Object.values(r).some((v) => String(v).toLowerCase().includes(q.toLowerCase()))) ?? [],
    [rows, q],
  );
  if (!rows) return <Loader2 className="mx-auto my-8 size-5 animate-spin text-muted-foreground" />;
  return (
    <div className="space-y-2">
      <div className="relative max-w-xs">
        <Search className="absolute top-2.5 left-2.5 size-4 text-muted-foreground" />
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="筛选…" className="pl-8" />
      </div>
      <div className="thin-scroll max-h-[60vh] overflow-auto rounded-lg border">
        <table className="w-full text-xs">
          <thead className="sticky top-0 bg-muted text-muted-foreground">
            <tr>
              {columns.map((c) => (
                <th key={c} className="px-2.5 py-2 text-left font-medium whitespace-nowrap">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {filtered.map((r, i) => (
              <tr key={i} className="border-t hover:bg-muted/40">
                {columns.map((c) => (
                  <td key={c} className="px-2.5 py-1.5 whitespace-nowrap">
                    <Cell col={c} value={r[c]} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="text-[11px] text-muted-foreground">
        显示 {filtered.length} / {rows.length} 行
      </div>
    </div>
  );
}

export default function DataPage() {
  const { sources } = useMeta();
  const [stats, setStats] = useState<Record<string, number> | null>(null);
  const [path, setPath] = useState("");
  useEffect(() => {
    api.dbStats().then((r) => {
      setStats(r.stats);
      setPath(r.path);
    });
  }, []);
  const ids = Object.keys(sources);

  return (
    <div className="mx-auto max-w-[1600px] p-4 md:p-6">
      <header className="mb-5">
        <h1 className="flex items-center gap-2 text-2xl font-bold tracking-tight">
          数据与来源 <Database className="size-5 text-primary" />
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          SQLite 临时数据库 <code className="rounded bg-muted px-1">{path}</code> 由 data/seed/*.json 自动构建；所有业务表以外键关联 sources，没有来源的数据无法入库
        </p>
      </header>

      <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-4 xl:grid-cols-6">
        {stats
          ? Object.entries(stats).map(([t, n]) => (
              <Card key={t} className="gap-1 px-4 py-3">
                <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  {t === "sources" ? <KeyRound className="size-3" /> : <Table2 className="size-3" />}
                  {t}
                </div>
                <div className="text-xl font-bold tabular-nums">{n}</div>
              </Card>
            ))
          : null}
      </div>

      <Tabs defaultValue="sources">
        <TabsList className="flex h-auto w-full flex-wrap justify-start sm:w-fit">
          <TabsTrigger value="sources">
            来源 <Badge variant="brand" className="px-1.5 py-0">{ids.length}</Badge>
          </TabsTrigger>
          {TABLES.map((t) => (
            <TabsTrigger key={t.name} value={t.name}>
              {t.label}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="sources">
          <Card>
            <CardHeader>
              <CardTitle>sources · 数据来源登记表</CardTitle>
              <CardDescription>官方公开信息 / 实时接口 / 演示样例 / 代码常量，前端所有数据旁的来源标签都可悬停查看</CardDescription>
            </CardHeader>
            <CardContent>
              <SourcesPanel ids={ids} />
            </CardContent>
          </Card>
        </TabsContent>
        {TABLES.map((t) => (
          <TabsContent key={t.name} value={t.name}>
            <Card>
              <CardHeader>
                <CardTitle>
                  {t.name} · {t.label}
                </CardTitle>
                <CardDescription>{t.desc}</CardDescription>
              </CardHeader>
              <CardContent>
                <TableView name={t.name} cols={t.cols} />
              </CardContent>
            </Card>
          </TabsContent>
        ))}
      </Tabs>
    </div>
  );
}
