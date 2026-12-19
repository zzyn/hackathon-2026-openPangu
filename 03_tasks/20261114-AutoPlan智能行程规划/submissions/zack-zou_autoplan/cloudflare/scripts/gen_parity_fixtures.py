"""用 Python 版生成「标准答案」，供 TS 移植版逐项比对（test/parity.test.ts）。

- rows：各表 SELECT * 的原始行（TS 版的 Repo 直接用它构造，等同于从 D1 读到的数据）
- parses：需求解析（含 4 个不同的“今天”）
- tools：各工具在典型参数下的返回
- offline：12 条评测用例的离线编排全过程（工具调用、行程、讲解、数字溯源、数据库回查）
- overrides：带页面确认字段的规划
- audits：数字溯源的边界样例

Python 版有改动时重新生成：

    cd ../code && uv run python ../cloudflare/scripts/gen_parity_fixtures.py
"""
import datetime as dt
import json
import sqlite3
import sys
import tempfile
from contextlib import closing
from pathlib import Path

CODE_DIR = Path(__file__).resolve().parents[2] / "code"
sys.path.insert(0, str(CODE_DIR))

import db  # noqa: E402
from agent import plan_offline  # noqa: E402
from cases import TEST_CASES  # noqa: E402
from request_parser import parse_request  # noqa: E402
from tools import Session, audit_numbers  # noqa: E402

OUT = Path(__file__).resolve().parents[1] / "test" / "fixtures" / "python-parity.json"
EVENT_DAY = dt.date(2026, 11, 14)
SEED_TABLES = [t for t in db.TABLES if t != "plans"]

EXTRA_TEXTS = [
    "后天带孩子去东京，3天，想看夜景和购物",
    "11月18日杭州，两口子，自驾，喜欢园林和美食，下午5点前回",
    "下周六北京，一位坐轮椅的老人，需要AED和无障碍卫生间，打车",
    "从广州出发去上海玩3天，特种兵，多去几个博物馆",
    "上海一日游，早上8点半出发，晚上9点回，坐地铁，想看艺术展",
    "12月1号从北京去杭州，住酒店，不去灵隐寺",
    "这周末去北京，我们俩带爸妈，避开故宫，雨天也行",
    "下下周三东京，一个人，紧凑，筑地市场 7 点才关门，排在 6 点去",
    "我和老婆带俩娃加爷爷奶奶去杭州玩两天，可能下雨",
    "帮我找几个有停车场和AED的地方",
]
PARSE_TODAYS = [EVENT_DAY, dt.date(2026, 11, 15), dt.date(2026, 11, 20), dt.date(2026, 12, 31)]


def main() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "parity.db"
        db.init_db(path, force=True)
        repo = db.Repo(path)

        with closing(db.connect(path)) as conn:
            rows = {t: [dict(r) for r in conn.execute(f"SELECT * FROM {t} ORDER BY rowid")] for t in SEED_TABLES}

        texts = [c.text for c in TEST_CASES] + EXTRA_TEXTS
        parses = [{"text": t, "today": d.isoformat(), "result": parse_request(t, d, repo).to_dict()}
                  for d in PARSE_TODAYS for t in texts]

        session = Session(repo=repo, today=EVENT_DAY)
        tool_calls = [
            ("parse_request", {"text": "明天带爸妈在北京玩一天，我妈腿脚不好"}),
            ("get_weather", {"city": "杭州", "date": "2026-11-16"}),
            ("get_weather", {"city": "tokyo", "date": "2027-01-01"}),
            ("search_pois", {"city": "北京", "date": "2026-11-16"}),
            ("search_pois", {"city": "东京", "date": "2026-11-21", "tag": "博物馆"}),
            ("search_hotels", {"city": "杭州"}),
            ("get_intercity", {"origin": "上海", "city": "北京"}),
            ("get_intercity", {"origin": "杭州", "city": "上海"}),
            ("find_places", {"aed": True, "accessible_toilet": True, "parking": True}),
            ("find_places", {"city": "北京", "wheelchair": True, "limit": 5, "prefer_easy": True}),
            ("plan_itinerary", {"overrides": {"pace": "packed", "interests": ["历史"]}, "must_visit": ["颐和园"]}),
            ("plan_itinerary", {"overrides": {"city": "杭州", "days": 2, "party": {"adults": 2, "children": 1}}}),
            ("get_weather", {"city": "火星", "date": "2026-11-16"}),
            ("search_hotels", {"city": "北京", "extra": 1}),
        ]
        tools = [{"name": n, "args": a, "result": session.run(n, a)} for n, a in tool_calls]

        offline = []
        for case in TEST_CASES:
            events = []
            for ev in plan_offline(case.text, repo, {}, EVENT_DAY, save=False):
                events.append(ev)
            final = events[-1]
            offline.append({
                "text": case.text,
                "toolCalls": final.tool_calls,
                "toolResults": [{"name": e.name, "result": e.result} for e in events if type(e).__name__ == "ToolResult"],
                "answer": final.answer,
                "plan": final.plan,
                "request": final.request,
                "audit": final.audit,
            })

        overrides = []
        for text, ov in [
            ("下周三杭州一个人，紧凑行程，想看博物馆", {"pace": "relaxed", "party": {"adults": 2, "seniors": 1}}),
            ("明天带爸妈在北京玩一天", {"needs": {"wheelchair": True, "aed": True}, "transport": "taxi"}),
            ("从上海去北京玩两天，3个人，想去故宫", {"days": 3, "start_time": "08:00", "end_time": "20:00",
                                              "must_visit": ["天坛"], "avoid": ["故宫"]}),
        ]:
            final = list(plan_offline(text, repo, ov, EVENT_DAY, save=False))[-1]
            overrides.append({"text": text, "overrides": ov, "answer": final.answer, "plan": final.plan,
                              "audit": final.audit})

        audit_samples = [
            ("10:30 出发，门票 60 元，共 3 人", ["开放 09:30-16:30，票价 60.0"]),
            ("预计 9:30 到达，步行 1,200 米，约 1.2 km", ['{"walk_m":1200,"km":1.2,"t":"09:30"}']),
            ("11 月 15 日下午 3 点半的火车", ["2026-11-15", "下午 3 点半的火车"]),
            ("12:00 吃午饭，13:00 结束", ["中午 12–13 点还要吃午饭"]),
            ("总价 3350 元，人均 1116.7 元", ["3350", "1116.7"]),
        ]
        audits = [{"answer": a, "evidence": e, "result": audit_numbers(a, e)} for a, e in audit_samples]

    OUT.parent.mkdir(parents=True, exist_ok=True)
    data = {"today": EVENT_DAY.isoformat(), "rows": rows, "parses": parses, "tools": tools, "offline": offline,
            "overrides": overrides, "audits": audits}
    OUT.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    print(f"wrote {OUT.name}: {sum(len(v) for v in rows.values())} rows / {len(parses)} parses / {len(tools)} tools / "
          f"{len(offline)} offline / {len(overrides)} overrides / {len(audits)} audits, "
          f"{OUT.stat().st_size // 1024} KB")


if __name__ == "__main__":
    main()
