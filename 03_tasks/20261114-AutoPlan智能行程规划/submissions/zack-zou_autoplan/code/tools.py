"""Agent 可调用的工具（全部查询 SQLite）、工具 JSON Schema、数字溯源核验。

数据安全：
- 行程里的所有数字由 planner.py 基于数据库计算，模型只能通过 plan_itinerary 的参数影响规划；
- 模型最终讲解中的数字会被 audit_numbers 与本次会话中工具返回的全部数据逐一比对，找不到出处的数字会被标出。
"""
import dataclasses
import datetime as dt
import json
import re
from dataclasses import dataclass, field

from db import Repo
from planner import build_plan
from request_parser import WEEKDAY_CN, TripRequest, apply_overrides, parse_request

_REQ_PROPS = {
    "city": {"type": "string", "description": "目的地城市：北京 / 杭州 / 东京"},
    "origin": {"type": "string", "description": "出发城市（异地出行时），如 上海；本地游传空字符串"},
    "date": {"type": "string", "description": "第一天日期 YYYY-MM-DD"},
    "days": {"type": "integer", "description": "天数 1–3"},
    "start_time": {"type": "string", "description": "每天出发时间 HH:MM"},
    "end_time": {"type": "string", "description": "每天结束时间 HH:MM"},
    "party": {"type": "object", "description": "人员构成", "properties": {
        "adults": {"type": "integer"}, "seniors": {"type": "integer"}, "children": {"type": "integer"}}},
    "needs": {"type": "object", "description": "特殊需求开关", "properties": {
        "mobility": {"type": "boolean", "description": "腿脚不便，控制步行强度"},
        "wheelchair": {"type": "boolean"}, "aed": {"type": "boolean"},
        "accessible_toilet": {"type": "boolean"}, "parking": {"type": "boolean", "description": "自驾需停车位"}}},
    "transport": {"type": "string", "enum": ["public", "taxi", "drive"]},
    "pace": {"type": "string", "enum": ["relaxed", "normal", "packed"]},
    "interests": {"type": "array", "items": {"type": "string"},
                  "description": "兴趣标签：历史/自然/博物馆/亲子/美食/观景/夜景/购物/艺术/街区"},
    "lunch_at": {"type": "string", "description": "固定午饭开始时间 HH:MM，如用户说「12–13 点吃午饭」传 12:00"},
    "local_food": {"type": "boolean", "description": "午餐想吃当地特色"},
    "infant_nap": {"type": "boolean", "description": "有婴儿需要午睡"},
    "rain_expected": {"type": "boolean", "description": "用户预计会下雨（数据库天气不变，仅优先室内）"},
    "want_hotel": {"type": "boolean", "description": "需要安排住宿"},
    "hotel_by": {"type": "string", "description": "必须在此时间前回到酒店 HH:MM"},
    "depart_at": {"type": "string", "description": "离开城市的火车/飞机出发时间 HH:MM"},
    "depart_kind": {"type": "string", "enum": ["rail", "air"]},
}

TOOL_SCHEMAS = [
    {"type": "function", "function": {
        "name": "parse_request",
        "description": "把用户原话解析为结构化需求：城市、日期（已换算 YYYY-MM-DD）、天数、人员构成、特殊需求（腿脚不便/轮椅/AED/无障碍厕所/停车）、交通方式、节奏、兴趣、指定景点。必须第一个调用。",
        "parameters": {"type": "object", "properties": {"text": {"type": "string", "description": "用户原话"}},
                       "required": ["text"]}}},
    {"type": "function", "function": {
        "name": "get_weather",
        "description": "查询数据库中某城市某天的天气样例（天气、气温、降水概率、风力）。",
        "parameters": {"type": "object", "properties": {
            "city": {"type": "string"}, "date": {"type": "string", "description": "YYYY-MM-DD"}},
            "required": ["city", "date"]}}},
    {"type": "function", "function": {
        "name": "search_pois",
        "description": "查询数据库中某城市的景点：开放时间、当天是否闭馆、门票、排队时长、步行强度、无障碍/AED/停车标注及数据来源。",
        "parameters": {"type": "object", "properties": {
            "city": {"type": "string"}, "date": {"type": "string", "description": "YYYY-MM-DD，用于判断闭馆"},
            "tag": {"type": "string", "description": "可选，按标签筛选，如 博物馆"}},
            "required": ["city", "date"]}}},
    {"type": "function", "function": {
        "name": "search_hotels",
        "description": "查询数据库中某城市的酒店样例：价格、评分、无障碍客房、停车、AED。",
        "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}}},
    {"type": "function", "function": {
        "name": "get_intercity",
        "description": "查询两城之间的城际交通样例（高铁/航班班次、时长、票价）。",
        "parameters": {"type": "object", "properties": {
            "origin": {"type": "string"}, "city": {"type": "string"}}, "required": ["origin", "city"]}}},
    {"type": "function", "function": {
        "name": "find_places",
        "description": "按设施条件在数据库中查找地点（景点、餐厅、酒店），用于「帮我找几个有 AED、无障碍厕所、能停车的地方」这类问题，"
                       "不生成行程。注意：数据库只记录场所内是否配备 AED，没有 AED 的距离数据。",
        "parameters": {"type": "object", "properties": {
            "city": {"type": "string", "description": "城市；不传则搜索全部城市"},
            "aed": {"type": "boolean"}, "accessible_toilet": {"type": "boolean"}, "parking": {"type": "boolean"},
            "wheelchair": {"type": "boolean"},
            "prefer_easy": {"type": "boolean", "description": "同行有老人或行动不便者时传 true，优先步行强度低的地方"},
            "limit": {"type": "integer", "description": "返回数量，默认 3"}}}}},
    {"type": "function", "function": {
        "name": "plan_itinerary",
        "description": "按需求生成行程（时间窗、排队、交通、天气、住宿、特殊人群约束都由规划器基于数据库计算）。"
                       "可通过 overrides 修正 parse_request 的理解偏差，通过 must_visit/avoid 指定或排除景点；可多次调用比较，最终以最后一次为准。",
        "parameters": {"type": "object", "properties": {
            "overrides": {"type": "object", "description": "需要修正的需求字段（只传要改的）", "properties": _REQ_PROPS},
            "must_visit": {"type": "array", "items": {"type": "string"}, "description": "必去景点 ID 或名称"},
            "avoid": {"type": "array", "items": {"type": "string"}, "description": "排除的景点 ID 或名称"}}}}},
]
TOOL_NAMES = {t["function"]["name"] for t in TOOL_SCHEMAS}


INTENSITY_LABEL = {1: "低", 2: "中", 3: "高"}
MAX_PLAN_CALLS = 3   # 单次会话最多规划 3 次，防止模型在冲突约束下反复重试


class ToolError(Exception):
    """工具调用失败，message 作为工具结果返回给模型，让它自行修正。"""


@dataclass
class Session:
    """一次规划会话：保存解析结果、最后一次规划，以及返回给模型的全部数据（用于数字核验）。"""
    repo: Repo
    today: dt.date
    ui_overrides: dict = field(default_factory=dict)
    request: TripRequest | None = None
    plan: dict | None = None
    searched: bool = False
    plan_calls: int = 0
    calls: list[str] = field(default_factory=list)
    evidence: list[str] = field(default_factory=list)   # 工具返回的原始 JSON 文本

    def run(self, name: str, args: dict) -> dict:
        self.calls.append(name)
        handler = getattr(self, f"_t_{name}", None) if name in TOOL_NAMES else None
        if handler is None:
            result = {"error": f"未知工具：{name}"}
        else:
            try:
                result = handler(**args)
            except ToolError as e:
                result = {"error": str(e)}
            except (TypeError, ValueError) as e:
                result = {"error": f"参数不正确：{e}"}
        self.evidence.append(json.dumps(result, ensure_ascii=False))
        return result

    def _city(self, city: str) -> dict:
        c = self.repo.city(str(city).strip())
        if not c:
            raise ToolError(f"数据库中没有城市「{city}」，可选：" + "、".join(x["name"] for x in self.repo.cities()))
        return c

    # ---------------------------------------------------------------- 工具
    def _t_parse_request(self, text: str) -> dict:
        req = parse_request(str(text), self.today, self.repo)
        errors = apply_overrides(req, self.ui_overrides, self.repo)
        self.request = req
        d = req.to_dict()
        d["today"] = f"{self.today}（周{WEEKDAY_CN[self.today.weekday()]}）"
        if self.ui_overrides:
            d["ui_confirmed_fields"] = sorted(self.ui_overrides)
        if errors:
            d["override_errors"] = errors
        return d

    def _t_get_weather(self, city: str, date: str) -> dict:
        c = self._city(city)
        w = self.repo.weather(c["id"], str(dt.date.fromisoformat(date)))
        if not w:
            lo, hi = self.repo.weather_range()
            return {"city": c["name"], "date": date, "available": False, "note": f"天气样例仅覆盖 {lo}~{hi}"}
        return {"city": c["name"], **{k: w[k] for k in ("date", "condition", "temp_min", "temp_max", "precip_prob",
                                                         "wind_level", "source")}}

    def _t_search_pois(self, city: str, date: str, tag: str | None = None) -> dict:
        c = self._city(city)
        d = dt.date.fromisoformat(date)
        day_type = "weekend" if d.weekday() >= 5 else "weekday"
        rows = []
        for p in self.repo.pois(c["id"]):
            if tag and tag not in p["tags"]:
                continue
            rows.append({
                "id": p["id"], "name": p["name"], "tags": p["tags"], "indoor": p["indoor"], "rating": p["rating"],
                "hours": f"{p['open_time']}-{p['close_time']}（最晚入场 {p['last_entry']}）",
                "closed_on_date": d.weekday() in p["closed_weekdays"],
                "ticket_adult": p["ticket_adult"], "visit_min": p["visit_min"],
                "queue_min": p["queue"].get(day_type, {}),
                "intensity": p["intensity"], "intensity_label": INTENSITY_LABEL[p["intensity"]], "walk_m": p["walk_m"],
                "wheelchair": p["wheelchair"], "accessible_toilet": p["accessible_toilet"], "aed": p["aed"],
                "parking": p["parking"],
                "sources": [p["hours_source"], p["access_source"]],
            })
        return {"city": c["name"], "date": date, "currency": c["currency"], "count": len(rows), "pois": rows}

    def _t_search_hotels(self, city: str) -> dict:
        c = self._city(city)
        return {"city": c["name"], "currency": c["currency"], "hotels": [
            {k: h[k] for k in ("id", "name", "area", "tier", "rating", "price_per_night", "accessible_room", "parking",
                               "aed", "source")} for h in self.repo.hotels(c["id"])]}

    def _t_get_intercity(self, origin: str, city: str) -> dict:
        a, b = self._city(origin), self._city(city)
        routes = self.repo.routes(a["id"], b["id"])
        return {"origin": a["name"], "city": b["name"], "routes": [
            {"mode": r["mode"], "from": r["from_hub"]["name"], "to": r["to_hub"]["name"],
             "duration_min": r["duration_min"], "price": r["price"], "currency": r["currency"],
             "go_departures": r["go_departures"], "back_departures": r["back_departures"], "source": r["source"]}
            for r in routes]}

    def _t_find_places(self, city: str | None = None, aed: bool = False, accessible_toilet: bool = False,
                       parking: bool = False, wheelchair: bool = False, limit: int = 3,
                       prefer_easy: bool = False) -> dict:
        self.searched = True
        if self.request and (self.request.needs["mobility"] or self.request.party["seniors"] > 0):
            prefer_easy = True   # 同行有老人/行动不便者：无论模型是否传参，都优先平缓的地方
        cities = [self._city(city)] if city else [c for c in self.repo.cities() if not c["origin_only"]]
        want = {"aed": aed, "accessible_toilet": accessible_toilet, "parking": parking, "wheelchair": wheelchair}
        want = {k: v for k, v in want.items() if v}
        rows = []
        for c in cities:
            for p in self.repo.pois(c["id"]):
                rows.append({"kind": "景点", "id": p["id"], "name": p["name"], "city": c["name"], "area": p["area"],
                             "rating": p["rating"], "intensity": p["intensity"],
                             "walking": f"步行强度{INTENSITY_LABEL[p['intensity']]}（{p['intensity']}/3）",
                             **{k: bool(p[k]) for k in ("aed", "accessible_toilet", "parking", "wheelchair")},
                             "source": p["access_source"], "note": p["access_note"]})
            for r in self.repo.restaurants(c["id"]):
                rows.append({"kind": "餐厅", "id": r["id"], "name": r["name"], "city": c["name"], "area": r["cuisine"],
                             "rating": 0, "intensity": 1, "walking": "餐厅（无园区步行）",
                             **{k: bool(r[k]) for k in ("aed", "accessible_toilet", "parking", "wheelchair")},
                             "source": r["source"], "note": ""})
        matched = [r for r in rows if all(r[k] for k in want)]
        matched.sort(key=lambda r: (r["kind"] != "景点", r["intensity"] if prefer_easy else 0, -r["rating"]))
        limit = max(1, min(10, int(limit or 3)))
        return {
            "criteria": list(want), "prefer_easy": prefer_easy, "searched_cities": [c["name"] for c in cities],
            "total_matched": len(matched), "places": matched[:limit],
            "enough": len(matched) >= limit,
            "data_limits": "数据库只记录场所内是否配备 AED / 无障碍厕所 / 停车场，没有 AED 与场所的距离数据，"
                           "因此「AED 在 X 米内」无法核实，只能确认场所内是否配有 AED；设施标注为样例数据，未实地核验。",
        }

    def _t_plan_itinerary(self, overrides: dict | None = None, must_visit: list | None = None,
                          avoid: list | None = None) -> dict:
        if self.request is None:
            raise ToolError("请先调用 parse_request")
        self.plan_calls += 1
        if self.plan_calls > MAX_PLAN_CALLS:
            raise ToolError(f"已规划 {MAX_PLAN_CALLS} 次，不能再调整，请基于最后一次 plan_itinerary 的结果直接回答用户；"
                            "约束互相冲突时，如实说明冲突并给出建议")
        req = dataclasses.replace(self.request, party=dict(self.request.party), needs=dict(self.request.needs),
                                  interests=list(self.request.interests), must_visit=list(self.request.must_visit),
                                  avoid=list(self.request.avoid), notes=list(self.request.notes),
                                  missing=list(self.request.missing))
        extra = dict(overrides or {})
        if must_visit is not None:
            extra["must_visit"] = list(dict.fromkeys([*req.must_visit, *must_visit]))
        if avoid is not None:
            extra["avoid"] = avoid
        if "city" in extra and extra["city"] and req.city and self.repo.city(str(extra["city"])) \
                and self.repo.city(str(extra["city"]))["id"] != req.city:
            req.must_visit, req.avoid = [], []
        errors = apply_overrides(req, extra, self.repo)
        apply_overrides(req, self.ui_overrides, self.repo)   # 用户在页面上确认的字段优先
        ignored = sorted(k for k in extra if k in self.ui_overrides)
        if req.missing or not req.city:
            raise ToolError("需求缺少：" + "、".join(req.missing or ["目的地城市"]))
        plan = build_plan(self.repo, req)
        if errors:
            plan["warnings"] = [*plan["warnings"], *errors]
        self.request, self.plan = req, plan
        result = compact_plan(plan)
        if ignored:
            # 明确告诉模型哪些修改没有生效，避免它反复用同样的参数重试
            result["ignored_overrides"] = ignored
            result["ignored_reason"] = "这些字段已由用户在页面上确认，规划器强制采用用户的值，你的修改不会生效；请勿再修改，按用户确认的值回答"
        result["plan_calls_left"] = MAX_PLAN_CALLS - self.plan_calls
        return result


def compact_plan(plan: dict) -> dict:
    """给模型看的精简版行程（完整数据由前端直接渲染）。"""
    days = []
    for d in plan["days"]:
        lines = []
        for x in d["items"]:
            if x["type"] == "stop":
                flags = "".join(("✓" if f["ok"] else "✗") + f["label"] for f in x["need_flags"])
                lines.append(f"{x['start']}-{x['end']} {x['name']}（排队{x['queue_min']}分钟，门票{x['ticket']['formula']}，"
                             f"步行强度{x['walking']['intensity']}{('，' + flags) if flags else ''}）"
                             + (f" 注意：{'；'.join(x['warnings'])}" if x["warnings"] else ""))
            elif x["type"] == "travel":
                lines.append(f"{x['depart']}-{x['arrive']} {MODE_CN[x['mode']]} {x['from']}→{x['to']} {x['minutes']}分钟")
            elif x["type"] == "meal":
                lines.append(f"{x['start']}-{x['end']} {x['label']}：{x['name']}")
            elif x["type"] in ("rest", "wait"):
                lines.append(f"{x['start']}-{x['end']} {x['reason']}")
            elif x["type"] == "intercity":
                lines.append(f"{x['depart']}-{x['arrive']} {x['mode']} {x['code']} {x['from']}→{x['to']}")
            elif x["type"] == "depart":
                lines.append(f"{x['time']} 从{x['hub']}乘{'飞机' if x['kind'] == 'air' else '火车'}离开（用户提供的时间）")
        w = d["weather"]
        days.append({"date": d["date"], "weekday": d["weekday"],
                     "weather": f"{w['condition']} {w['temp_min']}~{w['temp_max']}℃" if w else "无天气数据",
                     "timeline": lines, "walk_m": d["stats"]["walk_m"]})
    return {"title": plan["title"], "days": days,
            "hotel": plan["hotel"]["formula"] + f"（{plan['hotel']['name']}）" if plan["hotel"] else None,
            "cost_totals": plan["cost"]["totals"], "per_person": plan["cost"]["per_person"],
            "needs_coverage": [f"{c['label']} {c['covered']}/{c['total']}" + (f"，未满足：{'、'.join(c['missing'])}"
                                                                              if c["missing"] else "")
                               for c in plan["needs_coverage"]],
            "warnings": plan["warnings"], "notes": plan["notes"]}


MODE_CN = {"walk": "步行", "taxi": "打车", "metro": "地铁", "drive": "自驾"}

# ---------------------------------------------------------------- 数字核验

_NUM = re.compile(r"\d{1,2}:\d{2}|\d{4}-\d{2}-\d{2}|\d+(?:,\d{3})*(?:\.\d+)?")
# 序号、人数等小整数不做核验
SMALL_INT_WHITELIST = set(range(0, 11))


def _norm(tok: str) -> str:
    if ":" in tok or "-" in tok:
        return tok.zfill(5) if ":" in tok else tok
    v = float(tok.replace(",", ""))
    return f"{v:g}"


def number_set(texts: list[str]) -> set[str]:
    out = set()
    for t in texts:
        for tok in _NUM.findall(t):
            out.add(_norm(tok))
            if re.fullmatch(r"\d{4}-\d{2}-\d{2}", tok):   # 允许「11 月 15 日」这类中文日期写法
                _, month, day = tok.split("-")
                out.update({f"{int(month)}", f"{int(day)}"})
        # 用户原话里「12–13 点」「3 点半」等中文时刻，允许以 HH:MM 形式引用（含下午 +12 的写法）
        for m in re.finditer(r"(\d{1,2})\s*(?:[-–—~到至]\s*(\d{1,2})\s*)?[点时](半)?", t):
            minute = "30" if m[3] else "00"
            for h in filter(None, (m[1], m[2])):
                for hh in {int(h), int(h) + 12 if int(h) < 12 else int(h)}:
                    out.add(f"{hh:02d}:{minute}")
    return out


def audit_numbers(answer: str, evidence: list[str]) -> dict:
    """逐一核对讲解里的数字是否出现在工具返回的数据中。"""
    allowed = number_set(evidence)
    checked, unverified = [], []
    for tok in _NUM.findall(answer):
        n = _norm(tok)
        if ":" not in n and "-" not in n and float(n) in SMALL_INT_WHITELIST:
            continue
        checked.append(tok)
        if n not in allowed:
            unverified.append(tok)
    return {"checked": len(checked), "verified": len(checked) - len(unverified),
            "unverified": list(dict.fromkeys(unverified)), "ok": not unverified}


def tool_result_text(result: dict) -> str:
    return json.dumps(result, ensure_ascii=False, separators=(",", ":"))


# ---------------------------------------------------------------- 行程回查

def verify_plan(plan: dict, repo: Repo) -> dict:
    """把行程中的每一站重新与数据库比对：闭馆日、开放时间窗、门票、排队时长、来源是否存在。"""
    from planner import to_min   # 避免循环依赖的顶层导入
    known_sources = {s["id"] for s in repo.sources()}
    checks, failures = 0, []
    party = plan["request"]["party"]
    for day in plan["days"]:
        weekday = dt.date.fromisoformat(day["date"]).weekday()
        for x in day["items"]:
            if x["type"] != "stop":
                continue
            poi = repo.poi(x["poi_id"])
            name = x["name"]
            day_type = "weekend" if weekday >= 5 else "weekday"
            expect_ticket = (poi["ticket_adult"] * party["adults"] + poi["ticket_senior"] * party["seniors"]
                             + poi["ticket_child"] * party["children"])
            rules = [
                (weekday not in poi["closed_weekdays"], f"{name} {day['date']} 闭馆"),
                (to_min(x["queue_start"]) >= to_min(poi["open_time"]), f"{name} 开门前入场"),
                (to_min(x["queue_start"]) <= to_min(poi["last_entry"]), f"{name} 晚于最晚入场"),
                (to_min(x["end"]) <= to_min(poi["close_time"]), f"{name} 闭馆后仍在游览"),
                (abs(x["ticket"]["total"] - expect_ticket) < 0.01, f"{name} 门票与数据库不一致"),
                (x["queue_min"] in poi["queue"][day_type].values(), f"{name} 排队时长不在数据库中"),
                (all(s in known_sources for s in x["sources"].values()), f"{name} 引用了不存在的来源"),
            ]
            for ok, msg in rules:
                checks += 1
                if not ok:
                    failures.append(msg)
    for sid in plan["sources_used"]:
        checks += 1
        if sid not in known_sources:
            failures.append(f"来源 {sid} 不存在")
    return {"checks": checks, "passed": checks - len(failures), "failures": failures, "ok": not failures}
