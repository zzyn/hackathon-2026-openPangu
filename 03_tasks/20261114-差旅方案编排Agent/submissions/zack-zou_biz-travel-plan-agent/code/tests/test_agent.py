"""离线单元测试（不调用真实接口）：uv run python -m unittest discover tests"""
import datetime as dt
import json
import sys
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import agent  # noqa: E402
from agent import AgentError, Config, Final, Reasoning, Retry, ToolResult, plan, plan_offline, plan_stream  # noqa: E402
from cases import EVENT_DAY, TEST_CASES  # noqa: E402
from tools import Session, recommend  # noqa: E402
from travel_data import DataError, search_flight, search_hotel  # noqa: E402
from trip_parser import cn_to_int, parse_trip_request  # noqa: E402

TODAY = EVENT_DAY  # 2026-11-14 周六


# ---------------------------------------------------------------- 需求解析

class ParserTest(unittest.TestCase):
    def test_given_cases(self):
        for case in TEST_CASES:
            with self.subTest(case.text):
                r = parse_trip_request(case.text, TODAY)
                self.assertEqual((r.origin, r.destination, r.depart_date, r.nights, r.budget),
                                 (case.origin, case.destination, case.depart_date, case.nights, case.budget))
                self.assertEqual(r.missing, [])

    def test_days_to_nights(self):
        self.assertEqual(parse_trip_request("明天北京去上海，三天，预算3000", TODAY).nights, 2)
        r = parse_trip_request("明天北京去上海，住两晚，预算3000", TODAY)
        self.assertEqual((r.days, r.nights, r.return_date), (3, 2, "2026-11-17"))

    def test_flags(self):
        r = parse_trip_request("明天 从北京去上海开会，住一晚，预算2500", TODAY)
        self.assertTrue(r.is_urgent)
        self.assertTrue(any("时间紧" in n for n in r.notes))
        self.assertTrue(parse_trip_request("这周末 从重庆去成都，两天，预算1000", TODAY).is_weekend)
        self.assertFalse(parse_trip_request("下周三从北京去深圳，两天，预算5000", TODAY).is_urgent)

    def test_weekday_rules(self):
        wed = dt.date(2026, 11, 18)
        self.assertEqual(parse_trip_request("周五北京去上海，两天，预算3000", wed).depart_date, "2026-11-20")
        self.assertEqual(parse_trip_request("周一北京去上海，两天，预算3000", wed).depart_date, "2026-11-23")
        self.assertEqual(parse_trip_request("下周一北京去上海，两天，预算3000", wed).depart_date, "2026-11-23")
        sunday = dt.date(2026, 11, 15)
        self.assertEqual(parse_trip_request("这周末北京去上海，两天，预算3000", sunday).depart_date, "2026-11-15")

    def test_next_month_wraps_year(self):
        r = parse_trip_request("下个月2号北京去上海，两天，预算3000", dt.date(2026, 12, 20))
        self.assertEqual(r.depart_date, "2027-01-02")

    def test_reversed_and_units(self):
        r = parse_trip_request("后天去深圳，从北京出发，两天，预算5k", TODAY)
        self.assertEqual((r.origin, r.destination, r.budget), ("北京", "深圳", 5000))
        self.assertEqual(parse_trip_request("明天北京去上海，两天，预算1.2万", TODAY).budget, 12000)

    def test_missing(self):
        r = parse_trip_request("想去深圳出差", TODAY)
        self.assertIn("出发城市", r.missing)
        self.assertIn("预算", r.missing)

    def test_cn_numbers(self):
        self.assertEqual([cn_to_int(x) for x in ("两", "十", "十二", "二十", "三十一", "15")], [2, 10, 12, 20, 31, 15])


# ---------------------------------------------------------------- 数据源与工具

class DataTest(unittest.TestCase):
    def test_deterministic_and_sorted(self):
        a = search_flight("深圳", "2026-11-18", "北京")
        self.assertEqual(a, search_flight("深圳", "2026-11-18", "北京"))
        self.assertEqual([f.price for f in a], sorted(f.price for f in a))
        h = search_hotel("深圳", "2026-11-18", 2)
        self.assertTrue(all(x.total_price == x.price_per_night * 2 for x in h))

    def test_weekend_more_expensive(self):
        weekday = min(f.price for f in search_flight("成都", "2026-11-18", "重庆"))
        weekend = min(f.price for f in search_flight("成都", "2026-11-21", "重庆"))
        self.assertGreater(weekend, weekday)

    def test_bad_params(self):
        with self.assertRaises(DataError):
            search_flight("火星", "2026-11-18", "北京")
        with self.assertRaises(DataError):
            search_flight("深圳", "11月18日", "北京")
        with self.assertRaises(DataError):
            search_hotel("深圳", "2026-11-18", 0)


class ToolsTest(unittest.TestCase):
    def test_calc_budget_uses_searched_prices(self):
        s = Session(today=TODAY)
        out = s.run("search_flight", {"city": "深圳", "date": "2026-11-18", "origin": "北京"})["flights"][0]
        back = s.run("search_flight", {"city": "北京", "date": "2026-11-19", "origin": "深圳"})["flights"][0]
        hotel = s.run("search_hotel", {"city": "深圳", "checkin": "2026-11-18", "nights": 1})["hotels"][0]
        r = s.run("calc_budget", {"outbound_flight_no": out["flight_no"], "return_flight_no": back["flight_no"],
                                  "hotel_id": hotel["hotel_id"], "nights": 1, "budget": 5000})
        self.assertEqual(r["total"], out["price"] + back["price"] + hotel["price_per_night"])
        self.assertTrue(r["within_budget"])
        self.assertIs(s.last_budget, r)

    def test_unknown_ids_and_bad_args_return_errors(self):
        s = Session(today=TODAY)
        self.assertIn("error", s.run("calc_budget", {"outbound_flight_no": "XX1", "return_flight_no": "XX2",
                                                     "nights": 1, "budget": 1}))
        self.assertIn("error", s.run("search_flight", {"city": "深圳"}))
        self.assertIn("error", s.run("book_ticket", {}))

    def test_recommend_over_budget_case(self):
        ref = recommend(parse_trip_request(TEST_CASES[4].text, TODAY))
        self.assertFalse(ref["within_budget"])
        self.assertEqual(ref["total"], ref["cheapest_total"])

    def test_recommend_within_budget_cases(self):
        for case in TEST_CASES[:4]:
            with self.subTest(case.text):
                ref = recommend(parse_trip_request(case.text, TODAY))
                self.assertTrue(ref["within_budget"])
                self.assertEqual(ref["nights"], case.nights)


class OfflineTest(unittest.TestCase):
    def test_offline_all_cases(self):
        from cli import evaluate
        for case in TEST_CASES:
            with self.subTest(case.text):
                final = list(plan_offline(case.text, TODAY))[-1]
                self.assertIsInstance(final, Final)
                self.assertTrue(all(c.ok for c in evaluate(case, final, TODAY)))

    def test_offline_missing_info(self):
        final = list(plan_offline("想去深圳出差", TODAY))[-1]
        self.assertIsNone(final.plan)
        self.assertIn("缺少", final.answer)


# ---------------------------------------------------------------- 模型编排（mock 真实接口的 SSE 格式）

def sse(*chunks: dict, done: bool = True) -> list[bytes]:
    lines = [f"data: {json.dumps(c, ensure_ascii=False)}\n".encode() for c in chunks]
    return lines + ([b"data: [DONE]\n"] if done else [])


def delta(**d) -> dict:
    return {"choices": [{"index": 0, "delta": d}]}


def tool_call_chunks(call_id: str, name: str, args: dict, index: int = 0) -> list[dict]:
    """把一次工具调用拆成多块，模拟真实接口按片段推送 arguments。"""
    text = json.dumps(args, ensure_ascii=False)
    mid = len(text) // 2
    return [
        delta(tool_calls=[{"index": index, "id": call_id, "type": "function", "function": {"name": name, "arguments": ""}}]),
        delta(tool_calls=[{"index": index, "function": {"arguments": text[:mid]}}]),
        delta(tool_calls=[{"index": index, "function": {"arguments": text[mid:]}}]),
    ]


class FakeResponse:
    def __init__(self, lines: list[bytes]):
        self.lines = lines

    def __enter__(self):
        return iter(self.lines)

    def __exit__(self, *exc):
        return False


class ScriptedModel:
    """按回合返回预设 SSE；同时记录每次请求的 payload。"""

    def __init__(self, turns):
        self.turns = list(turns)
        self.requests = []

    def __call__(self, req, timeout=None):
        payload = json.loads(req.data)
        self.requests.append(payload)
        turn = self.turns.pop(0)
        if isinstance(turn, Exception):
            raise turn
        return FakeResponse(turn(payload) if callable(turn) else turn)


def find_tool_result(payload: dict, name_hint: str) -> dict:
    for m in reversed(payload["messages"]):
        if m["role"] == "tool" and name_hint in m["content"]:
            return json.loads(m["content"])
    raise AssertionError(f"未找到包含 {name_hint} 的工具结果")


def happy_path_turns(text: str):
    """模拟模型：parse → 并行查去返程 → 查酒店 → 算预算 → 作答。"""
    def search(payload):
        trip = find_tool_result(payload, "raw_text")
        return sse(
            delta(reasoning_content="先查去程和返程。"),
            *tool_call_chunks("c2", "search_flight",
                              {"city": trip["destination"], "date": trip["depart_date"], "origin": trip["origin"]}, 0),
            *tool_call_chunks("c3", "search_flight",
                              {"city": trip["origin"], "date": trip["return_date"], "origin": trip["destination"]}, 1))

    def hotel(payload):
        trip = find_tool_result(payload, "raw_text")
        return sse(*tool_call_chunks("c4", "search_hotel",
                                     {"city": trip["destination"], "checkin": trip["depart_date"], "nights": trip["nights"]}))

    def budget(payload):
        trip = find_tool_result(payload, "raw_text")
        flights = [json.loads(m["content"]) for m in payload["messages"] if m["role"] == "tool" and '"flights"' in m["content"]]
        hotels = find_tool_result(payload, '"hotels"')
        return sse(*tool_call_chunks("c5", "calc_budget", {
            "outbound_flight_no": flights[0]["flights"][0]["flight_no"],
            "return_flight_no": flights[1]["flights"][0]["flight_no"],
            "hotel_id": hotels["hotels"][0]["hotel_id"], "nights": trip["nights"], "budget": trip["budget"]}))

    def answer(payload):
        r = find_tool_result(payload, "formula")
        return sse(delta(content="### 预算核算\n"), delta(content=r["formula"]),
                   {"choices": [], "usage": {"total_tokens": 1}})

    return [sse(*tool_call_chunks("c1", "parse_trip", {"text": text})), search, hotel, budget, answer]


class AgentTest(unittest.TestCase):
    config = Config(api_key="test-key", retry_backoff=0)

    def run_model(self, turns, text=TEST_CASES[0].text):
        model = ScriptedModel(turns)
        with mock.patch.object(agent.urllib.request, "urlopen", model):
            events = list(plan_stream(text, self.config, TODAY))
        return events, model

    def test_full_tool_chain(self):
        events, model = self.run_model(happy_path_turns(TEST_CASES[0].text))
        final = events[-1]
        self.assertIsInstance(final, Final)
        self.assertEqual(final.tool_calls, ["parse_trip", "search_flight", "search_flight", "search_hotel", "calc_budget"])
        self.assertEqual(final.mode, "agent")
        self.assertTrue(final.plan["within_budget"])
        self.assertIn(final.plan["formula"], final.answer)
        self.assertIn(Reasoning("先查去程和返程。"), events)
        self.assertEqual(len(model.requests), 5)
        # 请求携带工具定义；工具调用与结果按 OpenAI 格式回填
        self.assertEqual({t["function"]["name"] for t in model.requests[0]["tools"]},
                         {"parse_trip", "search_flight", "search_hotel", "calc_budget"})
        assistant = [m for m in model.requests[2]["messages"] if m["role"] == "assistant"][-1]
        self.assertEqual([c["id"] for c in assistant["tool_calls"]], ["c2", "c3"])
        self.assertEqual(sum(isinstance(e, ToolResult) for e in events), 5)

    def test_text_format_tool_call(self):
        turns = happy_path_turns(TEST_CASES[0].text)
        turns[0] = sse(delta(content='<tool_call>{"name": "parse_trip", "arguments": {"text": "%s"}}</tool_call>'
                                     % TEST_CASES[0].text))
        events, _ = self.run_model(turns)
        self.assertEqual(events[-1].tool_calls[0], "parse_trip")
        self.assertIsNotNone(events[-1].plan)

    def test_overload_then_retry(self):
        turns = happy_path_turns(TEST_CASES[0].text)
        turns.insert(0, sse(delta(content="模型「openpangu-2.0-flash」的请求负载过高，请稍后再试。")))
        events, _ = self.run_model(turns)
        self.assertTrue(any(isinstance(e, Retry) for e in events))
        self.assertIsInstance(events[-1], Final)

    def test_timeout_exhausts_retries(self):
        with self.assertRaises(AgentError):
            self.run_model([TimeoutError("timed out"), TimeoutError("timed out")])

    def test_nudge_when_budget_skipped(self):
        turns = happy_path_turns(TEST_CASES[0].text)
        # 模型查完酒店直接作答，被要求补算预算
        turns.insert(3, sse(delta(content="推荐住最便宜的酒店。")))
        events, model = self.run_model(turns)
        self.assertIn("calc_budget", events[-1].tool_calls)
        self.assertTrue(any("calc_budget" in (m.get("content") or "")
                            for m in model.requests[4]["messages"] if m["role"] == "user"))

    def test_bad_tool_args_reported_to_model(self):
        turns = [sse(*tool_call_chunks("c1", "search_flight", {"city": "火星", "date": "2026-11-18", "origin": "北京"})),
                 lambda p: sse(delta(content="不支持该城市。" if "error" in p["messages"][-1]["content"] else "?"))]
        events, _ = self.run_model(turns)
        self.assertIn("暂不支持的城市", events[1].result["error"])
        self.assertEqual(events[-1].answer, "不支持该城市。")

    def test_max_steps(self):
        loop = [sse(*tool_call_chunks(f"c{i}", "parse_trip", {"text": "x"})) for i in range(3)]
        with mock.patch.object(agent.urllib.request, "urlopen", ScriptedModel(loop)):
            with self.assertRaises(AgentError):
                plan(TEST_CASES[0].text, Config(api_key="k", max_steps=3), TODAY)

    def test_input_validation_and_missing_key(self):
        with self.assertRaises(AgentError):
            list(plan_stream("  ", self.config))
        with self.assertRaises(AgentError):
            list(plan_stream("x" * 200, self.config))
        with self.assertRaises(AgentError) as ctx:
            list(plan_stream("明天北京去上海", Config(api_key="")))
        self.assertEqual(ctx.exception.status, 500)


# ---------------------------------------------------------------- HTTP 层

class ServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import server
        cls.httpd = server.PlanServer(("127.0.0.1", 0), Config(api_key=""))
        cls.base = f"http://127.0.0.1:{cls.httpd.server_address[1]}"
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()

    def post(self, body: dict):
        req = urllib.request.Request(self.base + "/api/plan/stream", data=json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json"}, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return resp.status, resp.read().decode()
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode()

    def test_meta(self):
        with urllib.request.urlopen(self.base + "/api/meta", timeout=5) as resp:
            meta = json.loads(resp.read())
        self.assertEqual(len(meta["examples"]), 5)
        self.assertFalse(meta["hasApiKey"])

    def test_offline_stream(self):
        status, body = self.post({"text": TEST_CASES[0].text, "offline": True})
        self.assertEqual(status, 200)
        events = [json.loads(line[6:]) for line in body.splitlines() if line.startswith("data: ")]
        self.assertEqual([e["type"] for e in events][-1], "final")
        self.assertEqual(events[-1]["mode"], "offline")

    def test_agent_without_key_is_500(self):
        status, body = self.post({"text": TEST_CASES[0].text})
        self.assertEqual(status, 500)
        self.assertIn("OPENPANGU_API_KEY", json.loads(body)["error"])

    def test_bad_requests(self):
        self.assertEqual(self.post({"text": "", "offline": True})[0], 400)
        req = urllib.request.Request(self.base + "/api/plan/stream", data=b"not json", method="POST")
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(req, timeout=5)
        self.assertEqual(ctx.exception.code, 400)


if __name__ == "__main__":
    unittest.main()
