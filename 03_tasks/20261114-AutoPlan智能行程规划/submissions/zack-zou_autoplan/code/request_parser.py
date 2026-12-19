"""一句话出行需求 → 结构化请求（规则解析）。

日期、人数、特殊需求等由规则确定性地换算，模型只在此基础上补充或修正（通过 plan_itinerary 的 overrides），
避免大模型推算「下周三是几号」出错。
"""
import datetime as dt
import re
from dataclasses import asdict, dataclass, field

from db import Repo

WEEKDAY_CN = "一二三四五六日"
_WD = {c: i for i, c in enumerate(WEEKDAY_CN)} | {"天": 6}
_CN_NUM = {"零": 0, "一": 1, "二": 2, "两": 2, "俩": 2, "三": 3, "仨": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8,
           "九": 9, "十": 10}

NEED_LABELS = {
    "mobility": "腿脚不便（控制步行强度）",
    "wheelchair": "轮椅通行",
    "aed": "AED 急救设备",
    "accessible_toilet": "无障碍厕所",
    "parking": "停车位",
}
PACE_LABELS = {"relaxed": "轻松", "normal": "适中", "packed": "紧凑"}
TRANSPORT_LABELS = {"public": "公共交通", "taxi": "打车", "drive": "自驾"}

# 兴趣关键词 → 景点标签
INTEREST_KEYWORDS = {
    "历史": ["历史", "古迹", "古建", "文化", "皇家", "人文", "寺"],
    "自然": ["自然", "风景", "山水", "湖", "公园", "园林", "植物", "湿地", "散步"],
    "博物馆": ["博物馆", "展览", "展馆", "文物"],
    "亲子": ["亲子", "孩子", "小孩", "儿童", "宝宝", "娃"],
    "美食": ["美食", "小吃", "吃", "餐"],
    "观景": ["观景", "俯瞰", "高处", "登高", "看城市"],
    "夜景": ["夜景", "晚上"],
    "购物": ["购物", "逛街", "买"],
    "艺术": ["艺术", "画廊", "设计", "当代"],
    "街区": ["街区", "胡同", "老街", "街巷"],
}

_MOBILITY = re.compile(r"腿脚不好|腿脚不便|腿不好|膝盖|行动不便|走不了远|走不动|不能多走|少走路|体力差|拄拐|年纪大|走得慢|走不快|平缓")
_WHEELCHAIR = re.compile(r"轮椅")
_AED = re.compile(r"AED|aed|心脏|心脑血管|除颤|急救|心梗|冠心病")
_TOILET = re.compile(r"无障碍(厕所|卫生间|洗手间)|无障碍如厕|厕所.{0,4}无障碍")
_DRIVE = re.compile(r"自驾|开车|驾车|停车")
_TAXI = re.compile(r"打车|出租车|网约车")
_PUBLIC = re.compile(r"地铁|公交|公共交通")
_LOCAL_FOOD = re.compile(r"当地特色|本地特色|特色菜|地道|本地菜|当地美食|当地菜")
_NAP = re.compile(r"午睡|午休|睡午觉")
_RAIN = re.compile(r"(?<!不)(可能|会|要|有)?下雨|有雨|雨天")
_HOTEL = re.compile(r"住宿|酒店|住哪|入住")
_SEARCH = re.compile(r"帮我找|找\s*\d+\s*个|找几个|有哪些地方|哪些地方|列出")
_CLOCK = r"(凌晨|早上|上午|中午|下午|傍晚|晚上)?\s*(\d{1,2})\s*(?:[点:：时]\s*(\d{1,2}|半)?)"
_RELAXED = re.compile(r"轻松|悠闲|慢慢|不赶|不用太赶|别太赶|不要太赶|休闲|佛系")
_PACKED = re.compile(r"紧凑|特种兵|多去几个|尽量多|赶场")


@dataclass
class TripRequest:
    text: str
    today: str
    city: str | None = None            # 城市 id
    city_name: str | None = None
    origin: str | None = None          # 出发城市 id（异地出行）
    origin_name: str | None = None
    date: str | None = None
    days: int = 1
    start_time: str = "09:00"
    end_time: str = "19:00"
    party: dict = field(default_factory=lambda: {"adults": 1, "seniors": 0, "children": 0})
    needs: dict = field(default_factory=lambda: {k: False for k in NEED_LABELS})
    transport: str = "public"
    pace: str = "normal"
    interests: list[str] = field(default_factory=list)
    must_visit: list[str] = field(default_factory=list)   # poi id
    avoid: list[str] = field(default_factory=list)        # poi id
    notes: list[str] = field(default_factory=list)
    missing: list[str] = field(default_factory=list)
    # 细粒度约束（来自用户原话，规划器逐项落实）
    intent: str = "plan"                 # plan：排行程 / search：按条件找地点
    also_search: bool = False            # 排行程的同时也要求找地点
    lunch_at: str | None = None          # 固定午饭时间，如 12:00
    local_food: bool = False             # 午餐想吃当地特色
    infant_nap: bool = False             # 婴儿午睡
    rain_expected: bool = False          # 用户预计会下雨
    want_hotel: bool = False             # 需要安排住宿
    hotel_by: str | None = None          # 必须在此时间前回酒店
    depart_at: str | None = None         # 离开城市的火车/飞机出发时间
    depart_kind: str | None = None       # rail / air
    preferred_times: dict = field(default_factory=dict)   # poi id → 用户希望的到达时间
    claims: list[dict] = field(default_factory=list)      # 用户声称的闭馆时间 [{poi, close}]
    search_limit: int = 3

    @property
    def group_size(self) -> int:
        return sum(self.party.values())

    def to_dict(self) -> dict:
        d = asdict(self)
        d["group_size"] = self.group_size
        if self.date:
            d["weekday"] = "周" + WEEKDAY_CN[dt.date.fromisoformat(self.date).weekday()]
        d["needs_active"] = [NEED_LABELS[k] for k, v in self.needs.items() if v]
        d["pace_label"] = PACE_LABELS[self.pace]
        d["transport_label"] = TRANSPORT_LABELS[self.transport]
        return d


def _num(s: str) -> int | None:
    if s.isdigit():
        return int(s)
    if s in _CN_NUM:
        return _CN_NUM[s]
    if len(s) == 2 and s[0] == "十":
        return 10 + _CN_NUM.get(s[1], 0)
    return None


_N = r"(\d+|[一二两俩三仨四五六七八九十])"


def clock(prefix: str | None, hour: str, minute: str | None, assume_pm: bool = False) -> str:
    """「下午 3 点半」→ 15:30；assume_pm 时，没有前缀的 1–7 点按下午处理（如「赶 6 点的火车」）。"""
    h = int(hour)
    m = 30 if minute == "半" else int(minute or 0)
    if (prefix in ("下午", "傍晚", "晚上") or (assume_pm and not prefix and 1 <= h <= 7)) and h < 12:
        h += 12
    return f"{min(h, 23):02d}:{min(m, 59):02d}"


def parse_date(text: str, today: dt.date) -> dt.date | None:
    if "大后天" in text:
        return today + dt.timedelta(days=3)
    if "后天" in text:
        return today + dt.timedelta(days=2)
    if "明天" in text or "明日" in text:
        return today + dt.timedelta(days=1)
    if "今天" in text or "今日" in text:
        return today
    m = re.search(r"(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})", text)
    if m:
        return dt.date(int(m[1]), int(m[2]), int(m[3]))
    m = re.search(r"(\d{1,2})月(\d{1,2})[日号]?", text)
    if m:
        d = dt.date(today.year, int(m[1]), int(m[2]))
        return d if d >= today else dt.date(today.year + 1, d.month, d.day)
    m = re.search(r"下个?月\s*(\d{1,2})[日号]", text)
    if m:
        y, mo = (today.year + 1, 1) if today.month == 12 else (today.year, today.month + 1)
        return dt.date(y, mo, int(m[1]))
    m = re.search(r"(下下|下|这|本)?(?:周|星期|礼拜)([一二三四五六日天])", text)
    if m:
        target = _WD[m[2]]
        monday = today - dt.timedelta(days=today.weekday())
        week = {"下下": 2, "下": 1}.get(m[1] or "", 0)
        d = monday + dt.timedelta(days=7 * week + target)
        if d < today:
            d += dt.timedelta(days=7)
        return d
    if re.search(r"(这|本)?周末", text):
        sat = today + dt.timedelta(days=(5 - today.weekday()) % 7)
        return sat if today.weekday() != 6 else today
    m = re.search(r"(\d{1,2})[日号]", text)
    if m:
        day = int(m[1])
        d = dt.date(today.year, today.month, day) if day >= today.day else None
        if d is None:
            y, mo = (today.year + 1, 1) if today.month == 12 else (today.year, today.month + 1)
            d = dt.date(y, mo, day)
        return d
    return None


def parse_party(text: str) -> tuple[dict, list[str]]:
    notes = []
    adults = seniors = children = 0
    if m := re.search(_N + r"\s*(?:个|位|名)?\s*(?:大人|成人|成年人)", text):
        adults = _num(m[1]) or 0
    if m := re.search(_N + r"\s*(?:个|位|名)?\s*(?:老人|长辈|老年人)", text):
        seniors = _num(m[1]) or 0
    if m := re.search(_N + r"\s*(?:个|位|名)?\s*(?:小孩|孩子|儿童|小朋友|娃|婴儿|宝宝)", text):
        children = _num(m[1]) or 0
    if re.search(r"爸妈|父母|爸爸妈妈|二老|公婆|岳父母", text):
        seniors = max(seniors, 2)
    elif re.search(r"爷爷奶奶|外公外婆|姥姥姥爷", text):
        seniors = max(seniors, 2)
    elif re.search(r"(带|陪)(着)?(我)?(爸|妈|老爸|老妈|母亲|父亲|奶奶|爷爷|外婆|外公|姥姥|老人)", text) and not seniors:
        seniors = 1
    if not children and re.search(r"(带|和)(着)?(孩子|小孩|娃|儿子|女儿)|婴儿|宝宝", text):
        children = 1
    if not seniors and re.search(r"老人|长辈|老年", text):
        seniors = 1
    total = None
    if m := re.search(_N + r"\s*(?:个人|人|位|口人)(?!民)", text):
        total = _num(m[1])
    if re.search(r"一个人|独自|自己一个|单人", text):
        total = 1
    if re.search(r"情侣|两口子|夫妻|和老婆|和老公|和女朋友|和男朋友", text):
        adults = max(adults, 2)
    known = adults + seniors + children
    if total and total > known:
        adults += total - known
    if adults == 0 and (seniors or children):
        # 带老人/孩子出行，默认还有本人
        adults = 1 if not re.search(r"(老人|长辈).{0,3}(自己|独自)", text) else 0
    if adults + seniors + children == 0:
        adults = 1
        notes.append("未提及人数，默认 1 位成人")
    return {"adults": adults, "seniors": seniors, "children": children}, notes


def parse_request(text: str, today: dt.date, repo: Repo) -> TripRequest:
    text = text.strip()
    req = TripRequest(text=text, today=str(today))
    cities = repo.cities()

    # 城市：「从 A 去 B」「A 出发」「A 到 B」，否则取文中出现的可规划城市
    hits = sorted(((text.find(c["name"]), c) for c in cities if c["name"] in text), key=lambda x: x[0])
    origin = dest = None
    if m := re.search(r"从\s*(\S{2,3}?)\s*(?:出发)?\s*(?:去|到|飞|坐高铁去|前往)", text):
        origin = next((c for c in cities if c["name"] == m[1]), None)
    elif m := re.search(r"(\S{2,3}?)\s*出发", text):
        origin = next((c for c in cities if c["name"] == m[1]), None)
    plannable = [c for _, c in hits if not c["origin_only"] and (origin is None or c["id"] != origin["id"])]
    dest = plannable[0] if plannable else None
    if dest is None:   # 没写城市但提到了景点名（如「故宫」）→ 反推城市
        for c in cities:
            if not c["origin_only"] and any(_mentions(text, p) for p in repo.pois(c["id"])):
                dest = c
                req.notes.append(f"根据景点名推断目的地为{c['name']}")
                break
    if dest is None and hits and not origin:
        req.notes.append(f"{hits[0][1]['name']} 目前只作为出发地，暂无景点数据")
    if dest:
        req.city, req.city_name = dest["id"], dest["name"]
    else:
        req.missing.append("目的地城市（目前支持：" + "、".join(c["name"] for c in cities if not c["origin_only"]) + "）")
    if origin and dest and origin["id"] != dest["id"]:
        req.origin, req.origin_name = origin["id"], origin["name"]

    # 日期与天数
    date = parse_date(text, today)
    if date is None:
        date = today + dt.timedelta(days=1)
        req.notes.append(f"未提及日期，默认明天 {date}")
    if date < today:
        req.notes.append("日期早于今天，已顺延到下一次")
        date = today
    req.date = str(date)
    if m := re.search(r"(?<![\d月号])" + _N + r"\s*(?:天|日游)", text.replace("一日游", "1天")):
        req.days = max(1, min(3, _num(m[1]) or 1))
        if (_num(m[1]) or 1) > 3:
            req.notes.append("最多规划 3 天，已按 3 天处理")
    if re.search(r"一日游|当天往返|一天", text):
        req.days = 1

    # 人员与特殊需求
    req.party, notes = parse_party(text)
    req.notes += notes
    needs = req.needs
    needs["wheelchair"] = bool(_WHEELCHAIR.search(text))
    needs["mobility"] = bool(_MOBILITY.search(text)) or needs["wheelchair"]
    needs["aed"] = bool(_AED.search(text))
    needs["accessible_toilet"] = bool(_TOILET.search(text)) or needs["wheelchair"]
    needs["parking"] = bool(_DRIVE.search(text))

    if needs["parking"]:
        req.transport = "drive"
    elif _TAXI.search(text):
        req.transport = "taxi"
    elif _PUBLIC.search(text):
        req.transport = "public"
    elif needs["mobility"]:
        req.transport = "taxi"
        req.notes.append("同行者行动不便，市内默认打车")

    if _RELAXED.search(text) or needs["mobility"] or req.party["seniors"]:
        req.pace = "relaxed"
    if _PACKED.search(text) and not needs["mobility"]:
        req.pace = "packed"

    # 时间段
    if m := re.search(r"(早上|上午)?\s*(\d{1,2})\s*[点:：]\s*(\d{1,2}|半)?\s*(?:出发|开始)", text):
        h = int(m[2])
        mi = 30 if m[3] == "半" else int(m[3] or 0)
        req.start_time = f"{h:02d}:{mi:02d}"
    elif req.pace == "relaxed":
        req.start_time = "09:30"
    elif req.pace == "packed":
        req.start_time = "08:30"
    if m := re.search(r"(晚上|下午)?\s*(\d{1,2})\s*[点:：]\s*(\d{1,2}|半)?\s*(?:前)?(?:回|结束|收工)", text):
        h = int(m[2]) + (12 if m[1] in ("晚上", "下午") and int(m[2]) < 12 else 0)
        mi = 30 if m[3] == "半" else int(m[3] or 0)
        req.end_time = f"{h:02d}:{mi:02d}"
    elif req.pace == "relaxed":
        req.end_time = "18:00"
    elif req.pace == "packed":
        req.end_time = "20:30"

    # 兴趣与指定景点
    for tag, words in INTEREST_KEYWORDS.items():
        if any(w in text for w in words):
            req.interests.append(tag)
    if req.party["children"] and "亲子" not in req.interests:
        req.interests.append("亲子")
    if req.city:
        for poi in repo.pois(req.city):
            hit = _mentions(text, poi)
            if not hit:
                continue
            before = text[max(0, text.find(hit) - 4):text.find(hit)]
            if re.search(r"不去|不想去|别去|避开|不要", before):
                req.avoid.append(poi["id"])
            elif poi["id"] not in req.must_visit:
                req.must_visit.append(poi["id"])
    _parse_constraints(req, text, repo)
    return req


def _mentions(text: str, poi: dict) -> str | None:
    return next((n for n in [poi["name"], *poi["aliases"]] if len(n) >= 2 and n in text), None)


def _parse_constraints(req: TripRequest, text: str, repo: Repo) -> None:
    """解析细粒度约束：找地点意图、固定午饭、当地特色、午睡、下雨、住宿、回酒店/赶车时间、指定时间与用户声称的闭馆时间。"""
    plan_words = re.search(r"排(一|个)?(天|行程)|行程|玩", text)
    if _SEARCH.search(text) and plan_words:
        req.also_search = True
        if m := re.search(r"找\s*(\d+|[一二两三四五六七八九十])\s*个", text):
            req.search_limit = max(1, min(10, _num(m[1]) or 3))
    if _SEARCH.search(text) and not plan_words:
        req.intent = "search"
        req.missing = [m for m in req.missing if not m.startswith("目的地")]   # 找地点可以跨城市
        if m := re.search(r"找\s*(\d+|[一二两三四五六七八九十])\s*个", text):
            req.search_limit = max(1, min(10, _num(m[1]) or 3))
    if m := re.search(r"(?:中午|午饭|午餐)[^，。,；;]{0,6}?(\d{1,2})\s*(?:点)?\s*[-–—~到至]\s*(\d{1,2})\s*点", text):
        req.lunch_at = clock("中午", m[1], None)
    elif m := re.search(_CLOCK + r"\s*(?:吃午饭|吃饭|午饭|午餐)", text):
        req.lunch_at = clock(m[1] or "中午", m[2], m[3])
    req.local_food = bool(_LOCAL_FOOD.search(text))
    req.infant_nap = bool(_NAP.search(text)) and req.party["children"] > 0
    req.rain_expected = bool(_RAIN.search(text)) and not re.search(r"不(会|下)雨", text)
    req.want_hotel = bool(_HOTEL.search(text))
    if m := re.search(_CLOCK + r"\s*前[^，。,；;]{0,3}回(?:到)?酒店", text):
        req.hotel_by = clock(m[1], m[2], m[3], assume_pm=True)
        req.want_hotel = True
    if m := re.search(_CLOCK + r"\s*(?:的|出发的)?\s*(火车|高铁|动车|飞机|航班)", text):
        req.depart_at = clock(m[1], m[2], m[3], assume_pm=True)
        req.depart_kind = "air" if m[4] in ("飞机", "航班") else "rail"
        if req.hotel_by and req.depart_at <= req.hotel_by:
            req.depart_at = clock("下午", m[2], m[3])
    if req.lunch_at and req.lunch_at < req.start_time:
        req.lunch_at = None
    if req.city:
        for poi in repo.pois(req.city):
            name = _mentions(text, poi)
            if not name:
                continue
            tail = text[text.find(name) + len(name):][:24]
            if m := re.search(r"^[^，。,；;]{0,8}?" + _CLOCK + r"\s*(?:才|就)?\s*(?:关门|闭馆|关园|结束营业|关)", tail):
                req.claims.append({"poi": poi["id"], "close": clock(m[1], m[2], m[3], assume_pm=True)})
            if m := re.search(r"排\s*(?:在)?\s*" + _CLOCK + r"\s*(?:去|到|进|入场|过去)", tail):
                req.preferred_times[poi["id"]] = clock(m[1], m[2], m[3], assume_pm=True)


def apply_overrides(req: TripRequest, overrides: dict, repo: Repo) -> list[str]:
    """把模型或前端的修正合并进请求，返回无法识别的字段说明。"""
    errors = []
    for key, value in (overrides or {}).items():
        if value is None:
            continue
        if key == "city":
            city = repo.city(str(value))
            if city and not city["origin_only"]:
                req.city, req.city_name = city["id"], city["name"]
                req.missing = [m for m in req.missing if not m.startswith("目的地")]
            else:
                errors.append(f"不支持的城市：{value}")
        elif key == "origin":
            city = repo.city(str(value)) if value else None
            req.origin, req.origin_name = (city["id"], city["name"]) if city else (None, None)
        elif key == "date":
            try:
                req.date = str(dt.date.fromisoformat(str(value)))
            except ValueError:
                errors.append(f"日期格式应为 YYYY-MM-DD：{value}")
        elif key == "days":
            req.days = max(1, min(3, int(value)))
        elif key in ("start_time", "end_time"):
            if re.fullmatch(r"\d{2}:\d{2}", str(value)):
                setattr(req, key, str(value))
            else:
                errors.append(f"{key} 格式应为 HH:MM")
        elif key == "party" and isinstance(value, dict):
            for k in ("adults", "seniors", "children"):
                if k in value:
                    req.party[k] = max(0, min(20, int(value[k])))
            if req.group_size == 0:
                req.party["adults"] = 1
        elif key == "needs" and isinstance(value, dict):
            for k in NEED_LABELS:
                if k in value:
                    req.needs[k] = bool(value[k])
            if req.needs["wheelchair"]:
                req.needs["mobility"] = True
            if req.needs["parking"]:
                req.transport = "drive"
        elif key == "transport" and value in TRANSPORT_LABELS:
            req.transport = value
            if value == "drive":
                req.needs["parking"] = True
        elif key == "pace" and value in PACE_LABELS:
            req.pace = value
        elif key == "interests" and isinstance(value, list):
            req.interests = [str(v) for v in value][:8]
        elif key in ("must_visit", "avoid") and isinstance(value, list):
            ids = []
            pois = repo.pois(req.city) if req.city else []
            for v in value:
                poi = next((p for p in pois if v in (p["id"], p["name"], *p["aliases"])), None)
                if poi:
                    ids.append(poi["id"])
                else:
                    errors.append(f"未找到景点：{v}")
            setattr(req, key, ids)
        elif key in ("lunch_at", "hotel_by", "depart_at"):
            if value == "" or re.fullmatch(r"\d{2}:\d{2}", str(value)):
                setattr(req, key, str(value) or None)
            else:
                errors.append(f"{key} 格式应为 HH:MM")
        elif key == "depart_kind" and value in ("rail", "air"):
            req.depart_kind = value
        elif key in ("local_food", "infant_nap", "rain_expected", "want_hotel"):
            setattr(req, key, bool(value))
        else:
            errors.append(f"忽略未知字段：{key}")
    return errors
