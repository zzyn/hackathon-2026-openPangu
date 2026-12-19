"use client";

import "leaflet/dist/leaflet.css";

import type * as Leaflet from "leaflet";
import { useEffect, useRef, useState } from "react";

import type { DayPlan, MealItem, StopItem, TravelItem } from "@/lib/types";
import { MODE_META } from "./common";

// ---------------------------------------------------------------- 底图
// 只选用无需 Key、在国内网络可访问的瓦片：国内城市用高德（GCJ-02），日本用国土地理院，其他用 Esri
interface TileProvider {
  url: string;
  attribution: string;
  subdomains?: string;
  maxZoom: number;
  gcj02: boolean;
}

const PROVIDERS: Record<string, TileProvider> = {
  中国: {
    url: "https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}",
    subdomains: "1234",
    attribution: "© 高德地图",
    maxZoom: 18,
    gcj02: true,
  },
  日本: {
    url: "https://cyberjapandata.gsi.go.jp/xyz/std/{z}/{x}/{y}.png",
    attribution: '<a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank">地理院タイル</a>',
    maxZoom: 18,
    gcj02: false,
  },
  default: {
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}",
    attribution: "Tiles © Esri",
    maxZoom: 18,
    gcj02: false,
  },
};

// WGS-84 → GCJ-02（数据库坐标为 WGS-84，高德瓦片为 GCJ-02，不转换会偏移数百米）
function wgs84ToGcj02(lat: number, lng: number): [number, number] {
  const a = 6378245.0;
  const ee = 0.00669342162296594323;
  const tLat = (x: number, y: number) =>
    -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x)) +
    ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3 +
    ((20 * Math.sin(y * Math.PI) + 40 * Math.sin((y / 3) * Math.PI)) * 2) / 3 +
    ((160 * Math.sin((y / 12) * Math.PI) + 320 * Math.sin((y * Math.PI) / 30)) * 2) / 3;
  const tLng = (x: number, y: number) =>
    300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x)) +
    ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3 +
    ((20 * Math.sin(x * Math.PI) + 40 * Math.sin((x / 3) * Math.PI)) * 2) / 3 +
    ((150 * Math.sin((x / 12) * Math.PI) + 300 * Math.sin((x / 30) * Math.PI)) * 2) / 3;
  let dLat = tLat(lng - 105, lat - 35);
  let dLng = tLng(lng - 105, lat - 35);
  const radLat = (lat / 180) * Math.PI;
  let magic = Math.sin(radLat);
  magic = 1 - ee * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180) / (((a * (1 - ee)) / (magic * sqrtMagic)) * Math.PI);
  dLng = (dLng * 180) / ((a / sqrtMagic) * Math.cos(radLat) * Math.PI);
  return [lat + dLat, lng + dLng];
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

const PIN_SVG =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/></svg>';
const HOTEL_SVG =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M2 20v-8a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v8"/><path d="M4 10V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v4"/><path d="M2 18h20"/></svg>';

export function RouteMap({
  day,
  country,
  hover,
  onHover,
  height = 440,
}: {
  day: DayPlan;
  country: string;
  hover: string | null;
  onHover: (id: string | null) => void;
  height?: number;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<Leaflet.Map | null>(null);
  const markersRef = useRef<Map<string, Leaflet.Marker>>(new Map());
  const onHoverRef = useRef(onHover);
  const [L, setL] = useState<typeof Leaflet | null>(null);
  const [tileError, setTileError] = useState(false);
  const provider = PROVIDERS[country] ?? PROVIDERS.default;

  useEffect(() => {
    onHoverRef.current = onHover;
  }, [onHover]);

  // Leaflet 依赖 window，静态导出预渲染阶段不能在模块顶层导入
  useEffect(() => {
    let alive = true;
    import("leaflet").then((mod) => alive && setL(mod.default ?? mod));
    return () => {
      alive = false;
    };
  }, []);

  // 创建地图并在容器尺寸变化时重算（标签页切换、侧栏折叠）
  useEffect(() => {
    if (!L || !boxRef.current) return;
    const map = L.map(boxRef.current, { zoomControl: true, attributionControl: true, scrollWheelZoom: false });
    mapRef.current = map;
    const ro = new ResizeObserver(() => map.invalidateSize());
    ro.observe(boxRef.current);
    return () => {
      ro.disconnect();
      map.remove();
      mapRef.current = null;
    };
  }, [L]);

  // 底图
  useEffect(() => {
    const map = mapRef.current;
    if (!L || !map) return;
    setTileError(false);
    const layer = L.tileLayer(provider.url, {
      subdomains: provider.subdomains ?? "abc",
      attribution: provider.attribution,
      maxZoom: provider.maxZoom,
      className: "ap-tiles",
    });
    let errors = 0;
    layer.on("tileerror", () => {
      errors += 1;
      if (errors >= 4) setTileError(true);
    });
    layer.addTo(map);
    return () => {
      layer.remove();
    };
  }, [L, provider]);

  // 路线、站点
  useEffect(() => {
    const map = mapRef.current;
    if (!L || !map) return;
    const pt = (lat: number, lng: number): Leaflet.LatLngTuple => (provider.gcj02 ? wgs84ToGcj02(lat, lng) : [lat, lng]);
    const group = L.featureGroup().addTo(map);
    markersRef.current.clear();

    const legs = day.items.filter((x): x is TravelItem => x.type === "travel");
    legs.forEach((l) => {
      const m = MODE_META[l.mode];
      const path = l.path.map(([a, b]) => pt(a, b));
      L.polyline(path, { color: m.color, weight: 9, opacity: 0.18 }).addTo(group);
      L.polyline(path, { color: m.color, weight: 3.5, opacity: 0.95, dashArray: m.dash ?? "10 6" })
        .bindTooltip(`${m.label} · ${l.minutes} 分钟 · ${(l.distance_m / 1000).toFixed(1)} km`, { sticky: true })
        .addTo(group);
    });

    const places = [day.start, ...(Math.abs(day.start.lat - day.end.lat) + Math.abs(day.start.lng - day.end.lng) > 1e-4 ? [day.end] : [])];
    places.forEach((p) => {
      L.marker(pt(p.lat, p.lng), {
        icon: L.divIcon({ className: "", html: `<div class="ap-place">${p.kind === "hotel" ? HOTEL_SVG : PIN_SVG}</div>`, iconSize: [26, 26], iconAnchor: [13, 13] }),
        zIndexOffset: 100,
      })
        .bindTooltip(esc(p.name), { direction: "bottom", offset: [0, 14], className: "ap-label" })
        .addTo(group);
    });

    day.items
      .filter((x): x is MealItem => x.type === "meal" && x.lat != null && x.lng != null)
      .forEach((m) => {
        L.marker(pt(m.lat!, m.lng!), {
          icon: L.divIcon({ className: "", html: '<div class="ap-meal">🍴</div>', iconSize: [20, 20], iconAnchor: [10, 10] }),
        })
          .bindTooltip(`${m.start} ${esc(m.label)} · ${esc(m.name)}`, { className: "ap-label" })
          .addTo(group);
      });

    day.items
      .filter((x): x is StopItem => x.type === "stop")
      .forEach((s, i) => {
        const bad = s.need_flags.some((f) => !f.ok);
        const marker = L.marker(pt(s.lat, s.lng), {
          icon: L.divIcon({ className: "", html: `<div class="ap-marker${bad ? " bad" : ""}">${i + 1}</div>`, iconSize: [28, 28], iconAnchor: [14, 14] }),
          zIndexOffset: 500,
        })
          .bindTooltip(`${esc(s.name)}<span style="font-weight:400;opacity:.7"> ${s.start}–${s.end}</span>`, {
            permanent: true,
            direction: "top",
            offset: [0, -16],
            className: "ap-label",
          })
          .on("mouseover", () => onHoverRef.current(s.poi_id))
          .on("mouseout", () => onHoverRef.current(null))
          .addTo(group);
        markersRef.current.set(s.poi_id, marker);
      });

    const bounds = group.getBounds();
    if (bounds.isValid()) map.fitBounds(bounds, { padding: [48, 48], maxZoom: 15 });
    return () => {
      group.remove();
    };
  }, [L, day, provider]);

  // 时间线悬停 → 高亮地图站点
  useEffect(() => {
    markersRef.current.forEach((m, id) => {
      const el = m.getElement()?.querySelector(".ap-marker");
      el?.classList.toggle("active", id === hover);
      if (id === hover) m.setZIndexOffset(1000);
      else m.setZIndexOffset(500);
    });
  }, [hover, L, day]);

  return (
    <div className="space-y-3">
      <div className="relative overflow-hidden rounded-xl border">
        <div ref={boxRef} style={{ height }} className="z-0 w-full" />
        {!L && <div className="absolute inset-0 flex items-center justify-center text-xs text-muted-foreground">地图加载中…</div>}
        {tileError && (
          <div className="absolute top-2 left-1/2 z-[500] -translate-x-1/2 rounded-md bg-warning-soft px-2 py-1 text-[11px] text-warning">
            底图加载失败（网络无法访问瓦片服务），路线与站点仍按数据库坐标绘制
          </div>
        )}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {Object.entries(MODE_META).map(([k, m]) => (
          <span key={k} className="flex items-center gap-1.5">
            <svg width="22" height="6">
              <line x1="1" y1="3" x2="21" y2="3" stroke={m.color} strokeWidth="2.5" strokeDasharray={m.dash ?? "8 4"} />
            </svg>
            {m.label}
          </span>
        ))}
        <span className="flex items-center gap-1.5">
          <span className="size-3 rounded-full bg-primary" /> 满足全部需求
        </span>
        <span className="flex items-center gap-1.5">
          <span className="size-3 rounded-full bg-warning" /> 有未满足需求
        </span>
        <span className="ml-auto">站点坐标来自数据库{provider.gcj02 ? "（已由 WGS-84 转换为 GCJ-02 以匹配高德底图）" : ""}</span>
      </div>
    </div>
  );
}
