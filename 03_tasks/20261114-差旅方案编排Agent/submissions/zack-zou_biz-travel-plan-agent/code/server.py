"""差旅方案编排 Agent Web 服务。

- GET  /                  前端页面
- GET  /api/meta          示例需求、默认思考模式、是否已配置 API Key
- POST /api/plan/stream   {"text": "...", "thinking"?: bool, "offline"?: bool}，以 SSE 推送编排过程（见 _stream）

API Key 只保存在服务端环境变量中，前端不接触密钥。
用法：OPENPANGU_API_KEY=xxx uv run server.py [--port 8000]
"""
import argparse
import dataclasses
import json
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from agent import (MAX_INPUT_LEN, AgentError, Config, Final, Reasoning, Retry, ToolCall, ToolResult,
                   plan_offline, plan_stream)
from cases import TEST_CASES

STATIC_DIR = Path(__file__).resolve().parent / "static"
MAX_BODY = 4096


class BadRequest(Exception):
    pass


class PlanServer(ThreadingHTTPServer):
    def __init__(self, address: tuple[str, int], config: Config):
        super().__init__(address, Handler)
        self.config = config


class Handler(SimpleHTTPRequestHandler):
    server: PlanServer

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(STATIC_DIR), **kwargs)

    def do_GET(self):
        if self.path == "/api/meta":
            self._send_json(200, {
                "examples": [c.text for c in TEST_CASES],
                "maxInputLen": MAX_INPUT_LEN,
                "thinkingDefault": self.server.config.thinking,
                "hasApiKey": bool(self.server.config.api_key),
                "model": self.server.config.model,
                # 页面据此显示当前模型；简称取型号前缀，如 openPangu-2.0-Flash → openPangu
                "modelLabel": self.server.config.model,
                "modelShort": self.server.config.model.split("-")[0],
            })
        else:
            super().do_GET()

    def do_POST(self):
        if self.path != "/api/plan/stream":
            self._send_json(404, {"error": "not found"})
            return
        try:
            body = self._read_body()
        except BadRequest as e:
            self._send_json(400, {"error": str(e)})
            return
        config = self.server.config
        if isinstance(body.get("thinking"), bool):
            config = dataclasses.replace(config, thinking=body["thinking"])
        text = body.get("text")
        events = plan_offline(text) if body.get("offline") is True else plan_stream(text, config)
        self._stream(events)

    def _read_body(self) -> dict:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if length <= 0 or length > MAX_BODY:
            raise BadRequest("请求体为空或过大")
        try:
            body = json.loads(self.rfile.read(length).decode("utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError):
            raise BadRequest("请求格式错误")
        if not isinstance(body, dict):
            raise BadRequest("请求格式错误")
        return body

    def _stream(self, events):
        """SSE 推送编排过程，每个事件一行 JSON：

        {"type": "reasoning", "delta": "..."}               思维链片段
        {"type": "retry", "message": "..."}                 即将重试，前端应丢弃本回合思维链
        {"type": "tool_call", "name": "...", "arguments": {}}
        {"type": "tool_result", "name": "...", "result": {}}
        {"type": "final", "answer": "...", "plan": {}, "trip": {}, "toolCalls": [], "mode": "agent"}
        {"type": "error", "message": "..."}

        输入校验等在推送开始前就能发现的错误，仍以普通 JSON + 4xx/5xx 返回。
        """
        try:
            first = next(events)
        except AgentError as e:
            self._send_json(e.status, {"error": str(e)})
            return

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        try:
            self._send_event(first)
            for event in events:
                self._send_event(event)
        except AgentError as e:
            self._send_sse({"type": "error", "message": str(e)})
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _send_event(self, event):
        match event:
            case Reasoning(delta):
                self._send_sse({"type": "reasoning", "delta": delta})
            case Retry(message):
                self._send_sse({"type": "retry", "message": message})
            case ToolCall(name, arguments):
                self._send_sse({"type": "tool_call", "name": name, "arguments": arguments})
            case ToolResult(name, result):
                self._send_sse({"type": "tool_result", "name": name, "result": result})
            case Final():
                self._send_sse({"type": "final", "answer": event.answer, "plan": event.plan, "trip": event.trip,
                                "toolCalls": event.tool_calls, "mode": event.mode})

    def _send_sse(self, data: dict):
        self.wfile.write(f"data: {json.dumps(data, ensure_ascii=False)}\n\n".encode("utf-8"))
        self.wfile.flush()

    def _send_json(self, status: int, data: dict):
        payload = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


def main():
    parser = argparse.ArgumentParser(description="差旅方案编排 Agent")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    args = parser.parse_args()

    config = Config.from_env()
    if not config.api_key:
        print("⚠️  未设置 OPENPANGU_API_KEY，页面上只能使用离线规则模式")
    server = PlanServer((args.host, args.port), config)
    print(f"差旅方案编排 Agent 已启动：http://{args.host}:{args.port}（默认思考模式：{'开' if config.thinking else '关'}）")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
