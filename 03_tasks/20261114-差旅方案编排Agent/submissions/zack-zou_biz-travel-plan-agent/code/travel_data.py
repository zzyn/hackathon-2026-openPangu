"""航班 / 酒店查询接口（模拟数据源）。

接口签名与题目给定的一致：
    search_flight(city, date)            -> 航班列表（航班号、时间、价格）
    search_hotel(city, checkin, nights)  -> 酒店列表（名称、档次、价格）
search_flight 额外接受可选的 origin（出发城市），否则无法区分去程与返程。

数据为确定性模拟：同样的城市与日期总是返回同样的结果，便于评测复现。
票价按航程距离估算，并体现周末溢价、周末折扣少等规律；酒店价格按城市等级与档次估算。
选型说明见 docs/api-research.md：GitHub 上可用的真实接口（如 fast-flights、Amadeus）
需要访问境外服务或申请密钥，现场网络下不稳定，因此默认使用本模块，接口签名保持一致便于替换。
"""
import datetime as dt
import hashlib
import math
import random
from dataclasses import asdict, dataclass

# 城市 -> (IATA 代码, 纬度, 经度, 是否一线城市)
CITIES: dict[str, tuple[str, float, float, bool]] = {
    "北京": ("PEK", 39.90, 116.40, True),
    "上海": ("SHA", 31.23, 121.47, True),
    "广州": ("CAN", 23.13, 113.26, True),
    "深圳": ("SZX", 22.54, 114.06, True),
    "杭州": ("HGH", 30.27, 120.15, False),
    "南京": ("NKG", 32.06, 118.80, False),
    "成都": ("CTU", 30.57, 104.07, False),
    "重庆": ("CKG", 29.56, 106.55, False),
    "武汉": ("WUH", 30.59, 114.31, False),
    "西安": ("XIY", 34.34, 108.94, False),
    "大连": ("DLC", 38.91, 121.61, False),
    "青岛": ("TAO", 36.07, 120.38, False),
    "厦门": ("XMN", 24.48, 118.09, False),
    "长沙": ("CSX", 28.23, 112.94, False),
    "昆明": ("KMG", 25.04, 102.71, False),
    "天津": ("TSN", 39.13, 117.20, False),
    "沈阳": ("SHE", 41.81, 123.43, False),
    "哈尔滨": ("HRB", 45.80, 126.53, False),
    "郑州": ("CGO", 34.75, 113.62, False),
    "三亚": ("SYX", 18.25, 109.51, False),
}
# 常用别称（单字别称只在紧跟“去/到/从”等动词时生效，见 trip_parser）
ALIASES: dict[str, str] = {"帝都": "北京", "魔都": "上海", "京": "北京", "沪": "上海", "蓉": "成都", "渝": "重庆"}

DISTRICTS: dict[str, list[str]] = {
    "北京": ["国贸", "中关村", "望京", "首都机场", "西单"],
    "上海": ["陆家嘴", "静安寺", "虹桥枢纽", "人民广场", "徐家汇"],
    "广州": ["珠江新城", "天河体育中心", "琶洲会展", "白云机场", "北京路"],
    "深圳": ["福田CBD", "南山科技园", "宝安机场", "罗湖口岸", "前海"],
    "成都": ["春熙路", "天府新区", "高新区", "双流机场", "宽窄巷子"],
    "重庆": ["解放碑", "观音桥", "江北机场", "两江新区", "沙坪坝"],
    "大连": ["星海广场", "人民路", "周水子机场", "高新园区", "青泥洼桥"],
}
DEFAULT_DISTRICTS = ["市中心", "高新区", "机场", "高铁站", "会展中心"]

AIRLINES = [("CA", "中国国航"), ("MU", "东方航空"), ("CZ", "南方航空"), ("HU", "海南航空"),
            ("ZH", "深圳航空"), ("3U", "四川航空"), ("MF", "厦门航空"), ("9C", "春秋航空")]

# 档次 -> (每晚基础价区间, 星级, 名称后缀)
HOTEL_TIERS: dict[str, tuple[tuple[int, int], int, list[str]]] = {
    "经济型": ((160, 280), 2, ["快捷酒店", "精选酒店", "商旅酒店"]),
    "舒适型": ((280, 480), 3, ["商务酒店", "智选酒店", "城市酒店"]),
    "高档型": ((480, 900), 4, ["国际酒店", "大酒店", "假日酒店"]),
    "豪华型": ((900, 1800), 5, ["君悦酒店", "丽景酒店", "华府酒店"]),
}
TIER_ORDER = list(HOTEL_TIERS)

AIRPORT_FEE = 50          # 机建费
HIGH_SPEED_RAIL_KM = 300  # 低于此距离提示可考虑高铁


class DataError(ValueError):
    """查询参数不合法，message 可直接反馈给模型或用户。"""


@dataclass(frozen=True)
class Flight:
    flight_no: str
    airline: str
    origin: str
    destination: str
    date: str
    depart_time: str
    arrive_time: str
    duration_min: int
    price: int          # 经济舱含机建，元
    seats_left: int

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass(frozen=True)
class Hotel:
    hotel_id: str
    name: str
    tier: str
    stars: int
    rating: float
    district: str
    price_per_night: int
    nights: int
    total_price: int

    def to_dict(self) -> dict:
        return asdict(self)


def normalize_city(name: object) -> str:
    if not isinstance(name, str):
        raise DataError(f"城市名不合法：{name}")
    name = name.strip().removesuffix("市")
    city = name if name in CITIES else ALIASES.get(name)
    if city is None:
        raise DataError(f"暂不支持的城市：{name}（支持：{'、'.join(CITIES)}）")
    return city


def parse_date(value: object) -> dt.date:
    try:
        return dt.date.fromisoformat(str(value))
    except ValueError:
        raise DataError(f"日期格式应为 YYYY-MM-DD：{value}")


def distance_km(a: str, b: str) -> float:
    """两城市大圆距离（km）。"""
    _, lat1, lon1, _ = CITIES[a]
    _, lat2, lon2, _ = CITIES[b]
    p1, p2 = math.radians(lat1), math.radians(lat2)
    h = (math.sin((p2 - p1) / 2) ** 2
         + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lon2 - lon1) / 2) ** 2)
    return 2 * 6371 * math.asin(math.sqrt(h))


def _rng(*parts: object) -> random.Random:
    # 内置 hash() 每次进程启动都会随机化，这里用 md5 保证跨进程可复现
    seed = hashlib.md5("|".join(map(str, parts)).encode()).hexdigest()
    return random.Random(int(seed[:16], 16))


def search_flight(city: str, date: str, origin: str | None = None) -> list[Flight]:
    """查询飞往 city 的航班，按价格升序。origin 为空时默认从北京出发。"""
    dest = normalize_city(city)
    src = normalize_city(origin) if origin else "北京"
    if src == dest:
        raise DataError("出发城市与到达城市相同")
    day = parse_date(date)

    dist = distance_km(src, dest)
    full_fare = 400 + dist * 0.75
    weekend = day.weekday() >= 5
    # 周末：基础溢价 30%，且低折扣舱位少
    discount_range = (0.6, 1.0) if weekend else (0.45, 0.95)
    premium = 1.3 if weekend else 1.0
    duration = int(dist / 750 * 60 + 35)

    rng = _rng("flight", src, dest, day.isoformat())
    flights = []
    used = set()
    for _ in range(rng.randint(6, 9)):
        code, airline = rng.choice(AIRLINES)
        number = f"{code}{rng.randint(1000, 9999)}"
        if number in used:
            continue
        used.add(number)
        depart = 6 * 60 + 30 + rng.randrange(0, 15 * 60 + 30, 5)          # 06:30 ~ 22:00
        arrive = depart + duration + rng.choice((0, 5, 10, 15))
        price = full_fare * rng.uniform(*discount_range) * premium
        if depart < 8 * 60 or depart >= 21 * 60:
            price *= 0.85                                                  # 早晚班机更便宜
        flights.append(Flight(
            flight_no=number, airline=airline, origin=src, destination=dest, date=day.isoformat(),
            depart_time=_hhmm(depart), arrive_time=_hhmm(arrive) + ("+1" if arrive >= 24 * 60 else ""),
            duration_min=arrive - depart, price=int(round(price / 10) * 10) + AIRPORT_FEE,
            seats_left=rng.randint(1, 30),
        ))
    return sorted(flights, key=lambda f: (f.price, f.depart_time))


def search_hotel(city: str, checkin: str, nights: int) -> list[Hotel]:
    """查询 city 的酒店，按每晚价格升序。nights 为入住晚数。"""
    dest = normalize_city(city)
    day = parse_date(checkin)
    try:
        nights = int(nights)
    except (TypeError, ValueError):
        raise DataError(f"入住晚数不合法：{nights}")
    if not 1 <= nights <= 30:
        raise DataError(f"入住晚数应在 1~30 之间：{nights}")

    tier1 = CITIES[dest][3]
    districts = DISTRICTS.get(dest, DEFAULT_DISTRICTS)
    rng = _rng("hotel", dest)                         # 酒店清单只与城市有关
    price_rng = _rng("hotel-price", dest, day.isoformat())
    hotels = []
    for i, tier in enumerate(TIER_ORDER * 2):
        (low, high), stars, suffixes = HOTEL_TIERS[tier]
        district = districts[i % len(districts)]
        base = rng.uniform(low, high) * (1.3 if tier1 else 1.0)
        price = int(round(base * price_rng.uniform(0.9, 1.1) / 10) * 10)
        hotels.append(Hotel(
            hotel_id=f"H{CITIES[dest][0]}{i + 1:02d}",
            name=f"{dest}{district}{rng.choice(suffixes)}",
            tier=tier, stars=stars, rating=round(rng.uniform(3.9 + stars * 0.1, 4.4 + stars * 0.1), 1),
            district=district, price_per_night=price, nights=nights, total_price=price * nights,
        ))
    return sorted(hotels, key=lambda h: (h.price_per_night, -h.rating))


def _hhmm(minutes: int) -> str:
    minutes %= 24 * 60
    return f"{minutes // 60:02d}:{minutes % 60:02d}"
