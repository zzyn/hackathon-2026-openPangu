"""AutoPlan Agent：一轮对话内由 openPangu-2.0-Flash 自主调用工具，完成
「理解需求 → 查询数据库（天气/景点/住宿/交通）→ 规划多站点路线 → 讲解行程」。

- 模型调用：OpenAI 兼容 function calling，流式（SSE）接收思维链、正文与工具调用
- 兼容：模型把工具调用写在正文里（{"name":..., "arguments":...}，可带 <tool_call> 标签）也能识别
- 容错：超时 / 连接失败 / 接口过载（HTTP 200 +「负载过高」正文）退避重试；工具参数错误回填给模型自行修正
- 防编造：行程数据只来自 plan_itinerary；讲解中的数字逐一与工具返回的数据核对（tools.audit_numbers）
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

from db import Repo
from request_parser import NEED_LABELS, WEEKDAY_CN
from tools import TOOL_NAMES, TOOL_SCHEMAS, Session, audit_numbers, tool_result_text, verify_plan

DEFAULT_API_URL = "https://api-ai.gitcode.com/v1/chat/completions"
DEFAULT_MODEL = "openPangu-2.0-Flash"
MAX_INPUT_LEN = 200

_OVERLOAD_PATTERN = re.compile(
    r"负载过高|请稍后再试|三方请求失败|ModelArts\.\d+|rate limit|too many requests", re.I)


@dataclass(frozen=True)
class Config:
    api_key: str
    api_url: str = DEFAULT_API_URL
    model: str = DEFAULT_MODEL
    timeout: float = 90
    retries: int = 2   # 接口过载时较常见，多重试一次
    retry_backoff: float = 2.0
    thinking: bool = True
    thinking_budget: int = 2048   # 单轮思考的 token 上限，避免冲突场景下长时间思考
    max_steps: int = 10

    @classmethod
    def from_env(cls) -> "Config":
        return cls(
            api_key=os.environ.get("OPENPANGU_API_KEY", ""),
            api_url=os.environ.get("OPENPANGU_API_URL", DEFAULT_API_URL),
            model=os.environ.get("OPENPANGU_MODEL", DEFAULT_MODEL),
            thinking=os.environ.get("OPENPANGU_THINKING", "on").lower() not in ("0", "off", "false"),
            thinking_budget=int(os.environ.get("OPENPANGU_THINKING_BUDGET", "2048")),
        )


class AgentError(Exception):
    def __init__(self, message: str, status: int = 502):
        super().__init__(message)
        self.status = status


class _RetryableError(Exception):
    pass


# ---------------------------------------------------------------- 事件

@dataclass(frozen=True)
class Round:
    """新一轮模型调用开始（前端清空上一轮未完成的正文草稿）。"""
    index: int


@dataclass(frozen=True)
class Reasoning:
    delta: str


@dataclass(frozen=True)
class Content:
    delta: str


@dataclass(frozen=True)
class Retry:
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
    answer: str
    plan: dict | None
    request: dict | None
    audit: dict
    tool_calls: list[str]
    mode: str          # agent（openPangu 编排）/ offline（规则编排）
    plan_id: int | None = None


Event = Round | Reasoning | Content | Retry | ToolCall | ToolResult | Final


# ---------------------------------------------------------------- 提示词

def build_system_prompt(today: dt.date, ui_overrides: dict) -> str:
    confirmed = ""
    if ui_overrides:
        confirmed = f"\n用户已在页面上确认这些字段（规划器会强制采用，不要改动）：{json.dumps(ui_overrides, ensure_ascii=False)}\n"
    return f"""你是旅行规划助手 AutoPlan。今天是 {today}（周{WEEKDAY_CN[today.weekday()]}）。
你能用的数据全部来自一个 SQLite 数据库（景点开放时间、闭馆日、门票、排队时长、步行强度、无障碍/AED/停车标注、天气样例、酒店、城际班次），
每条数据都有来源 ID。你的任务是理解用户需求、调用工具，生成一天（或多天）清晰可执行的行程，并用中文讲解。
{confirmed}
工作流程（如果用户只是要「找几个满足条件的地方」，parse_request 后直接调用 find_places 回答，不要生成行程；
如果用户既要排行程又要找地点（parse_request 返回 also_search=true），两件事都要做：find_places 不需要城市，可以先跨城市检索回答，
行程缺城市时再请用户补充）：
1. parse_request：传入用户原话。日期、人数、特殊需求以它的返回为准；missing 不为空时直接告诉用户缺什么，不再继续。
2. get_weather 与 search_pois：了解当天天气、哪些景点闭馆、哪些满足特殊需求。异地出行可调用 get_intercity，过夜可调用 search_hotels。
3. plan_itinerary：生成行程。若 parse_request 理解有偏差（例如漏了兴趣、人员、需求），用 overrides 修正；
   用户点名的景点放进 must_visit，明确不想去的放进 avoid。看到 warnings 时可以调整参数再规划（总共最多 3 次，系统强制）。
   如果结果里有 ignored_overrides，说明那些字段是用户在页面上确认的，不要再改；约束互相冲突时不要反复重试，直接如实说明冲突并给出建议。
   用户提到的时间约束（几点前回酒店、几点的火车/飞机、几点吃午饭）、当地特色、婴儿午睡、可能下雨等，如果 parse_request 没识别到，
   用 overrides 的 hotel_by / depart_at / lunch_at / local_food / infant_nap / rain_expected 补上。
4. 最终回答（plan_itinerary 之后）：简洁中文 Markdown，不要用表格，不要逐条复述时间线（页面会展示完整时间线）。结构：
### 行程亮点
2–3 句话概括路线思路（为什么这样排：闭馆、天气、体力、兴趣、顺路）。
### 特殊需求说明
针对腿脚不便 / 轮椅 / AED / 无障碍厕所 / 停车 逐项说明满足情况；没有特殊需求写「无」。
### 出行提醒
天气、排队、预约、warnings 中的风险点。

数据含义：步行强度 1=低、2=中、3=高（工具返回的 intensity_label / walking 字段可直接引用）；同行有老人或行动不便者时，避免推荐强度 3 的地方。

如实原则：用户说的事实（例如「某景点几点关门」）与数据库不一致时，以数据库为准，并在回答里明确指出差异；
用户的要求做不到（例如关门后才去），直接说做不到并说明原因，不要迁就。数据库里没有的东西就直说没有，不要编造。
找地点时必须说明数据局限（find_places 返回的 data_limits）。

数字规则（非常重要）：回答中出现的任何时间、价格、时长、距离、温度、人数，都必须原样来自工具返回的数据；
不要自己相加、换算单位或估算（例如把米换算成公里、把几天的步行量加总），需要总数时引用工具已给出的合计值；不确定的数字不要写。系统会把你回答中的每个数字和数据库逐一核对，找不到出处的数字会被标红。
"""


# ---------------------------------------------------------------- 主流程

def validate_input(text: object) -> str:
    if not isinstance(text, str) or not text.strip():
        raise AgentError("请输入出行需求", status=400)
    text = text.strip()
    if len(text) > MAX_INPUT_LEN:
        raise AgentError(f"需求描述不能超过 {MAX_INPUT_LEN} 字", status=400)
    return text


def _finish(session: Session, text: str, answer: str, mode: str, save: bool) -> Final:
    # 依据 = 用户原话 + 本次会话所有工具返回 + 完整行程
    evidence = [text] + session.evidence + ([json.dumps(session.plan, ensure_ascii=False)] if session.plan else [])
    audit = audit_numbers(answer, evidence)
    audit["plan_checks"] = verify_plan(session.plan, session.repo) if session.plan else None
    req = session.request.to_dict() if session.request else None
    plan_id = None
    if save and session.plan:
        plan_id = session.repo.save_plan(text, mode, session.plan["city"]["name"], session.plan["title"], req,
                                         session.plan, answer, audit)
    return Final(answer, session.plan, req, audit, list(session.calls), mode, plan_id)


def plan_stream(text: object, config: Config, repo: Repo, ui_overrides: dict | None = None,
                today: dt.date | None = None, save: bool = True) -> Iterator[Event]:
    """openPangu 编排：产出过程事件，最后产出 Final。失败抛 AgentError。"""
    text = validate_input(text)
    if not config.api_key:
        raise AgentError("服务端未配置 OPENPANGU_API_KEY（可切换到离线规则模式体验）", status=500)
    today = today or dt.date.today()
    session = Session(repo=repo, today=today, ui_overrides=ui_overrides or {})
    messages: list[dict] = [
        {"role": "system", "content": build_system_prompt(today, session.ui_overrides)},
        {"role": "user", "content": text},
    ]
    nudged = False
    for step in range(config.max_steps):
        yield Round(step + 1)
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
        ready = session.request is not None and not session.request.missing and session.request.intent == "plan"
        if ready and session.plan is None and not session.searched and not nudged:
            nudged = True   # 模型跳过了规划：要求补调一次，避免输出没有数据支撑的行程
            messages.append({"role": "assistant", "content": answer})
            messages.append({"role": "user", "content": "请先调用 plan_itinerary 生成行程，再基于它的返回讲解。"})
            continue
        if not answer:
            raise AgentError("模型未给出最终回答")
        yield _finish(session, text, answer, "agent", save)
        return
    raise AgentError(f"模型在 {config.max_steps} 个回合内未完成规划")


def plan_offline(text: object, repo: Repo, ui_overrides: dict | None = None, today: dt.date | None = None,
                 save: bool = True) -> Iterator[Event]:
    """离线规则编排：不调用模型，按同样的工具顺序执行，讲解由模板生成。"""
    text = validate_input(text)
    today = today or dt.date.today()
    session = Session(repo=repo, today=today, ui_overrides=ui_overrides or {})

    def step(name: str, args: dict) -> Generator[Event, None, dict]:
        yield ToolCall(name, args)
        result = session.run(name, args)
        yield ToolResult(name, result)
        return result

    req = yield from step("parse_request", {"text": text})
    if req.get("intent") == "search":
        found = yield from step("find_places", {"city": req.get("city_name"), **{k: True for k, v in req["needs"].items()
                                                                                 if v and k != "mobility"},
                                                "prefer_easy": req["needs"]["mobility"] or req["party"]["seniors"] > 0,
                                                "limit": req.get("search_limit", 3)})
        yield _finish(session, text, render_search_answer(found), "offline", False)
        return
    found = None
    if req.get("also_search"):
        found = yield from step("find_places", {"city": req.get("city_name"), **{k: True for k, v in req["needs"].items()
                                                                                 if v and k not in ("mobility", "wheelchair")},
                                                "prefer_easy": req["needs"]["mobility"] or req["party"]["seniors"] > 0,
                                                "limit": req.get("search_limit", 3)})
    if req.get("missing"):
        ask = f"排行程还缺少：{'、'.join(req['missing'])}，请补充后我再为你排一天。"
        answer = (render_search_answer(found) + "\n### 行程\n" + ask) if found else f"需求缺少：{'、'.join(req['missing'])}，请补充后重试。"
        yield _finish(session, text, answer, "offline", False)
        return
    yield from step("get_weather", {"city": req["city_name"], "date": req["date"]})
    yield from step("search_pois", {"city": req["city_name"], "date": req["date"]})
    if req.get("origin_name"):
        yield from step("get_intercity", {"origin": req["origin_name"], "city": req["city_name"]})
    if req.get("days", 1) > 1 or req.get("origin_name"):
        yield from step("search_hotels", {"city": req["city_name"]})
    result = yield from step("plan_itinerary", {})
    if "error" in result:
        raise AgentError(result["error"], status=400)
    answer = render_offline_answer(session.plan)
    if found:
        answer += "\n" + render_search_answer(found)
    yield _finish(session, text, answer, "offline", save)


def render_search_answer(found: dict) -> str:
    """离线模式「找地点」的模板回答：结果不足时直说，并说明数据局限。"""
    labels = {"aed": "配有 AED", "accessible_toilet": "有无障碍厕所", "parking": "有停车场", "wheelchair": "轮椅可通行"}
    crit = "、".join(labels[c] for c in found["criteria"]) or "（未识别到设施条件）"
    lines = ["### 查找结果", f"条件：{crit}；范围：{'、'.join(found['searched_cities'])}"
             + ("；同行有老人或行动不便者，优先步行强度低的地方" if found.get("prefer_easy") else "") + "。"]
    if not found["places"]:
        lines.append("数据库里**没有**同时满足这些条件的地方。")
    else:
        lines.append(f"数据库中共有 {found['total_matched']} 处满足条件，以下列出 {len(found['places'])} 处：")
        lines += [f"- **{p['name']}**（{p['city']} · {p['kind']} · {p['area']}）" for p in found["places"]]
        if not found["enough"]:
            lines.append("满足条件的地方不够你要的数量，数据库里只有这些。")
    lines += ["### 数据说明", f"- {found['data_limits']}"]
    if len(found["searched_cities"]) > 1:
        lines.append("- 你没有指定城市，以上结果跨城市检索；告诉我城市可以只看当地。")
    return "\n".join(lines)


def render_offline_answer(plan: dict) -> str:
    """离线模式的模板讲解，所有数字直接取自规划结果。"""
    req = plan["request"]
    stops = [x for d in plan["days"] for x in d["items"] if x["type"] == "stop"]
    lines = ["### 行程亮点"]
    names = "、".join(s["name"] for s in stops) or "（无可安排景点）"
    lines.append(f"共 {len(plan['days'])} 天、{len(stops)} 个站点：{names}。")
    reasons = []
    if plan["excluded"]:
        closed = [e["name"] for e in plan["excluded"] if any("闭馆" in r or "休市" in r for r in e["reasons"])]
        if closed:
            reasons.append(f"{'、'.join(closed)} 遇闭馆日，已避开")
    for d in plan["days"]:
        if d["weather"] and "雨" in d["weather"]["condition"]:
            reasons.append(f"{d['date']} {d['weather']['condition']}，优先安排室内景点")
    if req["interests"]:
        reasons.append("按兴趣「" + "、".join(req["interests"]) + "」优先排序")
    if reasons:
        lines.append("排序依据：" + "；".join(reasons) + "。")
    lines.append("### 特殊需求说明")
    if plan["needs_coverage"]:
        for c in plan["needs_coverage"]:
            tail = f"，未满足：{'、'.join(c['missing'])}" if c["missing"] else "，全部满足"
            lines.append(f"- {c['label']}：{c['covered']}/{c['total']} 个地点满足{tail}")
    else:
        lines.append("- 无")
    lines.append("### 出行提醒")
    w, n = len(plan["warnings"]), len(plan["notes"])
    lines.append(f"共 {w} 条风险提醒、{n} 条注意事项，逐条列在「出行提醒」中。" if w + n else "无")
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


def _stream_model(messages: list[dict], config: Config) -> Generator[Event, None, tuple[str, list[dict]]]:
    payload = {
        "model": config.model,
        "messages": messages,
        "tools": TOOL_SCHEMAS,
        "tool_choice": "auto",
        "stream": True,
        "max_tokens": 4096,
        "temperature": 0.2,
        "top_p": 0.95,
        "enable_thinking": config.thinking,
        "thinking_budget": config.thinking_budget,
    }
    req = urllib.request.Request(
        config.api_url,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={"Authorization": "Bearer " + config.api_key, "Content-Type": "application/json"},
        method="POST",
    )
    parts: list[str] = []
    calls: dict[int, dict] = {}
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
                    continue
                delta = choices[0].get("delta") or {}
                if reasoning := delta.get("reasoning_content"):
                    yield Reasoning(reasoning)
                if content := delta.get("content"):
                    parts.append(content)
                    yield Content(content)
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
            args = {"_raw": slot["arguments"]}
        tool_calls.append({"id": slot["id"] or f"call_{i}", "name": slot["name"].strip(), "arguments": args})
    return content, tool_calls


def _parse_text_tool_calls(content: str) -> list[dict]:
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
        if isinstance(obj, dict) and obj.get("name") in TOOL_NAMES:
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


__all__ = ["Config", "AgentError", "plan_stream", "plan_offline", "NEED_LABELS"]
