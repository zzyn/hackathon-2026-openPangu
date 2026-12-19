"""用 Python 版生成「标准答案」，供 TS 移植版逐项比对（test/parity.test.ts）。

覆盖：模拟航班 / 酒店数据、需求解析、参考方案与离线方案文字。
Python 版有改动时重新生成：

    cd ../code && uv run python ../cloudflare/scripts/gen_parity_fixtures.py
"""
import datetime as dt
import json
import sys
from pathlib import Path

CODE_DIR = Path(__file__).resolve().parents[2] / "code"
sys.path.insert(0, str(CODE_DIR))

from agent import plan_offline  # noqa: E402
from cases import EVENT_DAY, TEST_CASES  # noqa: E402
from tools import recommend  # noqa: E402
from travel_data import CITIES, search_flight, search_hotel  # noqa: E402
from trip_parser import parse_trip_request  # noqa: E402

OUT = Path(__file__).resolve().parents[1] / "test" / "fixtures" / "python-parity.json"

ROUTES = [("北京", "深圳"), ("深圳", "北京"), ("北京", "上海"), ("上海", "北京"), ("大连", "北京"),
          ("北京", "大连"), ("深圳", "广州"), ("广州", "深圳"), ("重庆", "成都"), ("成都", "重庆"),
          ("哈尔滨", "三亚"), ("杭州", "西安")]
DATES = ["2026-11-14", "2026-11-15", "2026-11-18", "2026-11-20", "2026-12-02", "2026-12-31", "2027-02-28"]

# 需求解析：题目用例 + 覆盖各类日期、天数、预算、城市写法的补充样例
PARSE_TEXTS = [c.text for c in TEST_CASES] + [
    "后天去上海开会，住两晚，预算3千",
    "下下周一从魔都飞帝都，三天，预算1.2万",
    "12月25日 杭州到西安考察项目，五天，预算8000元以内",
    "2027-01-05 从成都去重庆面试，当天往返，预算1500",
    "去深圳，从北京出发，下周五，三天，预算6000",
    "星期天 去京 拜访客户张总，两天，预算4000",
    "3号从武汉到长沙培训，四天，预算5k",
    "大后天从厦门去青岛出差，住一晚",
    "下个月十五号郑州去沈阳调研，六天，预算1万",
    "这周日 从天津去南京参加论坛，两天，预算3000",
]
PARSE_TODAYS = [EVENT_DAY, dt.date(2026, 11, 15), dt.date(2026, 12, 19), dt.date(2026, 12, 31)]


def main() -> None:
    flights = [
        {"args": [dest, date, src], "result": [f.to_dict() for f in search_flight(dest, date, src)]}
        for src, dest in ROUTES for date in DATES
    ]
    hotels = [
        {"args": [city, date, nights], "result": [h.to_dict() for h in search_hotel(city, date, nights)]}
        for city in CITIES for date in DATES[:3] for nights in (1, 3)
    ]
    parses = [
        {"text": text, "today": today.isoformat(), "result": parse_trip_request(text, today).to_dict()}
        for today in PARSE_TODAYS for text in PARSE_TEXTS
    ]
    offline = []
    for case in TEST_CASES:
        events = list(plan_offline(case.text, EVENT_DAY))
        final = events[-1]
        trip = parse_trip_request(case.text, EVENT_DAY)
        offline.append({
            "text": case.text,
            "today": EVENT_DAY.isoformat(),
            "recommend": recommend(trip),
            "answer": final.answer,
            "plan": final.plan,
            "trip": final.trip,
            "toolCalls": final.tool_calls,
        })
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({"flights": flights, "hotels": hotels, "parses": parses, "offline": offline},
                              ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    print(f"wrote {OUT.relative_to(Path.cwd()) if OUT.is_relative_to(Path.cwd()) else OUT}: "
          f"{len(flights)} flight / {len(hotels)} hotel / {len(parses)} parse / {len(offline)} offline cases")


if __name__ == "__main__":
    main()
