"""确定性行程规划器：多站点 + 时间窗 + 天气 + 交通 + 住宿 + 特殊人群约束。

输出中的每个数字要么直接来自 SQLite（开放时间、票价、排队、步行距离、天气、酒店、班次），
要么由本文件顶部的模型常量按公式算出（交通耗时、车费），并在结果里附带公式与来源 ID。
模型（openPangu）只负责理解需求、调整参数和讲解，不产生任何数字。
"""
import datetime as dt
import math
from dataclasses import dataclass

from db import Repo
from request_parser import NEED_LABELS, TRANSPORT_LABELS, WEEKDAY_CN, TripRequest

# ---------------------------------------------------------------- 模型常量（来源：src_model_constants）
CONSTANTS_SOURCE = "src_model_constants"
DETOUR = 1.3                      # 直线距离 → 实际路程的绕行系数
WALK_KMH = 4.5                    # 常规步速
SLOW_WALK_KMH = 3.0               # 行动不便 / 轮椅步速
TAXI_KMH, TAXI_WAIT_MIN = 22, 6   # 市区打车平均车速、等车时间
METRO_KMH, METRO_ACCESS_MIN = 30, 12   # 地铁平均速度、进出站与候车
METRO_ACCESS_WALK_M = 400         # 每段地铁换乘/进出站的步行距离
DRIVE_KMH, PARK_MIN = 22, 10      # 自驾平均车速、找车位停车
WALK_MAX_M = {"normal": 1200, "mobility": 400, "wheelchair": 600}   # 超过则改乘交通工具
WALK_BUDGET_M = {"normal": 12000, "mobility": 4000}                 # 单日步行量提醒阈值
TAXI_SEATS = 4
REST_MIN = 15                     # 行动不便 / 老人每站后休息
MEAL_MIN = 60
NAP_MIN = 45                      # 婴儿午睡
LUGGAGE_MIN = 20                  # 回酒店取行李、退房
LUNCH_FROM, LUNCH_LATEST = "11:15", "14:00"
DINNER_FROM = "17:30"
MAX_STOPS = {"relaxed": 3, "normal": 4, "packed": 6}
PACE_FACTOR = {"relaxed": 1.15, "normal": 1.0, "packed": 0.85}
MOBILITY_FACTOR = 1.2             # 行动不便时游览时长放宽
HUB_EXIT_MIN = {"rail": 15, "air": 45}      # 到达后出站
HUB_CHECKIN_MIN = {"rail": 30, "air": 120}  # 出发前到站
DAY_TRIP_MAX_MIN = 150            # 单程不超过该时长才视为可当天往返
CURRENCY_UNIT = {"CNY": "元", "JPY": "日元"}

SOFT_NEEDS = ("aed", "accessible_toilet")   # 候选不足时可放宽，但会在路线中标红


def to_min(t: str) -> int:
    h, m = t.split(":")
    return int(h) * 60 + int(m)


def fmt(m: float) -> str:
    m = int(round(m))
    return f"{m // 60:02d}:{m % 60:02d}"


def haversine_km(a: dict, b: dict) -> float:
    lat1, lng1, lat2, lng2 = map(math.radians, (a["lat"], a["lng"], b["lat"], b["lng"]))
    h = math.sin((lat2 - lat1) / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin((lng2 - lng1) / 2) ** 2
    return 6371 * 2 * math.asin(math.sqrt(h))


def money(v: float, currency: str) -> str:
    return f"{v:g} {CURRENCY_UNIT.get(currency, currency)}"


@dataclass
class Place:
    name: str
    lat: float
    lng: float
    kind: str = "place"      # place / hub / hotel / poi / restaurant
    ref: str | None = None

    def to_dict(self) -> dict:
        return {"name": self.name, "lat": self.lat, "lng": self.lng, "kind": self.kind, "ref": self.ref}


class Planner:
    def __init__(self, repo: Repo, req: TripRequest):
        self.repo = repo
        self.req = req
        self.city = repo.city(req.city)
        self.currency = self.city["currency"]
        self.sources: set[str] = {CONSTANTS_SOURCE}
        self.warnings: list[str] = []
        self.notes: list[str] = list(req.notes)
        n = req.needs
        self.walk_profile = "wheelchair" if n["wheelchair"] else "mobility" if n["mobility"] else "normal"
        self.slow = self.walk_profile != "normal"
        self.needs_rest = self.slow or req.party["seniors"] > 0
        self.prefs: dict[str, float] = {}   # 可落实的「指定到达时间」，在 plan() 中校验后填入

    # ================================================================ 交通
    def leg(self, a: Place, b: Place, depart: float) -> dict:
        km = haversine_km(a.__dict__, b.__dict__) * DETOUR
        dist_m = round(km * 1000)
        n = self.req.group_size
        walk_kmh = SLOW_WALK_KMH if self.slow else WALK_KMH
        mode = "walk"
        if dist_m > WALK_MAX_M[self.walk_profile]:
            mode = {"drive": "drive", "taxi": "taxi"}.get(self.req.transport, "metro")
            if mode == "metro" and self.slow:
                mode = "taxi"   # 行动不便：地铁换乘步行多，改打车
        cost, formula, walk_m = 0.0, "", 0
        if mode == "walk":
            minutes = max(1, round(km / walk_kmh * 60))
            walk_m = dist_m
            formula = f"{km:.1f} km ÷ {walk_kmh:g} km/h"
        elif mode == "taxi":
            minutes = round(km / TAXI_KMH * 60 + TAXI_WAIT_MIN)
            c = self.city
            fare = c["taxi_base_fare"] + max(0.0, km - c["taxi_base_km"]) * c["taxi_per_km"]
            fare = round(fare, -1) if self.currency == "JPY" else round(fare, 1)
            cars = math.ceil(n / TAXI_SEATS)
            cost = fare * cars
            formula = (f"起步 {c['taxi_base_fare']:g}（{c['taxi_base_km']:g} km）+ {max(0.0, km - c['taxi_base_km']):.1f} km"
                       f" × {c['taxi_per_km']:g} ≈ {money(fare, self.currency)} × {cars} 辆")
            self.sources.add(c["taxi_source"])
        elif mode == "metro":
            minutes = round(km / METRO_KMH * 60 + METRO_ACCESS_MIN)
            fare = self._metro_fare(km)
            cost = fare * n
            walk_m = METRO_ACCESS_WALK_M
            formula = f"{km:.1f} km 计程票价 {money(fare, self.currency)} × {n} 人"
            self.sources.add(self.city["metro_source"])
        else:  # drive
            minutes = round(km / DRIVE_KMH * 60 + PARK_MIN)
            formula = f"{km:.1f} km ÷ {DRIVE_KMH} km/h + 停车 {PARK_MIN} 分钟；停车费以现场为准"
        return {"type": "travel", "mode": mode, "from": a.name, "to": b.name, "depart": fmt(depart),
                "arrive": fmt(depart + minutes), "minutes": minutes, "distance_m": dist_m, "walk_m": walk_m,
                "cost": cost, "currency": self.currency, "formula": formula,
                "path": [[a.lat, a.lng], [b.lat, b.lng]]}

    def _metro_fare(self, km: float) -> float:
        tiers = self.city["metro_tiers"]
        for limit, fare in tiers:
            if km <= limit:
                return fare
        extra = math.ceil((km - tiers[-1][0]) / 20) * self.city["metro_extra"]
        return tiers[-1][1] + extra

    # ================================================================ 景点筛选
    def need_flags(self, item: dict) -> list[dict]:
        """返回每个已勾选需求在该地点是否满足（用于路线标注）。"""
        flags = []
        n = self.req.needs
        if n["mobility"] and "intensity" in item:
            flags.append({"need": "mobility", "label": "步行强度", "ok": item["intensity"] <= 2,
                          "detail": f"强度 {item['intensity']}/3，园内步行约 {item['walk_m']} m"})
        for key in ("wheelchair", "aed", "accessible_toilet", "parking"):
            if n[key] and key in item:
                flags.append({"need": key, "label": NEED_LABELS[key], "ok": bool(item[key])})
        return flags

    def hard_reasons(self, poi: dict, date: dt.date, strict_soft: bool) -> list[str]:
        reasons = []
        if date.weekday() in poi["closed_weekdays"]:
            reasons.append(f"周{WEEKDAY_CN[date.weekday()]}闭馆/休市")
        n = self.req.needs
        if n["wheelchair"] and not poi["wheelchair"]:
            reasons.append("轮椅无法通行")
        elif n["mobility"] and not n["wheelchair"] and poi["intensity"] >= 3:
            reasons.append("步行强度高（台阶多或路线长），不符合平缓路线要求")
        if n["parking"] and not poi["parking"]:
            reasons.append("无停车场")
        if strict_soft:
            for key in SOFT_NEEDS:
                if n[key] and not poi[key]:
                    reasons.append(f"无{NEED_LABELS[key]}记录")
        return reasons

    def score(self, poi: dict, weather: dict | None) -> tuple[float, list[str]]:
        why = []
        s = poi["rating"] * 2.0
        tags = set(poi["tags"])
        hit = [t for t in self.req.interests if t in tags]
        if hit:
            s += 3 * len(hit)
            why.append("匹配兴趣：" + "、".join(hit))
        if poi["id"] in self.req.must_visit:
            s += 100
            why.append("用户指定")
        if weather:
            rainy = "雨" in weather["condition"]
            if rainy and not poi["indoor"]:
                s -= 4
            elif rainy and poi["indoor"]:
                s += 2
                why.append("雨天室内")
            if weather["wind_level"] >= 5 and "观景" in tags and not poi["indoor"]:
                s -= 3
        if self.needs_rest:
            s -= (poi["intensity"] - 1) * 1.5
        if self.slow:
            s -= poi["walk_m"] / 1000 * 2   # 行动不便：园内步行越长越不优先
            if poi["intensity"] == 1:
                why.append("步行强度低")
        if self.req.party["children"] and "亲子" in tags:
            s += 2
        return s, why

    def queue_minutes(self, poi: dict, date: dt.date, t: float) -> tuple[int, str]:
        day_type = "weekend" if date.weekday() >= 5 else "weekday"
        period = "morning" if t < 660 else "midday" if t < 840 else "afternoon"
        label = {"weekday": "工作日", "weekend": "周末"}[day_type] + {"morning": "上午", "midday": "午间",
                                                                     "afternoon": "下午"}[period]
        return poi["queue"].get(day_type, {}).get(period, 0), label

    # ================================================================ 单日规划
    def plan_day(self, date: dt.date, start: Place, start_t: float, end: Place, deadline: float,
                 visited: set[str], pool: list[dict], weather: dict | None) -> dict:
        items: list[dict] = []
        t, here = start_t, start
        stops = walked = 0
        lunched = start_t >= to_min(LUNCH_LATEST)
        dined = deadline < to_min("19:00")
        max_stops = MAX_STOPS[self.req.pace]
        factor = PACE_FACTOR[self.req.pace] * (MOBILITY_FACTOR if self.slow else 1)

        lunch_at = to_min(self.req.lunch_at) if self.req.lunch_at else None
        lunch_from = lunch_at - 25 if lunch_at else to_min(LUNCH_FROM)

        def eat_lunch(t, here):
            t, here = self._meal(items, "午餐", t, here, end, deadline, not_before=lunch_at)
            if self.req.infant_nap and deadline - t > NAP_MIN + 30:
                items.append({"type": "rest", "start": fmt(t), "end": fmt(t + NAP_MIN), "minutes": NAP_MIN,
                              "where": here.name, "reason": "婴儿午睡：在餐厅或就近室内安静处休息，下一站优先室内景点"})
                t += NAP_MIN
            return t, here

        while True:
            if not lunched and lunch_from <= t <= to_min(LUNCH_LATEST):
                t, here = eat_lunch(t, here)
                lunched = True
                continue
            if not dined and t >= to_min(DINNER_FROM):
                if deadline - t >= MEAL_MIN + 30:
                    t, here = self._meal(items, "晚餐", t, here, end, deadline)
                dined = True
                continue
            if stops >= max_stops:
                break
            choice = self._pick(date, t, here, end, deadline, visited, pool, weather, factor, lunched, True,
                                walked, lunch_at)
            if choice is None and not lunched and to_min("10:30") <= t <= to_min(LUNCH_LATEST):
                t, here = eat_lunch(t, here)   # 下一站放不进午餐前，先吃饭
                lunched = True
                continue
            if choice is None and not lunched:
                choice = self._pick(date, t, here, end, deadline, visited, pool, weather, factor, lunched, False,
                                    walked, lunch_at)
            if choice is None:
                break
            poi, leg, wait, queue, qlabel, s, e, why, shortened = choice
            if (not lunched and t >= to_min("10:30") and s < to_min("13:00") and e > to_min("13:45")
                    and not lunch_at and self._fits_after_lunch(poi, leg, t, factor)):
                t, here = eat_lunch(t, here)   # 长时间游览会跨过午餐：先吃饭再去
                lunched = True
                continue
            items.append(leg)
            if wait >= 5:
                items.append({"type": "wait", "start": leg["arrive"], "end": fmt(to_min(leg["arrive"]) + wait),
                              "minutes": wait, "reason": f"等待 {poi['name']} {poi['open_time']} 开门"})
            items.append(self._stop_item(poi, date, s, e, queue, qlabel, why, shortened))
            visited.add(poi["id"])
            stops += 1
            walked += poi["walk_m"] + leg["walk_m"]
            t, here = e, Place(poi["name"], poi["lat"], poi["lng"], "poi", poi["id"])
            if self.needs_rest and poi["intensity"] >= 2 and deadline - t > REST_MIN + 30:
                items.append({"type": "rest", "start": fmt(t), "end": fmt(t + REST_MIN), "minutes": REST_MIN,
                              "where": poi["name"],
                              "reason": "园内休息座椅歇脚" if poi["rest_seats"] else "就近找座位歇脚（该点无座椅记录）"})
                t += REST_MIN

        if not lunched and start_t < to_min("12:30") and t > to_min("12:30"):
            self.warnings.append(f"{date} 行程未能安排午餐时段，建议自带简餐")
        back = self.leg(here, end, t)
        items.append(back)
        if to_min(back["arrive"]) > deadline + 1:
            self.warnings.append(f"{date} 返回 {end.name} 预计 {back['arrive']}，晚于计划时间 {fmt(deadline)}")
        return {"items": items, "end_time": back["arrive"]}

    def _pick(self, date, t, here, end, deadline, visited, pool, weather, factor, lunched, protect_lunch, walked=0,
              lunch_at=None):
        best, best_val = None, -1e9
        for poi in pool:
            if poi["id"] in visited:
                continue
            leg = self.leg(here, Place(poi["name"], poi["lat"], poi["lng"]), t)
            arrive = to_min(leg["arrive"])
            if arrive > to_min(poi["last_entry"]):
                continue
            entry = max(arrive, to_min(poi["open_time"]))
            if (pref := self.prefs.get(poi["id"])) is not None:
                if arrive < pref - 20:
                    continue   # 用户指定了到达时间：先安排其他景点
                entry = max(entry, pref)
            wait = entry - arrive
            if wait > 90:
                continue
            queue, qlabel = self.queue_minutes(poi, date, entry)
            s = entry + queue
            dur = round(poi["visit_min"] * factor)
            e = s + dur
            shortened = False
            if e > to_min(poi["close_time"]):
                if to_min(poi["close_time"]) - s < dur * 0.6:
                    continue
                e, shortened = to_min(poi["close_time"]), True
            home = self.leg(Place(poi["name"], poi["lat"], poi["lng"]), end, e)
            if e + home["minutes"] > deadline:
                continue
            if protect_lunch and not lunched and poi["id"] not in self.req.must_visit and s < to_min("13:00") and e > to_min("13:45"):
                continue
            if lunch_at is not None and not lunched and s < lunch_at + MEAL_MIN and e + 15 > lunch_at:
                continue   # 固定午饭时间：不能和游览冲突
            if self.slow and walked + poi["walk_m"] > WALK_BUDGET_M["mobility"] and poi["id"] not in self.req.must_visit:
                continue   # 行动不便：累计步行超出预算的景点不再加入
            sc, why = self.score(poi, weather)
            val = sc - 0.05 * leg["minutes"] - 0.03 * wait - 0.02 * queue
            if val > best_val:
                best_val = val
                best = (poi, leg, wait, queue, qlabel, s, e, why, shortened)
        return best

    @staticmethod
    def _fits_after_lunch(poi: dict, leg: dict, t: float, factor: float) -> bool:
        """午餐后（按餐食 + 一段路程 + 15 分钟余量估算）是否仍能在最晚入场前到达，并在闭馆前完整游览。"""
        arrive = t + MEAL_MIN + leg["minutes"] + 15
        return (arrive <= to_min(poi["last_entry"])
                and arrive + poi["visit_min"] * factor <= to_min(poi["close_time"]))

    def _stop_item(self, poi, date, s, e, queue, qlabel, why, shortened) -> dict:
        p = self.req.party
        ticket = poi["ticket_adult"] * p["adults"] + poi["ticket_senior"] * p["seniors"] + poi["ticket_child"] * p["children"]
        parts = [f"{poi[f'ticket_{k}']:g}×{p[k2]}" for k, k2 in
                 (("adult", "adults"), ("senior", "seniors"), ("child", "children")) if p[k2]]
        self.sources.update({poi["hours_source"], poi["ticket_source"], poi["walking_source"], poi["access_source"],
                             poi["queue_source"]})
        warnings = []
        if poi["id"] in self.req.must_visit:
            reasons = self.hard_reasons(poi, date, strict_soft=True)
            if reasons:
                warnings.append("用户指定保留，但" + "、".join(reasons))
        flags = self.need_flags(poi)
        warnings += [f"⚠ 此站无{f['label']}记录" for f in flags if not f["ok"] and f["need"] != "mobility"]
        if any(f["need"] == "mobility" and not f["ok"] for f in flags):
            warnings.append("⚠ 步行强度高，建议借用轮椅或缩短游览")
        if shortened:
            warnings.append(f"闭馆时间 {poi['close_time']}，游览时间被压缩")
        return {
            "type": "stop", "poi_id": poi["id"], "name": poi["name"], "area": poi["area"],
            "lat": poi["lat"], "lng": poi["lng"], "tags": poi["tags"], "indoor": poi["indoor"],
            "queue_start": fmt(s - queue), "queue_min": queue, "queue_label": qlabel,
            "start": fmt(s), "end": fmt(e), "visit_min": e - s,
            "hours": {"open": poi["open_time"], "close": poi["close_time"], "last_entry": poi["last_entry"],
                      "note": poi["hours_note"]},
            "ticket": {"total": ticket, "currency": self.currency,
                       "formula": (" + ".join(parts) + f" = {money(ticket, self.currency)}") if ticket else "免费",
                       "note": poi["ticket_note"]},
            "walking": {"intensity": poi["intensity"], "walk_m": poi["walk_m"], "stairs": poi["stairs"],
                        "note": poi["walking_note"]},
            "access": {k: poi[k] for k in ("wheelchair", "accessible_toilet", "aed", "parking", "elevator", "rest_seats")}
                      | {"note": poi["access_note"]},
            "need_flags": flags, "why": why, "warnings": warnings,
            "sources": {"hours": poi["hours_source"], "ticket": poi["ticket_source"], "queue": poi["queue_source"],
                        "walking": poi["walking_source"], "access": poi["access_source"]},
        }

    def _meal(self, items, label, t, here, end, deadline, not_before=None):
        n = self.req.needs
        local = self.city.get("local_cuisines", [])
        want_local = self.req.local_food and label == "午餐"
        best, best_val = None, 1e9
        for r in self.repo.restaurants(self.city["id"]):
            km = haversine_km(here.__dict__, r)
            arrive = t + self.leg(here, Place(r["name"], r["lat"], r["lng"]), t)["minutes"]
            if not (to_min(r["open_time"]) <= arrive and arrive + MEAL_MIN <= to_min(r["close_time"])):
                continue
            penalty = sum(3 for k in ("wheelchair", "accessible_toilet", "aed", "parking") if n[k] and not r[k])
            if want_local and not any(c in r["cuisine"] for c in local):
                penalty += 4   # 想吃当地特色：非本地菜系明显降权
            val = km + penalty
            if val < best_val:
                best, best_val = r, val
        if best is None or best_val > 6:
            items.append({"type": "meal", "label": label, "start": fmt(t), "end": fmt(t + MEAL_MIN),
                          "name": "就近用餐", "restaurant_id": None, "cost": 0, "currency": self.currency,
                          "formula": "数据库中附近无合适餐厅，未计入费用", "need_flags": [], "warnings": []})
            return t + MEAL_MIN, here
        place = Place(best["name"], best["lat"], best["lng"], "restaurant", best["id"])
        leg = self.leg(here, place, t)
        if leg["minutes"] > 1:
            items.append(leg)
        s = max(to_min(leg["arrive"]), not_before or 0)
        if s > to_min(leg["arrive"]) + 4:
            items.append({"type": "wait", "start": leg["arrive"], "end": fmt(s), "minutes": s - to_min(leg["arrive"]),
                          "reason": f"按要求 {fmt(s)} 开始午餐，先在附近稍作休息"})
        g = self.req.group_size
        flags = self.need_flags(best)
        self.sources.add(best["source"])
        is_local = any(c in best["cuisine"] for c in local)
        if want_local and not is_local:
            self.warnings.append(f"附近没有数据库收录的当地特色餐厅，午餐安排在「{best['name']}」（{best['cuisine']}）")
        items.append({"type": "meal", "label": label, "start": fmt(s), "end": fmt(s + MEAL_MIN), "name": best["name"],
                      "restaurant_id": best["id"], "cuisine": best["cuisine"], "local": is_local,
                      "lat": best["lat"], "lng": best["lng"],
                      "cost": best["avg_price"] * g, "currency": self.currency,
                      "formula": f"人均 {money(best['avg_price'], self.currency)}（样例）× {g} 人",
                      "need_flags": flags,
                      "warnings": [f"⚠ 餐厅无{f['label']}记录" for f in flags if not f["ok"]],
                      "source": best["source"]})
        return s + MEAL_MIN, place

    # ================================================================ 住宿与城际
    def pick_hotel(self, pois: list[dict]) -> dict | None:
        hotels = self.repo.hotels(self.city["id"])
        n = self.req.needs
        cx = sum(p["lat"] for p in pois) / len(pois) if pois else self.city["lat"]
        cy = sum(p["lng"] for p in pois) / len(pois) if pois else self.city["lng"]
        ranked = []
        for h in hotels:
            missing = []
            if n["wheelchair"] and not h["accessible_room"]:
                missing.append("无障碍客房")
            if n["parking"] and not h["parking"]:
                missing.append("停车场")
            if n["aed"] and not h["aed"]:
                missing.append("AED")
            if n["mobility"] and not h["elevator"]:
                missing.append("电梯")
            km = haversine_km({"lat": cx, "lng": cy}, h)
            ranked.append((len(missing), -h["rating"] + km * 0.15, h, missing))
        if not ranked:
            return None
        ranked.sort(key=lambda x: (x[0], x[1]))
        _, _, h, missing = ranked[0]
        self.sources.add(h["source"])
        return h | {"missing": missing}

    def pick_route(self) -> tuple[dict | None, bool]:
        """返回 (线路, 是否可当天往返)。"""
        if not self.req.origin:
            return None, False
        routes = self.repo.routes(self.req.origin, self.city["id"])
        if not routes:
            self.warnings.append(f"数据库中没有 {self.req.origin_name}→{self.city['name']} 的城际班次，按已在当地规划")
            return None, False
        day_trip = [r for r in routes if r["duration_min"] <= DAY_TRIP_MAX_MIN and r["tz_shift_min"] == 0]
        if day_trip:
            return day_trip[0], True
        return min(routes, key=lambda r: r["duration_min"]), False

    def intercity_leg(self, route: dict, date: dt.date, depart: str, back: bool) -> dict:
        p = self.req.party
        price = route["price"]
        total = price["adult"] * p["adults"] + price["senior"] * p["seniors"] + price["child"] * p["children"]
        frm, to = (route["to_hub"], route["from_hub"]) if back else (route["from_hub"], route["to_hub"])
        shift = -route["tz_shift_min"] if back else route["tz_shift_min"]
        arrive = to_min(depart) + route["duration_min"] + shift
        self.sources.add(route["source"])
        code = f"{route['code_prefix']}-{depart.replace(':', '')}"
        parts = [f"{price[k]:g}×{p[k2]}" for k, k2 in (("adult", "adults"), ("senior", "seniors"), ("child", "children"))
                 if p[k2]]
        return {"type": "intercity", "direction": "back" if back else "go", "mode": route["mode"], "code": code,
                "date": str(date), "from": frm["name"], "to": to["name"], "depart": depart, "arrive": fmt(arrive),
                "duration_min": route["duration_min"], "tz_shift_min": shift,
                "cost": total, "currency": route["currency"],
                "formula": " + ".join(parts) + f" = {money(total, route['currency'])}",
                "source": route["source"], "path": [[frm["lat"], frm["lng"]], [to["lat"], to["lng"]]],
                "hub_kind": to["kind"]}

    # ================================================================ 总流程
    def plan(self) -> dict:
        req = self.req
        first = dt.date.fromisoformat(req.date)
        lo, hi = self.repo.weather_range()
        route, day_trip = self.pick_route()
        days = req.days
        if route and not day_trip and days == 1:
            self.notes.append(f"{req.origin_name}→{self.city['name']} 单程约 {route['duration_min']} 分钟，"
                              "不宜当天往返：已安排当天入住，返程请另选日期")

        all_pois = self.repo.pois(self.city["id"])
        pool_by_date, excluded = {}, {}
        for i in range(days):
            d = first + dt.timedelta(days=i)
            pool, relaxed = self._pool(all_pois, d)
            pool_by_date[d] = pool
            if relaxed:
                self.warnings.append(f"{d} 满足全部 AED/无障碍厕所要求的景点不足，已放宽并在路线中标出未满足的站点")
            for p in all_pois:
                if p not in pool:
                    excluded.setdefault(p["id"], {"name": p["name"],
                                                  "reasons": self.hard_reasons(p, d, strict_soft=not relaxed)})

        self._check_claims_and_prefs(first, all_pois)
        need_hotel = days > 1 or (route is not None and not day_trip) or req.want_hotel
        hotel = self.pick_hotel(pool_by_date[first]) if need_hotel else None
        if hotel and hotel["missing"]:
            self.warnings.append(f"推荐酒店缺少：{'、'.join(hotel['missing'])}（数据库内没有完全满足的酒店）")
        center = Place(f"{self.city['name']}市中心出发点", self.city["lat"], self.city["lng"], "place")
        home = Place(hotel["name"], hotel["lat"], hotel["lng"], "hotel", hotel["id"]) if hotel else center

        go = back = None
        visited: set[str] = set()
        day_plans = []
        for i in range(days):
            d = first + dt.timedelta(days=i)
            weather = self.repo.weather(self.city["id"], str(d))
            if weather:
                self.sources.add(weather["source"])
            else:
                self.warnings.append(f"{d} 不在天气样例范围（{lo}~{hi}），未考虑天气")
            plan_weather = weather
            if req.rain_expected and (weather is None or "雨" not in weather["condition"]):
                # 数据库天气保持原样，只在排序时按雨天偏好室内
                plan_weather = (weather or {"wind_level": 0}) | {"condition": "雨（用户预计）"}
                db_txt = (f"数据库样例天气为{weather['condition']}，降水概率 {weather['precip_prob']}%" if weather
                          else "数据库没有当天天气")
                self.notes.append(f"{d} {db_txt}；你提到可能下雨，已按雨天优先安排室内景点")
            start, start_t = home, to_min(req.start_time)
            end, deadline = home, to_min(req.end_time)
            pre, post = [], []
            if route and i == 0:
                dep = self._first_departure(route["go_departures"])
                go = self.intercity_leg(route, d, dep, back=False)
                pre.append(go)
                hub = route["to_hub"]
                start = Place(hub["name"], hub["lat"], hub["lng"], "hub")
                start_t = to_min(go["arrive"]) + HUB_EXIT_MIN[hub["kind"]]
            leave = i == days - 1 and req.depart_at is not None
            if leave:
                hub = self._city_hub(req.depart_kind)
                hub_place = Place(hub["name"], hub["lat"], hub["lng"], "hub")
                if req.hotel_by and hotel:
                    end, deadline = home, to_min(req.hotel_by)
                else:
                    end, deadline = hub_place, to_min(req.depart_at) - HUB_CHECKIN_MIN[hub["kind"]]
            elif route and i == days - 1 and (day_trip or days > 1):
                hub = route["to_hub"]
                latest = deadline + (90 if day_trip else 30)
                dep = self._last_departure(route["back_departures"], latest)
                if dep:
                    back = self.intercity_leg(route, d, dep, back=True)
                    end = Place(hub["name"], hub["lat"], hub["lng"], "hub")
                    deadline = to_min(dep) - HUB_CHECKIN_MIN[hub["kind"]]
                    post.append(back)
                else:
                    self.warnings.append("没有合适的返程班次，请调整结束时间")
            if route and i == 0 and not day_trip and hotel:
                end = home   # 抵达日晚上回酒店
            free = deadline - start_t
            if free < 120:
                why = f"{fmt(start_t)} 才能开始游览，{fmt(deadline)} 就要结束" if free > 0 else \
                      f"开始时间 {fmt(start_t)} 已晚于必须结束的时间 {fmt(deadline)}"
                self.warnings.insert(0, f"{d} 可游览时间严重不足：{why}（约 {max(free, 0)} 分钟）。"
                                        "请检查出发地、离开时间或天数是否互相冲突")
            day = self.plan_day(d, start, start_t, end, deadline, visited, pool_by_date[d], plan_weather)
            if leave:
                post = self._leave_items(day["end_time"], end, hub, hub_place, bool(req.hotel_by and hotel))
            items = pre + day["items"] + post
            stops = [x for x in items if x["type"] == "stop"]
            walk_m = sum(x["walking"]["walk_m"] for x in stops) + sum(x.get("walk_m", 0) for x in items
                                                                       if x["type"] == "travel")
            budget = WALK_BUDGET_M["normal" if not self.slow else "mobility"]
            if walk_m > budget:
                self.warnings.append(f"{d} 累计步行约 {walk_m} m，超过{'行动不便' if self.slow else '常规'}建议值"
                                     f" {budget} m，建议减少站点或借用轮椅")
            if weather and "雨" in weather["condition"]:
                outdoor = [x["name"] for x in stops if not x["indoor"]]
                if outdoor:
                    self.warnings.append(f"{d} {weather['condition']}：{'、'.join(outdoor)} 为户外景点，注意带伞防滑")
            if weather and weather["temp_min"] <= 2:
                self.notes.append(f"{d} 最低气温 {weather['temp_min']}℃，注意保暖")
            day_plans.append({
                "index": i + 1, "date": str(d), "weekday": "周" + WEEKDAY_CN[d.weekday()], "weather": weather,
                "start": start.to_dict() | {"time": fmt(start_t)}, "end": end.to_dict() | {"time": day["end_time"]},
                "items": items,
                "stats": {"stops": len(stops), "walk_m": walk_m,
                          "travel_min": sum(x["minutes"] for x in items if x["type"] == "travel"),
                          "queue_min": sum(x["queue_min"] for x in stops)},
            })

        for pid in req.must_visit:
            if pid not in visited:
                poi = next(p for p in all_pois if p["id"] == pid)
                reasons = excluded.get(pid, {}).get("reasons") or ["时间窗内排不下（开放时间/路程/结束时间冲突）"]
                self.warnings.append(f"指定景点「{poi['name']}」未能安排：" + "、".join(reasons))
        # 抵达日不返程、或本地一日游但需要住宿（按前一晚入住）时住 1 晚，其余情况住 天数-1 晚
        nights = 0
        if hotel:
            nights = 1 if days == 1 and ((route and not day_trip) or not route) else days - 1
            if days == 1 and not route:
                self.notes.append("住宿按前一晚入住 1 晚计算（当天退房、寄存行李）")
        rooms = math.ceil(req.group_size / 2)
        hotel_out = None
        if hotel and nights:
            total = hotel["price_per_night"] * rooms * nights
            hotel_out = {"id": hotel["id"], "name": hotel["name"], "area": hotel["area"], "tier": hotel["tier"],
                         "rating": hotel["rating"], "lat": hotel["lat"], "lng": hotel["lng"],
                         "price_per_night": hotel["price_per_night"], "rooms": rooms, "nights": nights,
                         "cost": total, "currency": self.currency,
                         "formula": f"{money(hotel['price_per_night'], self.currency)} × {rooms} 间 × {nights} 晚"
                                    f" = {money(total, self.currency)}",
                         "access": {k: bool(hotel[k]) for k in ("accessible_room", "parking", "aed", "elevator")},
                         "missing": hotel["missing"], "source": hotel["source"]}
        return {
            "city": {"id": self.city["id"], "name": self.city["name"], "country": self.city["country"],
                     "currency": self.currency, "lat": self.city["lat"], "lng": self.city["lng"]},
            "days": day_plans,
            "hotel": hotel_out,
            "intercity": {"go": go, "back": back, "day_trip": day_trip} if route else None,
            "cost": self._costs(day_plans, hotel_out),
            "needs_coverage": self._coverage(day_plans),
            "excluded": [{"id": k} | v for k, v in excluded.items() if v["reasons"]],
            "warnings": list(dict.fromkeys(self.warnings)),
            "notes": list(dict.fromkeys(self.notes)),
            "sources_used": sorted(self.sources),
        }

    def _check_claims_and_prefs(self, first: dt.date, pois: list[dict]) -> None:
        """核对用户声称的闭馆时间，校验用户指定的到达时间；以数据库为准，并明确指出差异。"""
        by_id = {p["id"]: p for p in pois}
        found: list[str] = []
        for c in self.req.claims:
            poi = by_id.get(c["poi"])
            if not poi:
                continue
            self.sources.add(poi["hours_source"])
            closed = first.weekday() in poi["closed_weekdays"]
            if closed or c["close"] != poi["close_time"]:
                actual = (f"{first} 为闭馆日" if closed else
                          f"开放 {poi['open_time']}–{poi['close_time']}、最晚入场 {poi['last_entry']}")
                found.append(f"你提到「{poi['name']} {c['close']} 才关门」，与数据库不一致：数据库记录{actual}"
                             f"（{poi['hours_note']}）。行程以数据库为准")
        factor = PACE_FACTOR[self.req.pace] * (MOBILITY_FACTOR if self.slow else 1)
        for pid, when in self.req.preferred_times.items():
            poi = by_id.get(pid)
            if not poi:
                continue
            t, dur = to_min(when), poi["visit_min"] * factor
            if t > to_min(poi["last_entry"]):
                found.append(f"无法按要求 {when} 去「{poi['name']}」：最晚入场 {poi['last_entry']}、{poi['close_time']} 闭馆，"
                             "已改为在开放时间内安排")
            elif t + dur * 0.6 > to_min(poi["close_time"]):
                found.append(f"{when} 去「{poi['name']}」只能游览到 {poi['close_time']} 闭馆，时间不足，已改为更早安排")
            else:
                self.prefs[pid] = t
        self.warnings[:0] = found

    def _city_hub(self, kind: str | None) -> dict:
        hubs = self.repo.hubs(self.city["id"])
        hub = next((h for h in hubs if h["kind"] == kind), hubs[0] if hubs else None)
        if hub is None:
            self.warnings.append(f"数据库中没有{self.city['name']}的车站/机场，按市中心估算")
            return {"name": f"{self.city['name']}市中心", "lat": self.city["lat"], "lng": self.city["lng"],
                    "kind": kind or "rail"}
        if kind and hub["kind"] != kind:
            self.warnings.append(f"数据库中没有{self.city['name']}的{'机场' if kind == 'air' else '火车站'}，已按{hub['name']}估算")
        return hub

    def _leave_items(self, end_time: str, end: Place, hub: dict, hub_place: Place, via_hotel: bool) -> list[dict]:
        """离开城市：（回酒店取行李 →）前往车站/机场 → 用户提供的车次时间。"""
        req = self.req
        items, t = [], to_min(end_time)
        if via_hotel:
            items.append({"type": "rest", "start": fmt(t), "end": fmt(t + LUGGAGE_MIN), "minutes": LUGGAGE_MIN,
                          "where": end.name, "reason": "回酒店取行李、退房"})
            t += LUGGAGE_MIN
            leg = self.leg(end, hub_place, t)
            # 时间富余时不必过早到站：在酒店休息，按「建议提前量 + 30 分钟」倒推出发
            leave_at = to_min(req.depart_at) - HUB_CHECKIN_MIN[hub["kind"]] - 30 - leg["minutes"]
            if leave_at > t + 15:
                items.append({"type": "wait", "start": fmt(t), "end": fmt(leave_at), "minutes": leave_at - t,
                              "reason": "行李已取，在酒店大堂休息或附近自由活动"})
                t = leave_at
                leg = self.leg(end, hub_place, t)
            items.append(leg)
            t = to_min(leg["arrive"])
            if to_min(end_time) > to_min(req.hotel_by) + 1:
                self.warnings.append(f"预计 {end_time} 才能回到酒店，晚于你要求的 {req.hotel_by}")
        buffer = to_min(req.depart_at) - t
        need = HUB_CHECKIN_MIN[hub["kind"]]
        if buffer < need:
            self.warnings.append(f"预计 {fmt(t)} 到达{hub['name']}，距 {req.depart_at} 发车/起飞只有 {buffer} 分钟，"
                                 f"少于建议提前量 {need} 分钟，请预留更多时间")
        else:
            self.notes.append(f"预计 {fmt(t)} 到达{hub['name']}，距 {req.depart_at} 出发还有 {buffer} 分钟")
        items.append({"type": "depart", "time": req.depart_at, "kind": hub["kind"], "hub": hub["name"],
                      "lat": hub["lat"], "lng": hub["lng"],
                      "note": "出发时间由你提供，数据库未收录具体车次/航班"})
        for x in items:
            x["phase"] = "leave"   # 前端据此把「抵达」行放在离开城市的步骤之前
        return items

    def _pool(self, pois: list[dict], d: dt.date) -> tuple[list[dict], bool]:
        def ok(p, strict):
            if p["id"] in self.req.avoid:
                return False
            reasons = self.hard_reasons(p, d, strict)
            if p["id"] in self.req.must_visit:
                # 指定景点仍受闭馆、轮椅、步行强度、停车约束（安全优先），只放宽 AED / 无障碍厕所
                return not self.hard_reasons(p, d, strict_soft=False)
            return not reasons
        strict = [p for p in pois if ok(p, True)]
        needs_soft = any(self.req.needs[k] for k in SOFT_NEEDS)
        if needs_soft and len(strict) < MAX_STOPS[self.req.pace]:
            return [p for p in pois if ok(p, False)], True
        return strict, False

    def _first_departure(self, deps: list[str]) -> str:
        earliest = {"packed": "06:30", "normal": "07:00", "relaxed": "08:00"}[self.req.pace]
        return next((d for d in deps if d >= earliest), deps[-1])

    @staticmethod
    def _last_departure(deps: list[str], latest: float) -> str | None:
        ok = [d for d in deps if to_min(d) <= latest]
        return ok[-1] if ok else None

    def _costs(self, days: list[dict], hotel: dict | None) -> dict:
        lines = []
        for day in days:
            for x in day["items"]:
                if x["type"] == "stop" and x["ticket"]["total"]:
                    lines.append({"category": "门票", "label": x["name"], "amount": x["ticket"]["total"],
                                  "currency": x["ticket"]["currency"], "formula": x["ticket"]["formula"]})
                elif x["type"] == "travel" and x["cost"]:
                    lines.append({"category": "市内交通", "label": f"{x['from']} → {x['to']}",
                                  "amount": x["cost"], "currency": x["currency"], "formula": x["formula"]})
                elif x["type"] == "meal" and x["cost"]:
                    lines.append({"category": "餐饮", "label": f"{x['label']} · {x['name']}", "amount": x["cost"],
                                  "currency": x["currency"], "formula": x["formula"]})
                elif x["type"] == "intercity":
                    lines.append({"category": "城际交通", "label": f"{x['mode']} {x['from']} → {x['to']}",
                                  "amount": x["cost"], "currency": x["currency"], "formula": x["formula"]})
        if hotel:
            lines.append({"category": "住宿", "label": hotel["name"], "amount": hotel["cost"],
                          "currency": hotel["currency"], "formula": hotel["formula"]})
        totals: dict[str, float] = {}
        by_cat: dict[str, dict[str, float]] = {}
        for ln in lines:
            ln["amount"] = round(ln["amount"], 1)
            totals[ln["currency"]] = round(totals.get(ln["currency"], 0) + ln["amount"], 1)
            cat = by_cat.setdefault(ln["category"], {})
            cat[ln["currency"]] = round(cat.get(ln["currency"], 0) + ln["amount"], 1)
        return {"lines": lines, "totals": totals, "by_category": by_cat,
                "per_person": {c: round(v / self.req.group_size, 1) for c, v in totals.items()}}

    def _coverage(self, days: list[dict]) -> list[dict]:
        out = []
        stops = [x for d in days for x in d["items"] if x["type"] in ("stop", "meal") and x.get("need_flags")]
        for key, label in NEED_LABELS.items():
            if not self.req.needs[key]:
                continue
            flags = [(s["name"], f["ok"]) for s in stops for f in s["need_flags"] if f["need"] == key]
            out.append({"need": key, "label": label, "covered": sum(1 for _, ok in flags if ok), "total": len(flags),
                        "missing": [n for n, ok in flags if not ok]})
        return out


def build_plan(repo: Repo, req: TripRequest) -> dict:
    plan = Planner(repo, req).plan()
    plan["request"] = req.to_dict()
    plan["title"] = make_title(req)
    return plan


def make_title(req: TripRequest) -> str:
    who = []
    p = req.party
    if p["adults"]:
        who.append(f"{p['adults']}成人")
    if p["seniors"]:
        who.append(f"{p['seniors']}老人")
    if p["children"]:
        who.append(f"{p['children']}儿童")
    route = f"{req.origin_name}→{req.city_name}" if req.origin_name else req.city_name
    return f"{route} · {req.date} · {req.days}天 · {'+'.join(who)}"


__all__ = ["build_plan", "Planner", "TRANSPORT_LABELS"]
