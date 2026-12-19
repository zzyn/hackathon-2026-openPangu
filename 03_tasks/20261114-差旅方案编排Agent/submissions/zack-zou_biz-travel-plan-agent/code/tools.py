"""Agent 可调用的工具、工具 JSON Schema，以及确定性的参考方案（离线模式与评测基准共用）。

价格安全：calc_budget 只接受航班号 / 酒店 ID，价格从本次会话真实查询过的结果里取，
模型无法编造或改写价格；最终方案以最后一次 calc_budget 的结果为准。
"""
import datetime as dt
import json
from dataclasses import dataclass, field

from travel_data import HIGH_SPEED_RAIL_KM, DataError, Flight, Hotel, distance_km, search_flight, search_hotel
from trip_parser import TripRequest, parse_trip_request

WEEKDAY_CN = "一二三四五六日"
# 推荐时的时间窗口：去程避开红眼航班；返程尽量安排在最后一天下午之后，保证当天可用
OUTBOUND_WINDOW = ("07:00", "21:00")
RETURN_WINDOW = ("14:00", "21:00")
# 推荐的酒店档次（豪华型不在差旅推荐范围内，只在查询结果中出现）
RECOMMEND_TIERS = ("经济型", "舒适型", "高档型")


TOOL_SCHEMAS = [
    {"type": "function", "function": {
        "name": "parse_trip",
        "description": "解析用户的一句话差旅需求，返回出发地、目的地、出发/返程日期（已换算为 YYYY-MM-DD）、天数、晚数、预算、事由与注意事项。必须第一个调用。",
        "parameters": {"type": "object", "properties": {
            "text": {"type": "string", "description": "用户原话"}}, "required": ["text"]}}},
    {"type": "function", "function": {
        "name": "search_flight",
        "description": "查询某天飞往 city 的航班列表（航班号、起降时间、含机建价格），按价格升序。去程和返程各查一次。",
        "parameters": {"type": "object", "properties": {
            "city": {"type": "string", "description": "到达城市，如 深圳"},
            "date": {"type": "string", "description": "日期 YYYY-MM-DD"},
            "origin": {"type": "string", "description": "出发城市，如 北京"}},
            "required": ["city", "date", "origin"]}}},
    {"type": "function", "function": {
        "name": "search_hotel",
        "description": "查询 city 的酒店列表（酒店ID、名称、档次、评分、每晚价格），按价格升序。",
        "parameters": {"type": "object", "properties": {
            "city": {"type": "string", "description": "入住城市"},
            "checkin": {"type": "string", "description": "入住日期 YYYY-MM-DD"},
            "nights": {"type": "integer", "description": "入住晚数，N 天行程 = N-1 晚"}},
            "required": ["city", "checkin", "nights"]}}},
    {"type": "function", "function": {
        "name": "calc_budget",
        "description": "核算所选组合的总价：去程机票 + 返程机票 + 酒店每晚价格 × 晚数，并与预算比对。价格按航班号/酒店ID自动取自查询结果。可多次调用比较不同组合，最终方案以最后一次调用为准。",
        "parameters": {"type": "object", "properties": {
            "outbound_flight_no": {"type": "string", "description": "去程航班号"},
            "return_flight_no": {"type": "string", "description": "返程航班号"},
            "hotel_id": {"type": "string", "description": "酒店ID；不住宿（当天往返）时省略"},
            "nights": {"type": "integer", "description": "入住晚数"},
            "budget": {"type": "number", "description": "预算（元）"}},
            "required": ["outbound_flight_no", "return_flight_no", "nights", "budget"]}}},
]


class ToolError(Exception):
    """工具调用失败，message 会作为工具结果返回给模型，让它自行修正参数。"""


@dataclass
class Session:
    """一次规划会话：缓存查询结果，供 calc_budget 按 ID 取价。"""
    today: dt.date
    trip: TripRequest | None = None
    flights: dict[str, Flight] = field(default_factory=dict)
    hotels: dict[str, Hotel] = field(default_factory=dict)
    last_budget: dict | None = None
    calls: list[str] = field(default_factory=list)

    def run(self, name: str, args: dict) -> dict:
        """执行工具并返回可 JSON 序列化的结果；参数错误返回 {"error": ...} 而不抛异常。"""
        self.calls.append(name)
        handler = {"parse_trip": self._parse_trip, "search_flight": self._search_flight,
                   "search_hotel": self._search_hotel, "calc_budget": self._calc_budget}.get(name)
        if handler is None:
            return {"error": f"未知工具：{name}"}
        try:
            return handler(**args)
        except (ToolError, DataError) as e:
            return {"error": str(e)}
        except TypeError as e:  # 缺参数或多余参数
            return {"error": f"参数不正确：{e}"}

    def _parse_trip(self, text: str) -> dict:
        self.trip = parse_trip_request(text, self.today)
        result = self.trip.to_dict()
        result["today"] = f"{self.today}（周{WEEKDAY_CN[self.today.weekday()]}）"
        if self.trip.depart_date:
            day = dt.date.fromisoformat(self.trip.depart_date)
            result["depart_weekday"] = "周" + WEEKDAY_CN[day.weekday()]
        if self.trip.origin and self.trip.destination:
            km = distance_km(self.trip.origin, self.trip.destination)
            result["distance_km"] = round(km)
            if km < HIGH_SPEED_RAIL_KM:
                result["notes"] = [*result["notes"], f"两地相距约 {round(km)} km，高铁通常比飞机更省时省钱"]
        return result

    def _search_flight(self, city: str, date: str, origin: str | None = None) -> dict:
        flights = search_flight(city, date, origin)
        self.flights.update({f.flight_no: f for f in flights})
        return {"count": len(flights), "flights": [f.to_dict() for f in flights]}

    def _search_hotel(self, city: str, checkin: str, nights: int) -> dict:
        hotels = search_hotel(city, checkin, nights)
        self.hotels.update({h.hotel_id: h for h in hotels})
        return {"count": len(hotels), "hotels": [h.to_dict() for h in hotels]}

    def _calc_budget(self, outbound_flight_no: str, return_flight_no: str, nights: int,
                     budget: float, hotel_id: str | None = None) -> dict:
        legs = []
        for no in (outbound_flight_no, return_flight_no):
            flight = self.flights.get(str(no).strip().upper())
            if flight is None:
                raise ToolError(f"航班 {no} 不在查询结果中，请先调用 search_flight 并使用返回的航班号")
            legs.append(flight)
        nights = int(nights)
        hotel = None
        if nights > 0:
            hotel = self.hotels.get(str(hotel_id or "").strip().upper())
            if hotel is None:
                raise ToolError(f"酒店 {hotel_id} 不在查询结果中，请先调用 search_hotel 并使用返回的 hotel_id")
        self.last_budget = calc_budget(legs[0], legs[1], hotel, nights, float(budget))
        return self.last_budget


def calc_budget(outbound: Flight, back: Flight, hotel: Hotel | None, nights: int, budget: float) -> dict:
    """预算 = 去程 + 返程 + 酒店每晚价格 × 晚数，与预算比对。"""
    flight_total = outbound.price + back.price
    hotel_total = hotel.price_per_night * nights if hotel else 0
    total = flight_total + hotel_total
    hotel_part = f" + 酒店 {hotel.price_per_night}×{nights}晚" if hotel else ""
    within = total <= budget
    return {
        "outbound": outbound.to_dict(),
        "return": back.to_dict(),
        "hotel": hotel.to_dict() | {"nights": nights, "total_price": hotel_total} if hotel else None,
        "nights": nights,
        "flight_total": flight_total,
        "hotel_total": hotel_total,
        "total": total,
        "budget": budget,
        "within_budget": within,
        "remaining": round(budget - total, 2) if within else 0,
        "over_amount": 0 if within else round(total - budget, 2),
        "formula": (f"机票 {outbound.price}+{back.price}{hotel_part} = {total} 元 "
                    f"{'≤' if within else '>'} 预算 {budget:g} 元"),
    }


# ---------------------------------------------------------------- 参考方案（确定性）

def _in_window(f: Flight, earliest: str, latest: str = "23:59") -> bool:
    return earliest <= f.depart_time[:5] <= latest


def recommend(trip: TripRequest) -> dict:
    """不依赖模型的确定性方案：用于离线模式，也作为评测时判断“预算内方案是否存在”的基准。

    规则：去程/返程在时间窗口内选最便宜的航班；酒店在推荐档次中、剩余预算可负担的前提下
    选评分最高的（同分取便宜）；若时间窗口内的组合都超预算，则给出全局最省组合并标明超出金额。
    """
    if trip.missing:
        raise ToolError(f"需求缺少：{'、'.join(trip.missing)}")
    outs = search_flight(trip.destination, trip.depart_date, trip.origin)
    backs = search_flight(trip.origin, trip.return_date, trip.destination)
    hotels = search_hotel(trip.destination, trip.depart_date, trip.nights) if trip.nights else []

    out = min((f for f in outs if _in_window(f, *OUTBOUND_WINDOW)), key=lambda f: f.price, default=outs[0])
    back = min((f for f in backs if _in_window(f, *RETURN_WINDOW)), key=lambda f: f.price, default=backs[0])
    remaining = trip.budget - out.price - back.price
    affordable = [h for h in hotels if h.tier in RECOMMEND_TIERS and h.price_per_night * trip.nights <= remaining]
    hotel = max(affordable, key=lambda h: (h.rating, -h.price_per_night), default=None)

    fits = remaining >= 0 and (hotel is not None or not hotels)
    if not fits:
        out, back, hotel = outs[0], backs[0], (hotels[0] if hotels else None)
    plan = calc_budget(out, back, hotel, trip.nights, trip.budget)
    plan["cheapest_total"] = outs[0].price + backs[0].price + (hotels[0].price_per_night * trip.nights if hotels else 0)
    return plan


def tool_result_text(result: dict) -> str:
    return json.dumps(result, ensure_ascii=False, separators=(",", ":"))
