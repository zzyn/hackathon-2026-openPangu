"""差旅方案编排 Agent：一轮对话内由 openPangu-2.0-Flash 自主调用工具，完成
「解析需求 → 查航班 → 查酒店 → 算预算 → 输出方案」。

- 模型调用：OpenAI 兼容的 function calling，流式（SSE）接收，边收边产出思维链与工具调用事件
- 兼容：若模型不走原生 tool_calls、而是在正文里输出 {"name": ..., "arguments": ...}，同样识别为工具调用
- 容错：超时 / 连接失败 / 接口过载（该接口过载时返回 HTTP 200 + 「负载过高」正文）退避重试
- 防幻觉：最终方案的价格以 calc_budget 的结果为准（见 tools.py）；模型未核算预算就作答时会被要求补算
"""
import datetime as dt
import json
import os
import re
import time
import urllib.error
import urllib.request
from collections.abc import Generator, Iterator
from dataclasses import dataclass

from tools import TOOL_SCHEMAS, WEEKDAY_CN, Session, ToolError, recommend, tool_result_text

DEFAULT_API_URL = "https://api-ai.gitcode.com/v1/chat/completions"
DEFAULT_MODEL = "openPangu-2.0-Flash"
MAX_INPUT_LEN = 100

# 接口限流/过载时返回 HTTP 200，把错误信息当作模型正文，见 1555 作品 docs/issues.md 的实测记录
_OVERLOAD_PATTERN = re.compile(
    r"负载过高|请稍后再试|三方请求失败|ModelArts\.\d+|rate limit|too many requests", re.I)


@dataclass(frozen=True)
class Config:
    api_key: str
    api_url: str = DEFAULT_API_URL
    model: str = DEFAULT_MODEL
    timeout: float = 60
    retries: int = 1
    retry_backoff: float = 2.0
    thinking: bool = True
    max_steps: int = 10   # 单轮对话内模型最多发起的回合数（每回合可含多个工具调用）

    @classmethod
    def from_env(cls) -> "Config":
        return cls(
            api_key=os.environ.get("OPENPANGU_API_KEY", ""),
            api_url=os.environ.get("OPENPANGU_API_URL", DEFAULT_API_URL),
            model=os.environ.get("OPENPANGU_MODEL", DEFAULT_MODEL),
            thinking=os.environ.get("OPENPANGU_THINKING", "on").lower() not in ("0", "off", "false"),
        )


class AgentError(Exception):
    """规划失败，message 可直接展示给用户。"""

    def __init__(self, message: str, status: int = 502):
        super().__init__(message)
        self.status = status


class _RetryableError(Exception):
    pass


# ---------------------------------------------------------------- 事件

@dataclass(frozen=True)
class Reasoning:
    """思维链增量片段。"""
    delta: str


@dataclass(frozen=True)
class Retry:
    """本回合失败、即将重试；本回合已推送的思维链应丢弃。"""
    message: str


@dataclass(frozen=True)
class ToolCall:
    name: str
    arguments: dict


@dataclass(frozen=True)
class ToolResult:
    name: str
    result: dict


@dataclass(frozen=True)
class Final:
    """最终方案：answer 为面向用户的文字方案，plan 为最后一次 calc_budget 的结构化结果。"""
    answer: str
    plan: dict | None
    trip: dict | None
    tool_calls: list[str]
    mode: str  # "agent"（模型编排）或 "offline"（规则编排，未调用模型）


Event = Reasoning | Retry | ToolCall | ToolResult | Final


# ---------------------------------------------------------------- 提示词

def build_system_prompt(today: dt.date) -> str:
    return f"""你是企业差旅方案编排助手。今天是 {today}（周{WEEKDAY_CN[today.weekday()]}）。
用户会用一句话描述出差需求，你需要调用工具完成规划，并给出一个符合预算的推荐方案。

工作流程（必须按顺序调用工具，不要凭空编造航班、酒店或价格）：
1. parse_trip：传入用户原话。日期、天数、晚数一律以它的返回为准，不要自己推算星期几。
   若返回的 missing 不为空，直接告诉用户缺少哪些信息，不再继续。
2. search_flight 查去程：city=目的地，origin=出发地，date=depart_date。
3. search_flight 查返程：city=出发地，origin=目的地，date=return_date。
4. search_hotel：city=目的地，checkin=depart_date，nights=nights（N 天行程 = N-1 晚）。
5. 选择组合：去程避免 07:00 前和 21:00 后的航班；返程尽量在最后一天 14:00~21:00 起飞，便于当天办完事、又不至于半夜到家；
   酒店优先 经济型/舒适型/高档型 中评分高、离办事地点近的；在不超预算的前提下兼顾舒适度。
6. calc_budget：传入所选航班号、hotel_id、nights、budget 核算总价。超预算就换更便宜的组合再算，
   直到不超预算；如果最便宜的组合也超预算，用最便宜的组合，并明确告诉用户超出多少、给出调整建议。

最终回答（calc_budget 之后），用简洁中文 Markdown，不要用表格，结构如下：
### 行程概要
出发地→目的地、日期、天数/晚数、事由
### 推荐航班
去程、返程各一行：航班号、航司、起降时间、价格
### 推荐酒店
名称、档次、评分、每晚价格 × 晚数
### 预算核算
照抄 calc_budget 的 formula，并写明 预算内/超标 及结余或超出金额
### 提示
parse_trip 返回的 notes（如时间紧、周末溢价、距离近可坐高铁）和你的建议；没有则写“无”。
"""


# ---------------------------------------------------------------- 主流程

def validate_input(text: object) -> str:
    if not isinstance(text, str) or not text.strip():
        raise AgentError("请输入差旅需求", status=400)
    text = text.strip()
    if len(text) > MAX_INPUT_LEN:
        raise AgentError(f"需求描述不能超过 {MAX_INPUT_LEN} 字", status=400)
    return text


def plan_stream(text: object, config: Config, today: dt.date | None = None) -> Iterator[Event]:
    """Agent 编排：产出 Reasoning / Retry / ToolCall / ToolResult 事件，最后产出 Final。失败抛 AgentError。"""
    text = validate_input(text)
    if not config.api_key:
        raise AgentError("服务端未配置 OPENPANGU_API_KEY（可用离线模式体验规则编排）", status=500)
    today = today or dt.date.today()
    session = Session(today=today)
    messages: list[dict] = [
        {"role": "system", "content": build_system_prompt(today)},
        {"role": "user", "content": text},
    ]
    nudged = False
    for _ in range(config.max_steps):
        content, tool_calls = yield from _call_with_retry(messages, config)
        if not tool_calls:
            tool_calls = _parse_text_tool_calls(content)
            if tool_calls:
                content = ""
        if tool_calls:
            messages.append({"role": "assistant", "content": content or None, "tool_calls": [
                {"id": c["id"], "type": "function",
                 "function": {"name": c["name"], "arguments": json.dumps(c["arguments"], ensure_ascii=False)}}
                for c in tool_calls]})
            for call in tool_calls:
                yield ToolCall(call["name"], call["arguments"])
                result = session.run(call["name"], call["arguments"])
                yield ToolResult(call["name"], result)
                messages.append({"role": "tool", "tool_call_id": call["id"], "content": tool_result_text(result)})
            continue

        answer = _strip_think(content).strip()
        incomplete = session.trip is not None and not session.trip.missing and session.last_budget is None
        if incomplete and not nudged:
            # 模型跳过了预算核算：要求补算一次，避免输出未经核算的价格
            nudged = True
            messages.append({"role": "assistant", "content": answer})
            messages.append({"role": "user", "content": "请先查询航班和酒店，并调用 calc_budget 核算所选组合的总价，再给出最终方案。"})
            continue
        if not answer:
            raise AgentError("模型未给出最终方案")
        yield Final(answer, session.last_budget, session.trip.to_dict() if session.trip else None,
                    list(session.calls), mode="agent")
        return
    raise AgentError(f"模型在 {config.max_steps} 个回合内未完成规划")


def plan(text: object, config: Config, today: dt.date | None = None) -> Final:
    """非流式：丢弃中间事件，只返回最终方案。"""
    for event in plan_stream(text, config, today):
        if isinstance(event, Final):
            return event
    raise AssertionError("plan_stream 结束时未产出结果")


def plan_offline(text: object, today: dt.date | None = None) -> Iterator[Event]:
    """离线规则编排：不调用模型，按同样的工具顺序执行，供无 API Key 时体验与评测对照。"""
    text = validate_input(text)
    today = today or dt.date.today()
    session = Session(today=today)

    def step(name: str, args: dict) -> Generator[Event, None, dict]:
        yield ToolCall(name, args)
        result = session.run(name, args)
        yield ToolResult(name, result)
        return result

    trip_dict = yield from step("parse_trip", {"text": text})
    trip = session.trip
    if trip.missing:
        answer = f"需求缺少：{'、'.join(trip.missing)}，请补充后重试。"
        yield Final(answer, None, trip_dict, list(session.calls), mode="offline")
        return
    try:
        ref = recommend(trip)
    except ToolError as e:
        raise AgentError(str(e), status=400)
    yield from step("search_flight", {"city": trip.destination, "date": trip.depart_date, "origin": trip.origin})
    yield from step("search_flight", {"city": trip.origin, "date": trip.return_date, "origin": trip.destination})
    if trip.nights:
        yield from step("search_hotel", {"city": trip.destination, "checkin": trip.depart_date, "nights": trip.nights})
    budget = yield from step("calc_budget", {
        "outbound_flight_no": ref["outbound"]["flight_no"], "return_flight_no": ref["return"]["flight_no"],
        "hotel_id": ref["hotel"]["hotel_id"] if ref["hotel"] else None,
        "nights": trip.nights, "budget": trip.budget})
    yield Final(render_report(trip_dict, budget), budget, trip_dict, list(session.calls), mode="offline")


def render_report(trip: dict, plan: dict) -> str:
    """离线模式的模板化方案文字，结构与提示词要求模型输出的一致。"""
    out, back, hotel = plan["outbound"], plan["return"], plan["hotel"]
    flight = lambda f: f"{f['flight_no']} {f['airline']} {f['date']} {f['depart_time']}→{f['arrive_time']}，¥{f['price']}"
    lines = [
        "### 行程概要",
        f"{trip['origin']}→{trip['destination']}，{trip['depart_date']}（{trip.get('depart_weekday', '')}）出发，"
        f"{trip['days']} 天 {trip['nights']} 晚，{trip['return_date']} 返程" + (f"，事由：{trip['purpose']}" if trip.get("purpose") else ""),
        "### 推荐航班",
        f"- 去程：{flight(out)}",
        f"- 返程：{flight(back)}",
        "### 推荐酒店",
        (f"- {hotel['name']}（{hotel['tier']}，评分 {hotel['rating']}，{hotel['district']}），"
         f"¥{hotel['price_per_night']} × {plan['nights']} 晚 = ¥{hotel['total_price']}") if hotel else "- 当天往返，无需住宿",
        "### 预算核算",
        f"- {plan['formula']}",
        f"- ✅ 预算内，结余 ¥{plan['remaining']:g}" if plan["within_budget"] else f"- ⚠️ 超标 ¥{plan['over_amount']:g}",
        "### 提示",
    ]
    tips = list(trip.get("notes") or [])
    if not plan["within_budget"]:
        tips.append("已选最便宜的航班与酒店组合仍超预算，建议申请追加预算，或改为工作日出行、改乘高铁、缩短住宿")
    lines += [f"- {t}" for t in tips] or ["- 无"]
    return "\n".join(lines)


# ---------------------------------------------------------------- 模型调用

def _call_with_retry(messages: list[dict], config: Config) -> Generator[Event, None, tuple[str, list[dict]]]:
    last_error: _RetryableError | None = None
    for attempt in range(config.retries + 1):
        if attempt:
            yield Retry(str(last_error))
            time.sleep(config.retry_backoff * attempt)
        try:
            return (yield from _stream_model(messages, config))
        except _RetryableError as e:
            last_error = e
    raise AgentError(str(last_error))


def _stream_model(messages: list[dict], config: Config) -> Generator[Reasoning, None, tuple[str, list[dict]]]:
    """流式调用一次模型：产出思维链片段，返回 (content, tool_calls)。"""
    payload = {
        "model": config.model,
        "messages": messages,
        "tools": TOOL_SCHEMAS,
        "tool_choice": "auto",
        "stream": True,
        "max_tokens": 2048,
        "temperature": 0.1,
        "top_p": 0.95,
        "enable_thinking": config.thinking,
    }
    req = urllib.request.Request(
        config.api_url,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={"Authorization": "Bearer " + config.api_key, "Content-Type": "application/json"},
        method="POST",
    )
    parts: list[str] = []
    calls: dict[int, dict] = {}   # 流式 tool_calls 按 index 分片到达，需要拼接
    saw_data = False
    try:
        with urllib.request.urlopen(req, timeout=config.timeout) as resp:
            for raw_line in resp:
                line = raw_line.decode("utf-8").strip()
                if not line.startswith("data:"):
                    continue
                data = line[len("data:"):].strip()
                if data == "[DONE]":
                    break
                saw_data = True
                choices = json.loads(data).get("choices") or []
                if not choices:
                    continue  # 流末尾的用量统计块
                delta = choices[0].get("delta") or {}
                if reasoning := delta.get("reasoning_content"):
                    yield Reasoning(reasoning)
                if content := delta.get("content"):
                    parts.append(content)
                for piece in delta.get("tool_calls") or []:
                    slot = calls.setdefault(piece.get("index", len(calls)), {"id": "", "name": "", "arguments": ""})
                    slot["id"] = piece.get("id") or slot["id"]
                    fn = piece.get("function") or {}
                    slot["name"] += fn.get("name") or ""
                    slot["arguments"] += fn.get("arguments") or ""
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", errors="replace")[:200]
        if e.code in (429, 502, 503, 504):
            raise _RetryableError(f"模型接口繁忙（{e.code}），请稍后重试")
        raise AgentError(f"模型接口返回 {e.code}：{detail}")
    except OSError as e:
        raise _RetryableError(f"模型接口超时或无法连接，请稍后重试（{e}）") from e
    except (UnicodeDecodeError, json.JSONDecodeError, AttributeError, TypeError):
        raise AgentError("模型接口响应格式异常")

    if not saw_data:
        raise AgentError("模型接口响应格式异常")
    content = "".join(parts)
    if not calls and _OVERLOAD_PATTERN.search(content) and len(content) < 300:
        raise _RetryableError("模型服务繁忙（请求负载过高），请稍后重试")
    tool_calls = []
    for i, slot in sorted(calls.items()):
        try:
            args = json.loads(slot["arguments"] or "{}")
        except json.JSONDecodeError:
            args = {"_raw": slot["arguments"]}   # 交给工具层报“参数不正确”，让模型自行修正
        tool_calls.append({"id": slot["id"] or f"call_{i}", "name": slot["name"].strip(), "arguments": args})
    return content, tool_calls


_TOOL_NAMES = {t["function"]["name"] for t in TOOL_SCHEMAS}


def _parse_text_tool_calls(content: str) -> list[dict]:
    """兼容模型把工具调用写在正文里的情况，如 <tool_call>{"name": "...", "arguments": {...}}</tool_call>。"""
    body = _strip_think(content)
    calls = []
    decoder = json.JSONDecoder()
    i = 0
    while (i := body.find("{", i)) != -1:
        try:
            obj, end = decoder.raw_decode(body, i)
        except json.JSONDecodeError:
            i += 1
            continue
        i = end
        if isinstance(obj, dict) and obj.get("name") in _TOOL_NAMES:
            args = obj.get("arguments") or obj.get("parameters") or {}
            if isinstance(args, str):
                try:
                    args = json.loads(args)
                except json.JSONDecodeError:
                    args = {"_raw": args}
            calls.append({"id": f"text_call_{len(calls)}", "name": obj["name"], "arguments": args})
    return calls


def _strip_think(content: str) -> str:
    return re.sub(r"<think>.*?</think>", "", content or "", flags=re.S)

