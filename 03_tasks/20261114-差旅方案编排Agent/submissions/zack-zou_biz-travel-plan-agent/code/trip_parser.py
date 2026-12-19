"""一句话差旅需求解析：出发地、目的地、出发日期、天数/晚数、预算、事由。

日期统一由规则计算（不交给大模型心算星期几），保证“下周三”“这周末”等表达稳定可复现。
"""
import datetime as dt
import re
from dataclasses import asdict, dataclass, field

from travel_data import ALIASES, CITIES

CN_DIGITS = {"零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5,
             "六": 6, "七": 7, "八": 8, "九": 9}
WEEKDAYS = {"一": 0, "二": 1, "三": 2, "四": 3, "五": 4, "六": 5, "日": 6, "天": 6, "末": 5,
            "1": 0, "2": 1, "3": 2, "4": 3, "5": 4, "6": 5, "7": 6}
NUM = r"(\d+|[零〇一二两三四五六七八九十]+)"


def cn_to_int(text: str) -> int:
    """支持阿拉伯数字与 1~99 的中文数字。"""
    if text.isdigit():
        return int(text)
    if "十" in text:
        tens, _, ones = text.partition("十")
        return (CN_DIGITS.get(tens, 1) if tens else 1) * 10 + (CN_DIGITS.get(ones, 0) if ones else 0)
    value = 0
    for ch in text:
        value = value * 10 + CN_DIGITS[ch]
    return value


@dataclass
class TripRequest:
    raw_text: str
    origin: str | None = None
    destination: str | None = None
    depart_date: str | None = None      # YYYY-MM-DD
    return_date: str | None = None
    days: int | None = None
    nights: int | None = None
    budget: float | None = None
    purpose: str | None = None
    date_expression: str | None = None
    is_weekend: bool = False
    is_urgent: bool = False                # 出发日为今天/明天：时间紧
    notes: list[str] = field(default_factory=list)
    missing: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return asdict(self)


# ---------------------------------------------------------------- 城市

def _find_cities(text: str) -> list[tuple[int, str]]:
    found: list[tuple[int, str]] = []
    taken = [False] * len(text)
    # 按名称长度降序匹配，避免长名称被短名称截断
    names = sorted(CITIES, key=len, reverse=True) + sorted(ALIASES, key=len, reverse=True)
    for name in names:
        for m in re.finditer(re.escape(name), text):
            if any(taken[m.start():m.end()]):
                continue
            # 单字别称（如“京”“沪”）只在紧挨“去/到/飞/从”时才算城市，避免误伤
            if len(name) == 1:
                prev = text[m.start() - 1] if m.start() > 0 else ""
                if prev not in "去到飞从赴往":
                    continue
            for i in range(m.start(), m.end()):
                taken[i] = True
            found.append((m.start(), ALIASES.get(name, name)))
    return sorted(found)


def _parse_cities(text: str, req: TripRequest) -> None:
    """默认先出现的城市为出发地；“去深圳，从北京出发”这类倒装按“从/去”标记纠正。"""
    hits = [city for _, city in _find_cities(text)]
    go = r"(?:去|到|飞往|飞|赴|前往)"
    if len(hits) >= 2:
        req.origin, req.destination = hits[0], hits[1]
        if re.search(go + re.escape(hits[0]), text) and re.search("从" + re.escape(hits[1]), text):
            req.origin, req.destination = hits[1], hits[0]
    elif len(hits) == 1:
        if re.search(go + re.escape(hits[0]), text):
            req.destination = hits[0]
        else:
            req.origin = hits[0]


# ---------------------------------------------------------------- 日期

def _resolve_date(text: str, today: dt.date) -> tuple[dt.date | None, str | None]:
    rel = {"今天": 0, "今日": 0, "明天": 1, "明日": 1, "后天": 2, "大后天": 3}
    for word in sorted(rel, key=len, reverse=True):
        if word in text:
            return today + dt.timedelta(days=rel[word]), word

    monday = today - dt.timedelta(days=today.weekday())

    m = re.search(r"(下下|下个?|这个?|本)?(?:周|星期|礼拜)([一二三四五六日天末1-7])", text)
    if m:
        prefix, wd_char = m.group(1) or "", m.group(2)
        wd = WEEKDAYS[wd_char]
        if prefix.startswith("下下"):
            target = monday + dt.timedelta(weeks=2, days=wd)
        elif prefix.startswith("下"):
            target = monday + dt.timedelta(weeks=1, days=wd)
        else:
            # “周五”“这周五”：取本周的那天；已经过去则顺延到下周。
            # 周日说“这周末”指的是今天，不顺延
            target = monday + dt.timedelta(days=wd)
            if target < today:
                weekend_today = wd_char == "末" and today.weekday() == 6
                target = today if weekend_today else target + dt.timedelta(weeks=1)
        return target, m.group(0)

    m = re.search(r"下个?月" + NUM + r"[号日]", text)
    if m:
        year, month = (today.year + 1, 1) if today.month == 12 else (today.year, today.month + 1)
        return dt.date(year, month, cn_to_int(m.group(1))), m.group(0)

    m = re.search(r"(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})[日号]?", text)
    if m:
        return dt.date(int(m.group(1)), int(m.group(2)), int(m.group(3))), m.group(0)

    m = re.search(NUM + r"月" + NUM + r"[号日]", text)
    if m:
        month, day = cn_to_int(m.group(1)), cn_to_int(m.group(2))
        year = today.year if (month, day) >= (today.month, today.day) else today.year + 1
        return dt.date(year, month, day), m.group(0)

    m = re.search(r"(?<![月\d])" + NUM + r"[号日](?!程)", text)
    if m:
        day = cn_to_int(m.group(1))
        year, month = today.year, today.month
        if day < today.day:
            year, month = (year + 1, 1) if month == 12 else (year, month + 1)
        return dt.date(year, month, day), m.group(0)
    return None, None


# ---------------------------------------------------------------- 天数 / 预算 / 事由

def _parse_duration(text: str, req: TripRequest) -> None:
    m_days = re.search(NUM + r"天", text)
    m_nights = re.search(r"(?:住)?" + NUM + r"(?:晚|夜)", text)
    if m_days:
        req.days = cn_to_int(m_days.group(1))
    if m_nights:
        req.nights = cn_to_int(m_nights.group(1))
    if req.days is not None and req.nights is None:
        req.nights = max(req.days - 1, 0)          # 两天 = 1 晚，三天 = 2 晚
    elif req.nights is not None and req.days is None:
        req.days = req.nights + 1                  # 住一晚 = 2 天行程


def _parse_budget(text: str) -> float | None:
    m = re.search(r"预算[^\d零一二两三四五六七八九十]{0,4}(\d+(?:\.\d+)?)\s*(万|w|W|千|k|K)?", text)
    if not m:
        m = re.search(r"(\d+(?:\.\d+)?)\s*(万|w|W|千|k|K)?\s*(?:元|块)(?:以内|以下|左右)?", text)
    if not m:
        return None
    value = float(m.group(1))
    unit = (m.group(2) or "").lower()
    return value * (10000 if unit in ("万", "w") else 1000 if unit in ("千", "k") else 1)


_WORD = r"[^，,。；;！!？?\s]"
PURPOSE_PATTERN = re.compile(rf"(见客户|拜访{_WORD}{{0,6}}|开会|参加{_WORD}{{0,4}}|探望{_WORD}{{0,6}}|培训|面试|谈判|考察{_WORD}{{0,4}}|出差|调研)")


def parse_trip_request(text: str, today: dt.date | None = None) -> TripRequest:
    today = today or dt.date.today()
    text_norm = re.sub(r"\s+", "", text)
    req = TripRequest(raw_text=text)

    _parse_cities(text_norm, req)
    date, expr = _resolve_date(text_norm, today)
    _parse_duration(text_norm, req)
    req.budget = _parse_budget(text_norm)
    pm = PURPOSE_PATTERN.search(text_norm)
    if pm:
        req.purpose = pm.group(1)

    if date:
        req.depart_date = date.isoformat()
        req.date_expression = expr
        if req.nights is not None:
            req.return_date = (date + dt.timedelta(days=req.nights)).isoformat()
        req.is_weekend = date.weekday() >= 5 or "周末" in (expr or "")
        req.is_urgent = (date - today).days <= 1
        if date < today:
            req.notes.append(f"出发日期 {date} 早于今天 {today}，请确认")
        if req.is_urgent:
            req.notes.append(f"出发日为{'今天' if date == today else '明天'}，时间紧，已直接查询 {date} 当日航班，余票与价格波动大，建议尽快出票")
        if req.is_weekend:
            req.notes.append("周末出行，航班/酒店通常有溢价，需关注是否超标")

    for key, label in (("origin", "出发城市"), ("destination", "目的城市"), ("depart_date", "出发日期"),
                       ("days", "出行天数"), ("budget", "预算")):
        if getattr(req, key) is None:
            req.missing.append(label)
    return req
