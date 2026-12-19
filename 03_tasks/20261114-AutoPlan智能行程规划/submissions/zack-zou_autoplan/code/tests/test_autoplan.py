"""离线单元测试（不调用真实模型接口）：uv run python -m unittest discover tests"""
import datetime as dt
import io
import json
import os
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

_TMP = tempfile.mkdtemp()
os.environ["AUTOPLAN_DB"] = str(Path(_TMP) / "test.db")

import agent  # noqa: E402
from agent import Config, Final, ToolCall, plan_offline, plan_stream  # noqa: E402
from cases import TEST_CASES  # noqa: E402
from cli import check  # noqa: E402
from db import Repo, connect, init_db  # noqa: E402
from planner import build_plan, to_min  # noqa: E402
from request_parser import apply_overrides, parse_request  # noqa: E402
from tools import Session, audit_numbers, verify_plan  # noqa: E402

TODAY = dt.date(2026, 11, 14)   # 周六
REPO = Repo()


def plan_for(text: str, **overrides) -> dict:
    req = parse_request(text, TODAY, REPO)
    apply_overrides(req, overrides, REPO)
    return build_plan(REPO, req)


def stops(plan: dict) -> list[dict]:
    return [x for d in plan["days"] for x in d["items"] if x["type"] == "stop"]


class DatabaseTest(unittest.TestCase):
    def test_all_seed_rows_imported(self):
        stats = REPO.stats()
        self.assertEqual(stats["poi_queue"], stats["pois"] * 6)
        self.assertGreater(stats["weather"], 0)

    def test_row_without_source_is_rejected(self):
        with closing(connect(REPO.path)) as conn:
            with self.assertRaises(sqlite3.IntegrityError):
                conn.execute("INSERT INTO weather VALUES ('beijing', '2030-01-01', '晴', 0, 5, 0, 1, 'src_not_exist')")

    def test_every_source_reference_resolves(self):
        with closing(connect(REPO.path)) as conn:
            self.assertEqual(conn.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_rebuild_keeps_history(self):
        REPO.save_plan("t", "offline", "北京", "title", {}, {}, "a", {})
        n = len(REPO.list_plans())
        init_db(REPO.path, force=True)
        self.assertEqual(len(REPO.list_plans()), n)


class ParserTest(unittest.TestCase):
    def test_relative_dates(self):
        self.assertEqual(parse_request("明天北京", TODAY, REPO).date, "2026-11-15")
        self.assertEqual(parse_request("下周一杭州", TODAY, REPO).date, "2026-11-16")
        self.assertEqual(parse_request("下周三杭州", TODAY, REPO).date, "2026-11-18")
        self.assertEqual(parse_request("11月20日东京一日游", TODAY, REPO).days, 1)

    def test_party_and_needs(self):
        r = parse_request("明天带爸妈在北京玩，我妈腿脚不好，需要无障碍厕所", TODAY, REPO)
        self.assertEqual(r.party, {"adults": 1, "seniors": 2, "children": 0})
        self.assertTrue(r.needs["mobility"] and r.needs["accessible_toilet"])
        self.assertEqual(r.transport, "taxi")
        r = parse_request("北京自驾，4个人，需要停车位", TODAY, REPO)
        self.assertEqual(r.group_size, 4)
        self.assertEqual(r.transport, "drive")
        r = parse_request("东京一位轮椅乘客，有心脏病", TODAY, REPO)
        self.assertTrue(r.needs["wheelchair"] and r.needs["mobility"] and r.needs["aed"])

    def test_origin_and_must_visit(self):
        r = parse_request("从上海去北京玩两天，想去故宫，不去景山", TODAY, REPO)
        self.assertEqual((r.origin, r.city, r.days), ("shanghai", "beijing", 2))
        self.assertIn("bj_gugong", r.must_visit)
        self.assertIn("bj_jingshan", r.avoid)

    def test_unsupported_city_reported_missing(self):
        self.assertTrue(parse_request("明天去成都", TODAY, REPO).missing)


class PlannerTest(unittest.TestCase):
    def test_closed_on_monday_never_scheduled(self):
        plan = plan_for("下周一北京一日游，想去故宫")
        self.assertNotIn("bj_gugong", [s["poi_id"] for s in stops(plan)])
        self.assertTrue(any("故宫" in w and "闭馆" in w for w in plan["warnings"]))

    def test_time_windows_respected(self):
        for case in TEST_CASES:
            if case.expect.get("intent") == "search" or "asks_city" in case.checks:
                continue
            plan = plan_for(case.text)
            self.assertTrue(verify_plan(plan, REPO)["ok"], case.text)

    def test_wrong_claim_and_infeasible_time(self):
        plan = plan_for("我查过故宫今天 19:00 才关门，帮我排 17:00 去")
        text = "\n".join(plan["warnings"])
        self.assertIn("与数据库不一致", text)
        self.assertIn("无法按要求 17:00", text)
        gugong = next(s for s in stops(plan) if s["poi_id"] == "bj_gugong")
        self.assertLessEqual(to_min(gugong["queue_start"]), to_min("15:30"))

    def test_feasible_preferred_time_is_honored(self):
        plan = plan_for("下周二北京，想去景山，帮我排下午 4 点去景山")
        jingshan = next(s for s in stops(plan) if s["poi_id"] == "bj_jingshan")
        self.assertGreaterEqual(to_min(jingshan["queue_start"]), to_min("16:00"))

    def test_fixed_lunch_nap_and_departure(self):
        plan = plan_for("明天在北京，我们 6 人：两位老人走得慢、一个婴儿中午要午睡、我下午 3 点半的火车必须走，中午 12–13 点还要吃午饭")
        items = plan["days"][0]["items"]
        lunch = next(x for x in items if x["type"] == "meal")
        self.assertEqual(lunch["start"], "12:00")
        self.assertTrue(any(x["type"] == "rest" and "午睡" in x["reason"] for x in items))
        self.assertEqual(items[-1]["type"], "depart")
        self.assertLessEqual(to_min(items[-2]["arrive"]), to_min("15:00"))

    def test_must_visit_still_respects_mobility(self):
        plan = plan_for("明天杭州，想去灵隐寺和雷峰塔，老人腿脚不好")
        self.assertNotIn("hz_lingyin", [s["poi_id"] for s in stops(plan)])
        self.assertTrue(any("灵隐" in w and "平缓" in w for w in plan["warnings"]))

    def test_wheelchair_only_accessible_pois(self):
        plan = plan_for("下周六东京一日游，轮椅")
        self.assertTrue(stops(plan))
        self.assertTrue(all(s["access"]["wheelchair"] for s in stops(plan)))

    def test_mobility_avoids_high_intensity_and_adds_rest(self):
        plan = plan_for("明天北京，腿脚不好")
        self.assertTrue(all(s["walking"]["intensity"] <= 2 for s in stops(plan)))
        self.assertTrue(any(x["type"] == "rest" for x in plan["days"][0]["items"]))

    def test_parking_marked_on_route(self):
        plan = plan_for("下周日北京自驾，需要停车位")
        cov = {c["need"]: c for c in plan["needs_coverage"]}
        self.assertEqual(cov["parking"]["covered"], cov["parking"]["total"])
        self.assertTrue(all(any(f["need"] == "parking" for f in s["need_flags"]) for s in stops(plan)))

    def test_rain_prefers_indoor(self):
        rainy = plan_for("下周一杭州一日游")   # 2026-11-16 杭州样例天气为小雨
        self.assertIn("雨", rainy["days"][0]["weather"]["condition"])
        self.assertTrue(any(s["indoor"] for s in stops(rainy)))

    def test_group_costs_scale_with_party(self):
        solo = plan_for("下周二北京一日游，一个人，想去天坛")
        group = plan_for("下周二北京一日游，想去天坛", party={"adults": 2, "seniors": 1, "children": 1})
        t1 = next(s for s in stops(solo) if s["poi_id"] == "bj_tiantan")["ticket"]["total"]
        t4 = next(s for s in stops(group) if s["poi_id"] == "bj_tiantan")["ticket"]["total"]
        self.assertEqual(t1, 28)
        self.assertEqual(t4, 28 * 2 + 14 + 14)

    def test_intercity_day_trip(self):
        plan = plan_for("下周二从上海去杭州一日游")
        ic = plan["intercity"]
        self.assertTrue(ic["day_trip"])
        self.assertIsNotNone(ic["go"])
        self.assertIsNotNone(ic["back"])
        first_stop = stops(plan)[0]
        self.assertGreater(to_min(first_stop["start"]), to_min(ic["go"]["arrive"]))
        self.assertIsNone(plan["hotel"])

    def test_new_cross_city_routes(self):
        nj = plan_for("下周二从南京去杭州一日游")          # 新增出发城市，单程 75 分钟可当天往返
        self.assertTrue(nj["intercity"]["day_trip"])
        bj = plan_for("从北京去东京玩两天")                # 新增国际航线，带时差
        self.assertFalse(bj["intercity"]["day_trip"])
        self.assertEqual(bj["intercity"]["go"]["tz_shift_min"], 60)
        self.assertIsNotNone(bj["hotel"])
        sh = plan_for("从北京去上海玩两天")                # 上海由出发地变为目的地
        self.assertEqual(sh["city"]["id"], "shanghai")
        self.assertLess(sh["intercity"]["go"]["depart"], "12:00")   # 反方向也有上午班次

    def test_every_route_has_morning_and_evening_departures(self):
        for a, b in (("shanghai", "beijing"), ("beijing", "shanghai"), ("guangzhou", "tokyo"), ("tokyo", "hangzhou")):
            for r in REPO.routes(a, b):
                self.assertTrue(any(t < "11:00" for t in r["go_departures"]), (a, b, r["id"]))
                self.assertTrue(any(t >= "14:00" for t in r["back_departures"]), (a, b, r["id"]))

    def test_multi_day_has_hotel_and_no_repeat(self):
        plan = plan_for("从上海去北京玩三天")
        self.assertEqual(len(plan["days"]), 3)
        self.assertEqual(plan["hotel"]["nights"], 2)
        ids = [s["poi_id"] for s in stops(plan)]
        self.assertEqual(len(ids), len(set(ids)))


class AuditTest(unittest.TestCase):
    def test_flags_fabricated_numbers(self):
        evidence = [json.dumps({"start": "10:13", "ticket": 40, "temp": 12})]
        audit = audit_numbers("10:13 入场，门票 40 元，最高 12℃，排队 35 分钟", evidence)
        self.assertEqual(audit["unverified"], ["35"])
        self.assertFalse(audit["ok"])

    def test_chinese_date_parts_allowed(self):
        audit = audit_numbers("11 月 16 日出发，步行约 14.4 公里", [json.dumps({"date": "2026-11-16"})])
        self.assertEqual(audit["unverified"], ["14.4"])   # 模型自己算出的数字仍要标出

    def test_small_ints_and_formats(self):
        audit = audit_numbers("第 1 站，共 3 人，费用 1,360 元", [json.dumps({"cost": 1360})])
        self.assertTrue(audit["ok"])


class OfflineFlowTest(unittest.TestCase):
    def test_all_cases_pass(self):
        for case in TEST_CASES:
            final = next(e for e in plan_offline(case.text, REPO, today=TODAY, save=False) if isinstance(e, Final))
            res = check(case, final)
            self.assertTrue(all(ok for ok, _ in res.values()), f"{case.text}: {res}")

    def test_ui_overrides_win(self):
        events = list(plan_offline("明天北京一日游", REPO, {"party": {"adults": 5, "seniors": 0, "children": 0}},
                                   today=TODAY, save=False))
        final = events[-1]
        self.assertEqual(final.request["group_size"], 5)


# ---------------------------------------------------------------- 模型调用（mock SSE）

def _sse(*chunks: dict) -> io.BytesIO:
    lines = [f"data: {json.dumps({'choices': [{'delta': c}]}, ensure_ascii=False)}\n".encode() for c in chunks]
    return io.BytesIO(b"".join(lines) + b"data: [DONE]\n")


def _tool(name: str, args: dict, idx: int = 0) -> dict:
    return {"tool_calls": [{"index": idx, "id": f"c{name}", "function": {"name": name, "arguments": json.dumps(args, ensure_ascii=False)}}]}


class _Resp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class AgentTest(unittest.TestCase):
    def run_agent(self, responses: list[io.BytesIO], text="明天带爸妈在北京玩一天，我妈腿脚不好"):
        it = iter(responses)
        with mock.patch.object(agent.urllib.request, "urlopen", side_effect=lambda *a, **k: _Resp(next(it).getvalue())):
            return list(plan_stream(text, Config(api_key="k"), REPO, today=TODAY, save=False))

    def test_tool_loop_and_audit(self):
        events = self.run_agent([
            _sse({"reasoning_content": "先解析需求"}, _tool("parse_request", {"text": "明天带爸妈在北京玩一天，我妈腿脚不好"})),
            _sse(_tool("get_weather", {"city": "北京", "date": "2026-11-15"})),
            _sse(_tool("plan_itinerary", {"overrides": {"interests": ["博物馆"]}})),
            _sse({"content": "### 行程亮点\n最低气温 0℃，排队约 99 分钟。"}),
        ])
        final = events[-1]
        self.assertIsInstance(final, Final)
        self.assertEqual(final.mode, "agent")
        self.assertEqual([e.name for e in events if isinstance(e, ToolCall)],
                         ["parse_request", "get_weather", "plan_itinerary"])
        self.assertEqual(final.request["interests"], ["博物馆"])
        self.assertEqual(final.audit["unverified"], ["99"])     # 编造的数字被标出
        self.assertTrue(final.audit["plan_checks"]["ok"])

    def test_text_tool_call_and_nudge(self):
        events = self.run_agent([
            _sse({"content": '<tool_call>{"name": "parse_request", "arguments": {"text": "明天北京"}}</tool_call>'}),
            _sse({"content": "直接给你推荐故宫。"}),          # 跳过规划 → 被要求补调
            _sse(_tool("plan_itinerary", {})),
            _sse({"content": "已按数据库规划。"}),
        ])
        final = events[-1]
        self.assertIsNotNone(final.plan)
        self.assertEqual(final.tool_calls, ["parse_request", "plan_itinerary"])

    def test_tool_error_is_returned_to_model(self):
        s = Session(repo=REPO, today=TODAY)
        self.assertIn("error", s.run("plan_itinerary", {}))
        self.assertIn("error", s.run("get_weather", {"city": "火星", "date": "2026-11-15"}))
        self.assertIn("error", s.run("nope", {}))


if __name__ == "__main__":
    unittest.main()
