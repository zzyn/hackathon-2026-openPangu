"""离线单元测试：不调用真实接口，验证输入校验、模型输出解析/规范化、HTTP 层与批量评测。

运行：cd code && uv run python -m unittest discover tests
"""
import io
import json
import socket
import sys
import threading
import unittest
import urllib.error
import urllib.request
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import cli  # noqa: E402
import server  # noqa: E402
import triage  # noqa: E402
from triage import Config, TriageError, TriageResult  # noqa: E402

FAKE_CONFIG = Config(api_key="fake-key", retry_backoff=0)


VALID_JSON = '{"dept": "IT", "urgency": "高", "reason": "电脑故障"}'


def sse_chunk(delta: dict) -> bytes:
    return f"data: {json.dumps({'choices': [{'delta': delta}]}, ensure_ascii=False)}\n\n".encode()


def sse_body(content: str = "", reasoning: tuple[str, ...] = ()) -> bytes:
    """按 openPangu 流式接口格式构造响应体：若干思维链片段 + 正文 + [DONE]。"""
    parts = [sse_chunk({"role": "assistant", "content": ""})]
    parts += [sse_chunk({"content": "", "reasoning_content": r}) for r in reasoning]
    if content:
        parts.append(sse_chunk({"content": content}))
    # 真实接口在 [DONE] 之前会发送一个 choices 为空、只带 usage 的统计块
    parts.append(b'data: {"choices": [], "usage": {"completion_tokens": 3}}\n\n')
    parts.append(b"data: [DONE]\n\n")
    return b"".join(parts)


def fake_response(body: bytes):
    resp = mock.MagicMock()
    resp.__enter__.return_value.__iter__.return_value = iter(body.splitlines(keepends=True))
    return resp


def patch_urlopen(*bodies: bytes):
    """依次返回给定响应体；只给一个时每次调用都返回它。"""
    if len(bodies) == 1:
        return mock.patch.object(urllib.request, "urlopen", side_effect=lambda *a, **k: fake_response(bodies[0]))
    return mock.patch.object(urllib.request, "urlopen", side_effect=[fake_response(b) for b in bodies])


class InputTest(unittest.TestCase):
    def test_empty_rejected(self):
        with self.assertRaises(TriageError):
            triage.validate_input("   ")

    def test_too_long_rejected(self):
        with self.assertRaises(TriageError):
            triage.validate_input("字" * 51)

    def test_limit_accepted(self):
        self.assertEqual(triage.validate_input(" " + "字" * 50 + " "), "字" * 50)


class PromptTest(unittest.TestCase):
    def test_prompt_lists_every_enum_value(self):
        # 提示词由常量生成，新增部门/紧急度时不会漏写
        for value in triage.DEPTS + triage.URGENCIES:
            self.assertIn(f'"{value}"', triage.SYSTEM_PROMPT)

    def test_aliases_cover_canonical_values(self):
        for d in triage.DEPTS:
            self.assertEqual(triage.normalize({"dept": d, "urgency": "低", "reason": "x"}).dept, d)


class ParseTest(unittest.TestCase):
    def test_plain_json(self):
        data = triage.extract_json('{"dept": "IT", "urgency": "高", "reason": "电脑故障"}')
        self.assertEqual(data["dept"], "IT")

    def test_think_and_codeblock(self):
        content = '<think>先分析{一下}</think>\n```json\n{"dept":"HR","urgency":"低","reason":"年假咨询"}\n```'
        self.assertEqual(triage.extract_json(content)["dept"], "HR")

    def test_no_json(self):
        with self.assertRaises(TriageError):
            triage.extract_json("我不知道")


class NormalizeTest(unittest.TestCase):
    def test_exactly_three_fields(self):
        out = triage.normalize({"dept": "IT", "urgency": "高", "reason": "电脑故障", "extra": 1})
        self.assertEqual(set(out.to_dict()), {"dept", "urgency", "reason"})

    def test_aliases(self):
        out = triage.normalize({"dept": "人力资源", "urgency": "紧急", "reason": "面试"})
        self.assertEqual((out.dept, out.urgency), ("HR", "高"))
        self.assertEqual(triage.normalize({"dept": "it部", "urgency": "low", "reason": "x"}).dept, "IT")

    def test_reason_truncated(self):
        out = triage.normalize({"dept": "行政", "urgency": "一般", "reason": "长" * 30 + "。"})
        self.assertEqual(len(out.reason), 20)

    def test_reason_cut_at_punctuation(self):
        # 真实模型返回过的超长依据，应在逗号处截断而不是切成"无紧急时间压"
        out = triage.shorten_reason("差旅报销未到账，属财务问题，无紧急时间压力")
        self.assertEqual(out, "差旅报销未到账，属财务问题")

    def test_invalid_dept(self):
        with self.assertRaises(TriageError):
            triage.normalize({"dept": "法务", "urgency": "高", "reason": "合同"})


class NetworkTest(unittest.TestCase):
    def test_timeout_retried_then_friendly_error(self):
        with mock.patch.object(urllib.request, "urlopen", side_effect=socket.timeout("timed out")) as m:
            with self.assertRaises(TriageError) as ctx:
                triage.triage("电脑坏了", FAKE_CONFIG)
        self.assertEqual(m.call_count, 2)
        self.assertIn("超时", str(ctx.exception))

    def test_http_error_not_retried(self):
        err = urllib.error.HTTPError("u", 401, "Unauthorized", {}, io.BytesIO(b"bad key"))
        with mock.patch.object(urllib.request, "urlopen", side_effect=err) as m:
            with self.assertRaises(TriageError) as ctx:
                triage.triage("电脑坏了", FAKE_CONFIG)
        self.assertEqual(m.call_count, 1)
        self.assertIn("401", str(ctx.exception))

    def test_non_sse_body(self):
        # 网关返回 200 + HTML 错误页时没有 SSE 数据行，应给出友好错误
        with patch_urlopen(b"<html>502</html>"):
            with self.assertRaises(TriageError) as ctx:
                triage.triage("电脑坏了", FAKE_CONFIG)
        self.assertIn("响应格式异常", str(ctx.exception))

    def test_malformed_chunk(self):
        with patch_urlopen(b"data: {not json}\n\n"):
            with self.assertRaises(TriageError) as ctx:
                triage.triage("电脑坏了", FAKE_CONFIG)
        self.assertIn("响应格式异常", str(ctx.exception))

    def test_overload_reply_retried(self):
        # 接口过载时返回 HTTP 200 + 中文提示，应识别为可重试错误并在重试后成功
        busy = sse_body("模型「openpangu-2.0-flash」的请求负载过高，请稍后再试。")
        with patch_urlopen(busy, sse_body(VALID_JSON)) as m:
            self.assertEqual(triage.triage("电脑坏了", FAKE_CONFIG).dept, "IT")
        self.assertEqual(m.call_count, 2)

    def test_upstream_429_in_content_is_overload(self):
        # 实测：上游 429 被包装成正文返回，其中带 JSON，不能当作分诊结果解析
        busy = sse_body('三方请求失败: 429 {"error":{"code":"ModelArts.81114","message":"Too many requests"}}')
        with patch_urlopen(busy, sse_body(VALID_JSON)) as m:
            self.assertEqual(triage.triage("报销没到账", FAKE_CONFIG).dept, "IT")
        self.assertEqual(m.call_count, 2)
        with patch_urlopen(busy):
            with self.assertRaises(TriageError) as ctx:
                triage.triage("报销没到账", FAKE_CONFIG)
        self.assertIn("服务繁忙", str(ctx.exception))

    def test_overload_reply_exhausted(self):
        with patch_urlopen(sse_body("请求负载过高，请稍后再试。")):
            with self.assertRaises(TriageError) as ctx:
                triage.triage("电脑坏了", FAKE_CONFIG)
        self.assertIn("服务繁忙", str(ctx.exception))

    def test_no_json_error_includes_model_text(self):
        with self.assertRaises(TriageError) as ctx:
            triage.extract_json("抱歉，我无法回答")
        self.assertIn("抱歉，我无法回答", str(ctx.exception))

    def test_request_uses_config_and_streams(self):
        config = Config(api_key="k", api_url="http://example.invalid/v1", model="m-test")
        with patch_urlopen(sse_body(VALID_JSON)) as m:
            triage.triage("电脑坏了", config)
        req = m.call_args.args[0]
        payload = json.loads(req.data)
        self.assertEqual(req.full_url, "http://example.invalid/v1")
        self.assertEqual(payload["model"], "m-test")
        self.assertIs(payload["stream"], True)


class StreamTest(unittest.TestCase):
    def test_events_order(self):
        body = sse_body('{"dept": "HR", ', ("用户问年假，", "属于 HR。"))
        body = body.replace(b'data: {"choices": []', sse_chunk({"content": '"urgency": "低", "reason": "年假咨询"}'}) + b'data: {"choices": []')
        with patch_urlopen(body):
            events = list(triage.triage_stream("想咨询年假怎么申请", FAKE_CONFIG))
        self.assertEqual(events, [
            triage.Reasoning("用户问年假，"),
            triage.Reasoning("属于 HR。"),
            TriageResult("HR", "低", "年假咨询"),
        ])

    def test_retry_event_emitted_between_attempts(self):
        busy = sse_body("请求负载过高，请稍后再试。")
        with patch_urlopen(busy, sse_body(VALID_JSON, ("重新思考",))):
            events = list(triage.triage_stream("电脑坏了", FAKE_CONFIG))
        self.assertIsInstance(events[0], triage.Retry)
        self.assertEqual(events[1:], [triage.Reasoning("重新思考"), TriageResult("IT", "高", "电脑故障")])

    def test_bad_model_output_retried(self):
        bad = sse_body('{"urgency": "高", "reason": "缺少部门"}')
        with patch_urlopen(bad, sse_body(VALID_JSON)) as m:
            events = list(triage.triage_stream("电脑坏了", FAKE_CONFIG))
        self.assertEqual(m.call_count, 2)
        self.assertIn("模型原文", events[0].message)
        self.assertEqual(events[-1], TriageResult("IT", "高", "电脑故障"))

    def test_bad_model_output_exhausted(self):
        with patch_urlopen(sse_body('{"dept": "法务", "urgency": "高", "reason": "合同"}')):
            with self.assertRaises(TriageError) as ctx:
                triage.triage("合同审核", FAKE_CONFIG)
        self.assertIn("部门不合法：法务", str(ctx.exception))
        self.assertIn("模型原文", str(ctx.exception))

    def test_validation_error_raised_on_first_next(self):
        with self.assertRaises(TriageError):
            next(triage.triage_stream("", FAKE_CONFIG))


class ThinkingTest(unittest.TestCase):
    def payload_for(self, config):
        with patch_urlopen(sse_body(VALID_JSON)) as m:
            triage.triage("电脑坏了", config)
        return json.loads(m.call_args.args[0].data)

    def test_thinking_on_by_default(self):
        self.assertIs(self.payload_for(FAKE_CONFIG)["enable_thinking"], True)

    def test_thinking_off(self):
        self.assertIs(self.payload_for(Config(api_key="k", thinking=False))["enable_thinking"], False)

    def test_from_env(self):
        with mock.patch.dict("os.environ", {"OPENPANGU_THINKING": "off"}):
            self.assertFalse(Config.from_env().thinking)
        with mock.patch.dict("os.environ", {}, clear=True):
            self.assertTrue(Config.from_env().thinking)


class TriageFlowTest(unittest.TestCase):
    def test_missing_key(self):
        with self.assertRaises(TriageError) as ctx:
            triage.triage("电脑坏了", Config(api_key=""))
        self.assertEqual(ctx.exception.status, 500)

    def test_end_to_end_with_mock(self):
        reply = '{"dept": "IT", "urgency": "高", "reason": "电脑无法开机，下午需交报告"}'
        with patch_urlopen(sse_body(reply, ("电脑硬件故障，", "下午截止。"))):
            out = triage.triage("我的电脑开不了机，下午要交报告", FAKE_CONFIG)
        self.assertEqual(out, TriageResult("IT", "高", "电脑无法开机，下午需交报告"))


class ServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd = server.TriageServer(("127.0.0.1", 0), FAKE_CONFIG)
        cls.base = f"http://127.0.0.1:{cls.httpd.server_address[1]}"
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def request(self, path, data=None, headers=None):
        req = urllib.request.Request(self.base + path, data=data, headers=headers or {})
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                return resp.status, json.loads(resp.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())

    def test_meta(self):
        status, body = self.request("/api/meta")
        self.assertEqual(status, 200)
        self.assertEqual(body["depts"], list(triage.DEPTS))
        self.assertEqual(body["maxInputLen"], triage.MAX_INPUT_LEN)

    def test_triage_success(self):
        with mock.patch.object(server, "triage", return_value=TriageResult("HR", "低", "年假咨询")):
            status, body = self.request("/api/triage", json.dumps({"text": "年假"}).encode())
        self.assertEqual((status, body), (200, {"dept": "HR", "urgency": "低", "reason": "年假咨询"}))

    def test_bad_content_length(self):
        # 修复前非数字的 Content-Length 会抛出未捕获的 ValueError
        conn = socket.create_connection(self.httpd.server_address, timeout=5)
        conn.sendall(b"POST /api/triage HTTP/1.1\r\nHost: x\r\nContent-Length: abc\r\n\r\n")
        reply = conn.recv(4096).decode()
        conn.close()
        self.assertIn(" 400 ", reply.splitlines()[0])

    def test_invalid_json(self):
        status, _ = self.request("/api/triage", b"not json")
        self.assertEqual(status, 400)

    def stream_events(self, payload: dict) -> tuple[int, list[dict]]:
        req = urllib.request.Request(self.base + "/api/triage/stream", data=json.dumps(payload).encode())
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                raw = resp.read().decode()
                return resp.status, [json.loads(f[5:]) for f in raw.split("\n\n") if f.startswith("data:")]
        except urllib.error.HTTPError as e:
            return e.code, [json.loads(e.read())]

    def test_stream_success(self):
        events = [triage.Reasoning("思考"), TriageResult("HR", "低", "年假咨询")]
        with mock.patch.object(server, "triage_stream", return_value=iter(events)):
            status, body = self.stream_events({"text": "年假"})
        self.assertEqual(status, 200)
        self.assertEqual(body, [
            {"type": "reasoning", "delta": "思考"},
            {"type": "result", "result": {"dept": "HR", "urgency": "低", "reason": "年假咨询"}},
        ])

    def test_stream_error_mid_way(self):
        def gen(text, config):
            yield triage.Reasoning("思考")
            raise TriageError("模型返回的部门不合法：法务")
        with mock.patch.object(server, "triage_stream", side_effect=gen):
            status, body = self.stream_events({"text": "合同"})
        self.assertEqual(status, 200)
        self.assertEqual(body[-1], {"type": "error", "message": "模型返回的部门不合法：法务"})

    def test_stream_validation_error_is_plain_json(self):
        status, body = self.stream_events({"text": ""})
        self.assertEqual(status, 400)
        self.assertIn("error", body[0])

    def test_thinking_override_per_request(self):
        seen = {}

        def gen(text, config):
            seen["thinking"] = config.thinking
            yield TriageResult("IT", "高", "x")
        with mock.patch.object(server, "triage_stream", side_effect=gen):
            self.stream_events({"text": "电脑坏了", "thinking": True})
        self.assertTrue(seen["thinking"])


class BatchTest(unittest.TestCase):
    def run_batch_with(self, side_effect):
        buf = io.StringIO()
        with mock.patch.object(cli, "triage", side_effect=side_effect), redirect_stdout(buf):
            ok = cli.run_batch(FAKE_CONFIG)
        return ok, buf.getvalue()

    def test_all_pass(self):
        expected = {c.text: TriageResult(c.dept, c.urgency, "依据") for c in cli.TEST_CASES}
        ok, out = self.run_batch_with(lambda text, config: expected[text])
        self.assertTrue(ok)
        self.assertIn(f"{len(cli.TEST_CASES)}/{len(cli.TEST_CASES)}", out)

    def test_mismatch_and_error_counted(self):
        def fake(text, config):
            if text == cli.TEST_CASES[0].text:
                raise TriageError("超时")
            return TriageResult("其他", "低", "依据")
        ok, out = self.run_batch_with(fake)
        self.assertFalse(ok)
        self.assertIn("| 出错 |", out)
        self.assertIn("准确率：1/", out)  # 只有「公司附近有什么好吃的」恰好是 其他/低

    def test_save_report(self):
        import tempfile
        expected = {c.text: TriageResult(c.dept, c.urgency, "依据") for c in cli.TEST_CASES}
        with tempfile.TemporaryDirectory() as tmp, redirect_stdout(io.StringIO()):
            with mock.patch.object(cli, "triage", side_effect=lambda text, config: expected[text]):
                cli.run_batch(FAKE_CONFIG, repeat=2, save_dir=Path(tmp) / "reports")
            files = list((Path(tmp) / "reports").glob("*-eval-thinking-on-x2.md"))
            self.assertEqual(len(files), 1)
            report = files[0].read_text(encoding="utf-8")
        self.assertIn("# 评测报告", report)
        self.assertIn("| 思考模式 | 开 |", report)
        self.assertIn(f"准确率：{2 * len(cli.TEST_CASES)}/{2 * len(cli.TEST_CASES)}", report)

    def test_repeat_detects_unstable_case(self):
        target = cli.TEST_CASES[0]
        answers = iter([TriageResult(target.dept, target.urgency, "依据"), TriageResult("行政", "低", "依据")])
        lock = threading.Lock()

        def fake(text, config):
            if text == target.text:
                with lock:
                    return next(answers)
            case = next(c for c in cli.TEST_CASES if c.text == text)
            return TriageResult(case.dept, case.urgency, "依据")

        buf = io.StringIO()
        with mock.patch.object(cli, "triage", side_effect=fake), redirect_stdout(buf):
            ok = cli.run_batch(FAKE_CONFIG, repeat=2, workers=1)
        out = buf.getvalue()
        self.assertFalse(ok)
        self.assertIn("1/2 ❌ | ⚠️", out)
        self.assertIn(f"稳定用例：{len(cli.TEST_CASES) - 1}/{len(cli.TEST_CASES)}", out)


if __name__ == "__main__":
    unittest.main()
