"""AutoPlan Web 服务（标准库 http.server）。

- GET  /api/meta               示例、城市、模型配置、是否已配置 Key、基准日期
- POST /api/parse              {"text"} → 规则解析结果（前端用来预填表单）
- POST /api/plan/stream        {"text", "overrides"?, "offline"?, "thinking"?} → SSE 推送规划过程
- GET  /api/plans              规划历史（SQLite plans 表）
- GET  /api/plans/<id>         某次规划的完整结果
- GET  /api/db/stats           各表行数
- GET  /api/db/table/<name>    浏览数据库表（只读）
- 其他路径：前端静态文件（web/out，由 `pnpm build` 生成）

用法：OPENPANGU_API_KEY=xxx uv run server.py [--port 8000]
"""
import argparse
import dataclasses
import datetime as dt
import json
import os
import re
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from agent import (MAX_INPUT_LEN, AgentError, Config, Content, Final, Reasoning, Retry, Round, ToolCall, ToolResult,
                   plan_offline, plan_stream, validate_input)
from cases import TEST_CASES
from db import Repo
from request_parser import NEED_LABELS, PACE_LABELS, TRANSPORT_LABELS, parse_request

WEB_DIR = Path(__file__).resolve().parent / "web" / "out"
MAX_BODY = 8192
# 页面可确认的需求字段（其余字段一律忽略）
OVERRIDE_KEYS = {"city", "origin", "date", "days", "start_time", "end_time", "party", "needs", "transport", "pace",
                 "interests", "must_visit", "avoid"}


def today() -> dt.date:
    """基准日期：默认今天，可用 AUTOPLAN_TODAY=2026-11-14 固定（天气样例覆盖 2026-11-14 起 30 天）。"""
    value = os.environ.get("AUTOPLAN_TODAY")
    return dt.date.fromisoformat(value) if value else dt.date.today()


class BadRequest(Exception):
    pass


class PlanServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address: tuple[str, int], config: Config, repo: Repo):
        super().__init__(address, Handler)
        self.config = config
        self.repo = repo


class Handler(SimpleHTTPRequestHandler):
    server: PlanServer

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB_DIR), **kwargs)

    def log_message(self, fmt, *args):
        if "/api/" in (self.path or ""):
            super().log_message(fmt, *args)

    # ---------------------------------------------------------------- GET
    def do_GET(self):
        url = urlparse(self.path)
        path = url.path
        repo = self.server.repo
        try:
            if path == "/api/meta":
                lo, hi = repo.weather_range()
                self._json(200, {
                    "examples": [{"text": c.text, "label": c.label} for c in TEST_CASES],
                    "maxInputLen": MAX_INPUT_LEN, "today": str(today()),
                    "hasApiKey": bool(self.server.config.api_key), "model": self.server.config.model,
                    # 页面据此显示当前模型；简称取型号前缀，如 openPangu-2.0-Flash → openPangu
                    "modelLabel": self.server.config.model, "modelShort": self.server.config.model.split("-")[0],
                    "thinkingDefault": self.server.config.thinking,
                    "cities": [{"id": c["id"], "name": c["name"], "country": c["country"], "currency": c["currency"],
                                "originOnly": bool(c["origin_only"])} for c in repo.cities()],
                    "needs": NEED_LABELS, "paces": PACE_LABELS, "transports": TRANSPORT_LABELS,
                    "weatherRange": [lo, hi],
                })
            elif path == "/api/plans":
                self._json(200, {"plans": repo.list_plans()})
            elif m := re.fullmatch(r"/api/plans/(\d+)", path):
                plan = repo.get_plan(int(m[1]))
                self._json(200 if plan else 404, plan or {"error": "not found"})
            elif path == "/api/db/stats":
                self._json(200, {"stats": repo.stats(), "path": str(repo.path.name)})
            elif m := re.fullmatch(r"/api/db/table/(\w+)", path):
                limit = int((parse_qs(url.query).get("limit") or ["500"])[0])
                self._json(200, {"table": m[1], "rows": repo.table(m[1], min(limit, 1000))})
            elif path.startswith("/api/"):
                self._json(404, {"error": "not found"})
            else:
                self._static(path)
        except ValueError as e:
            self._json(400, {"error": str(e)})

    def _static(self, path: str):
        if not WEB_DIR.exists():
            self._json(503, {"error": "前端尚未构建：cd web && pnpm install && pnpm build"})
            return
        target = WEB_DIR / path.lstrip("/")
        if path != "/" and not target.exists() and not path.endswith("/") and (WEB_DIR / (path.lstrip("/") + ".html")).exists():
            self.path = path + ".html"
        super().do_GET()

    # ---------------------------------------------------------------- POST
    def do_POST(self):
        try:
            body = self._read_body()
        except BadRequest as e:
            self._json(400, {"error": str(e)})
            return
        repo = self.server.repo
        if self.path == "/api/parse":
            try:
                text = validate_input(body.get("text"))
            except AgentError as e:
                self._json(e.status, {"error": str(e)})
                return
            req = parse_request(text, today(), repo)
            self._json(200, {"request": req.to_dict()})
        elif self.path == "/api/plan/stream":
            config = self.server.config
            if isinstance(body.get("thinking"), bool):
                config = dataclasses.replace(config, thinking=body["thinking"])
            overrides = body.get("overrides") if isinstance(body.get("overrides"), dict) else {}
            overrides = {k: v for k, v in overrides.items() if k in OVERRIDE_KEYS}
            text = body.get("text")
            if body.get("offline") is True:
                events = plan_offline(text, repo, overrides, today())
            else:
                events = plan_stream(text, config, repo, overrides, today())
            self._stream(events)
        else:
            self._json(404, {"error": "not found"})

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
        """SSE，每个事件一行 JSON：
        round / reasoning / content / retry / tool_call / tool_result / final / error
        """
        try:
            first = next(events)
        except AgentError as e:
            self._json(e.status, {"error": str(e)})
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()
        try:
            self._event(first)
            for event in events:
                self._event(event)
        except AgentError as e:
            self._sse({"type": "error", "message": str(e)})
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _event(self, event):
        match event:
            case Round(index):
                self._sse({"type": "round", "index": index})
            case Reasoning(delta):
                self._sse({"type": "reasoning", "delta": delta})
            case Content(delta):
                self._sse({"type": "content", "delta": delta})
            case Retry(message):
                self._sse({"type": "retry", "message": message})
            case ToolCall(name, arguments):
                self._sse({"type": "tool_call", "name": name, "arguments": arguments})
            case ToolResult(name, result):
                self._sse({"type": "tool_result", "name": name, "result": result})
            case Final():
                self._sse({"type": "final", "answer": event.answer, "plan": event.plan, "request": event.request,
                           "audit": event.audit, "toolCalls": event.tool_calls, "mode": event.mode,
                           "planId": event.plan_id})

    def _sse(self, data: dict):
        self.wfile.write(f"data: {json.dumps(data, ensure_ascii=False)}\n\n".encode("utf-8"))
        self.wfile.flush()

    def _json(self, status: int, data: dict):
        payload = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


def main():
    parser = argparse.ArgumentParser(description="AutoPlan 智能行程规划")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    args = parser.parse_args()

    config = Config.from_env()
    repo = Repo()
    if not config.api_key:
        print("⚠️  未设置 OPENPANGU_API_KEY，页面上只能使用离线规则模式")
    if not WEB_DIR.exists():
        print("⚠️  前端尚未构建：cd web && pnpm install && pnpm build（开发时也可 pnpm dev）")
    stats = repo.stats()
    print(f"SQLite 数据库：{repo.path}（景点 {stats['pois']}、餐厅 {stats['restaurants']}、酒店 {stats['hotels']}、"
          f"来源 {stats['sources']}）")
    print(f"AutoPlan 已启动：http://{args.host}:{args.port}  基准日期 {today()}")
    server = PlanServer((args.host, args.port), config, repo)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
