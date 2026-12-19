"""工单智能分诊台 Web 服务。

- GET  /                    返回前端页面
- GET  /api/meta            部门 / 紧急度枚举、输入长度限制、默认思考模式
- POST /api/triage          {"text": "...", "thinking"?: bool} -> {"dept", "urgency", "reason"}
- POST /api/triage/stream   同上，以 SSE 推送思维链片段与最终结果（见 _stream）

API Key 只保存在服务端环境变量中，前端不接触密钥，同时规避浏览器跨域限制。
用法：OPENPANGU_API_KEY=xxx uv run server.py [--port 8000]
"""
import argparse
import dataclasses
import json
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from triage import Config, Reasoning, Retry, TriageError, TriageResult, metadata, triage, triage_stream

STATIC_DIR = Path(__file__).resolve().parent / "static"
MAX_BODY = 4096


class BadRequest(Exception):
    pass


class TriageServer(ThreadingHTTPServer):
    def __init__(self, address: tuple[str, int], config: Config):
        super().__init__(address, Handler)
        self.config = config


class Handler(SimpleHTTPRequestHandler):
    server: TriageServer

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(STATIC_DIR), **kwargs)

    def do_GET(self):
        if self.path == "/api/meta":
            config = self.server.config
            self._send_json(200, metadata() | {
                "thinkingDefault": config.thinking,
                # 页面据此显示当前模型；简称取型号前缀，如 openPangu-2.0-Flash → openPangu
                "modelLabel": config.model,
                "modelShort": config.model.split("-")[0],
            })
        else:
            super().do_GET()

    def do_POST(self):
        if self.path not in ("/api/triage", "/api/triage/stream"):
            self._send_json(404, {"error": "not found"})
            return
        try:
            text, config = self._read_request()
        except BadRequest as e:
            self._send_json(400, {"error": str(e)})
            return
        if self.path == "/api/triage/stream":
            self._stream(text, config)
            return
        try:
            result = triage(text, config)
        except TriageError as e:
            self._send_json(e.status, {"error": str(e)})
        else:
            self._send_json(200, result.to_dict())

    def _read_request(self) -> tuple[object, Config]:
        """解析请求体，返回 (text, 本次请求的配置)。请求可用 thinking 字段覆盖默认思考模式。"""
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
        config = self.server.config
        if isinstance(body.get("thinking"), bool):
            config = dataclasses.replace(config, thinking=body["thinking"])
        return body.get("text"), config

    def _stream(self, text: object, config: Config):
        """SSE 推送分诊过程，每个事件一行 JSON：

        {"type": "reasoning", "delta": "..."}     思维链片段
        {"type": "retry", "message": "..."}       即将重试，前端应清空已显示的思维链
        {"type": "result", "result": {...}}       最终 3 字段结果
        {"type": "error", "message": "..."}       失败

        输入校验等在推送开始前就能发现的错误，仍以普通 JSON + 4xx/5xx 返回。
        """
        events = triage_stream(text, config)
        try:
            first = next(events)
        except TriageError as e:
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
        except TriageError as e:
            self._send_sse({"type": "error", "message": str(e)})
        except (BrokenPipeError, ConnectionResetError):
            pass  # 浏览器中途关闭页面，生成器随之被回收

    def _send_event(self, event):
        match event:
            case Reasoning(delta):
                self._send_sse({"type": "reasoning", "delta": delta})
            case Retry(message):
                self._send_sse({"type": "retry", "message": message})
            case TriageResult():
                self._send_sse({"type": "result", "result": event.to_dict()})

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
    parser = argparse.ArgumentParser(description="工单智能分诊台")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    args = parser.parse_args()

    config = Config.from_env()
    if not config.api_key:
        print("⚠️  未设置 OPENPANGU_API_KEY，分诊请求将返回错误")
    server = TriageServer((args.host, args.port), config)
    print(f"工单智能分诊台已启动：http://{args.host}:{args.port}（默认思考模式：{'开' if config.thinking else '关'}）")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
