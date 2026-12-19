"""工单分诊核心逻辑：构造提示词、调用 openPangu-2.0-Flash、校验并规范化输出。

只依赖 Python 标准库，便于现场直接运行。
"""
import json
import os
import re
import time
import urllib.error
import urllib.request
from collections.abc import Generator, Iterator
from dataclasses import asdict, dataclass

DEFAULT_API_URL = "https://api-ai.gitcode.com/v1/chat/completions"
DEFAULT_MODEL = "openPangu-2.0-Flash"

MAX_INPUT_LEN = 50
MAX_REASON_LEN = 20

# 部门与紧急度的唯一定义：提示词、校验、/api/meta（前端队列）都从这里生成
DEPT_SCOPES = {
    "IT": "电脑、显示器、投影仪、打印机等电子设备故障，网络、账号权限、软件、邮箱、系统问题",
    "HR": "招聘面试、入离职手续、请假年假、考勤、薪酬社保政策、培训、员工关系",
    "财务": "报销、发票、付款、借款、预算、工资发放异常",
    "行政": "桌椅等家具、会议室预订与场地设施、空调水电、门禁工牌、办公用品、快递、保洁、车辆",
    "其他": "无法归入以上部门的问题",
}
URGENCY_RULES = {
    "高": '影响当天工作或有明确临近截止时间（如"下午要交"、"马上"、"无法工作"）',
    "一般": "需要处理但不影响当下工作",
    "低": "咨询类、了解信息、无时间压力",
}
# 跨部门的边界规则：设备类问题按「电子设备 / 家具设施」划分，入职开通账号等按实际处理人划分
BOUNDARY_RULES = (
    "电子设备（含会议室里的投影仪、显示屏）故障归 IT；家具、空调、照明等场地设施归行政",
    "新员工的电脑、账号、权限开通归 IT；入职手续、合同、档案归 HR",
)
DEPTS = tuple(DEPT_SCOPES)
URGENCIES = tuple(URGENCY_RULES)

# 模型偶尔会输出 "IT部"、"人力资源" 之类的同义写法，这里统一映射回规范枚举值
_DEPT_ALIASES = {d: d for d in DEPTS} | {
    "IT部": "IT", "信息技术": "IT", "技术部": "IT",
    "HR部": "HR", "人力": "HR", "人力资源": "HR", "人事": "HR",
    "财务部": "财务", "行政部": "行政",
    "其它": "其他", "其他部": "其他",
}
_URGENCY_ALIASES = {u: u for u in URGENCIES} | {
    "紧急": "高", "high": "高",
    "中": "一般", "普通": "一般", "medium": "一般",
    "不急": "低", "low": "低",
}


def _quoted(values: tuple[str, ...]) -> str:
    return "、".join(f'"{v}"' for v in values)


def build_system_prompt() -> str:
    dept_lines = "\n".join(f"  - {d}：{scope}" for d, scope in DEPT_SCOPES.items())
    urgency_lines = "\n".join(f"  - {u}：{rule}" for u, rule in URGENCY_RULES.items())
    boundary_lines = "\n".join(f"  - {rule}" for rule in BOUNDARY_RULES)
    return f"""你是企业内部的工单分诊助手。根据员工的一句话问题描述，判断应转给哪个部门、紧急程度和判断依据。

只输出一个 JSON 对象，恰好包含 3 个字段，不要输出任何其他文字、解释或 Markdown：
{{"dept": "...", "urgency": "...", "reason": "..."}}

字段约束：
- dept：只能是 {_quoted(DEPTS)} 之一
{dept_lines}
  边界规则：
{boundary_lines}
- urgency：只能是 {_quoted(URGENCIES)} 之一
{urgency_lines}
- reason：判断依据，严格不超过 {MAX_REASON_LEN} 个字（建议 10~15 字），简洁说明部门与紧急度的理由

示例：
输入：打印机卡纸了，明天才用
输出：{{"dept": "IT", "urgency": "低", "reason": "打印设备故障，明天才用不急"}}"""


SYSTEM_PROMPT = build_system_prompt()


@dataclass(frozen=True)
class Config:
    api_key: str
    api_url: str = DEFAULT_API_URL
    model: str = DEFAULT_MODEL
    timeout: float = 30
    retries: int = 1
    retry_backoff: float = 2.0  # 第 n 次重试前等待 n × retry_backoff 秒
    # 开启后模型先输出数百 token 的推理再给答案，单次耗时约 9~17 秒（中位数 10.7 秒）；关闭约 2 秒。
    # 默认开启：评测中准确率更高（边界用例更稳），且思维链可在页面上实时展示
    thinking: bool = True

    @classmethod
    def from_env(cls) -> "Config":
        return cls(
            api_key=os.environ.get("OPENPANGU_API_KEY", ""),
            api_url=os.environ.get("OPENPANGU_API_URL", DEFAULT_API_URL),
            model=os.environ.get("OPENPANGU_MODEL", DEFAULT_MODEL),
            thinking=os.environ.get("OPENPANGU_THINKING", "on").lower() not in ("0", "off", "false"),
        )


@dataclass(frozen=True)
class TriageResult:
    dept: str
    urgency: str
    reason: str

    def to_dict(self) -> dict[str, str]:
        return asdict(self)


class TriageError(Exception):
    """分诊失败，message 可直接展示给用户。"""

    def __init__(self, message: str, status: int = 502):
        super().__init__(message)
        self.status = status


class _RetryableError(Exception):
    """可重试的错误：网络超时、连接失败，或接口过载。message 用于最终报错。"""


# 接口限流/过载时不返回 429，而是 HTTP 200，把错误信息当作模型正文返回。实测见过两种：
#   「模型「openpangu-2.0-flash」的请求负载过高，请稍后再试。」
#   「三方请求失败: 429 {"error":{"code":"ModelArts.81114","message":"To...」
# 第二种带有 JSON，若不先识别，会被当成分诊结果解析并报「部门不合法：None」
_OVERLOAD_PATTERN = re.compile(
    r"负载过高|请稍后再试|三方请求失败|ModelArts\.\d+|rate limit|too many requests", re.I)


def metadata() -> dict:
    """供前端渲染队列和输入限制，避免前后端各写一份枚举。"""
    return {"depts": list(DEPTS), "urgencies": list(URGENCIES), "maxInputLen": MAX_INPUT_LEN}


def validate_input(text: object) -> str:
    if not isinstance(text, str) or not text.strip():
        raise TriageError("请输入问题描述", status=400)
    text = text.strip()
    if len(text) > MAX_INPUT_LEN:
        raise TriageError(f"描述不能超过 {MAX_INPUT_LEN} 字", status=400)
    return text


def extract_json(content: str) -> dict:
    """从模型回复中取出 JSON 对象，兼容 <think> 思维链和 ```json 代码块。"""
    content = re.sub(r"<think>.*?</think>", "", content, flags=re.S)
    # 只截到最后一个 }，避免回复尾部附带解释时解析失败
    match = re.search(r"\{.*\}", content, flags=re.S)
    if not match:
        snippet = content.strip()[:40] or "空回复"
        raise TriageError(f"模型未返回 JSON 结果：{snippet}")
    try:
        data = json.loads(match.group(0))
    except json.JSONDecodeError:
        raise TriageError("模型返回的 JSON 无法解析")
    if not isinstance(data, dict):
        raise TriageError("模型返回格式不正确")
    return data


def normalize(data: dict) -> TriageResult:
    """强制输出恰好 3 个合法字段：多余字段丢弃，枚举值不合法则报错。"""
    raw_dept = str(data.get("dept", "")).strip()
    dept = _DEPT_ALIASES.get(raw_dept) or _DEPT_ALIASES.get(raw_dept.upper())
    urgency = _URGENCY_ALIASES.get(str(data.get("urgency", "")).strip().lower())
    reason = str(data.get("reason", "")).strip()

    if dept is None:
        raise TriageError(f"模型返回的部门不合法：{data.get('dept')}")
    if urgency is None:
        raise TriageError(f"模型返回的紧急度不合法：{data.get('urgency')}")
    if not reason:
        raise TriageError("模型未给出判断依据")
    return TriageResult(dept, urgency, shorten_reason(reason))


def shorten_reason(reason: str) -> str:
    """超长时优先在标点处截断，避免把词语切成半截（如"无紧急时间压"）。"""
    reason = reason.rstrip("。.，,；;")
    if len(reason) <= MAX_REASON_LEN:
        return reason
    head = reason[:MAX_REASON_LEN + 1]
    cut = max(head.rfind(p) for p in "，,；;。")
    # 标点太靠前会丢掉太多信息，此时退回硬截断
    if cut >= MAX_REASON_LEN // 2:
        return reason[:cut]
    return reason[:MAX_REASON_LEN]


@dataclass(frozen=True)
class Reasoning:
    """思维链增量片段（仅思考模式下产生）。"""
    delta: str


@dataclass(frozen=True)
class Retry:
    """本次尝试失败、即将重试；已推送的思维链应被丢弃。"""
    message: str


Event = Reasoning | Retry | TriageResult


def triage_stream(text: object, config: Config) -> Iterator[Event]:
    """流式分诊：依次产出 Reasoning 片段、可能的 Retry，最后产出 TriageResult。

    失败时抛出 TriageError。网络超时、连接失败、接口过载、模型偶发输出不合法会退避重试；
    HTTP 错误（如鉴权失败）不重试。
    """
    text = validate_input(text)
    if not config.api_key:
        raise TriageError("服务端未配置 OPENPANGU_API_KEY", status=500)

    last_error: _RetryableError | None = None
    for attempt in range(config.retries + 1):
        if attempt:
            yield Retry(str(last_error))
            time.sleep(config.retry_backoff * attempt)
        try:
            content = yield from _stream_model(text, config)
        except _RetryableError as e:
            last_error = e
            continue
        try:
            result = normalize(extract_json(content))
        except TriageError as e:
            # 兜底：模型偶发输出不合法时重试一次
            last_error = _RetryableError(f"{e}（模型原文：{content.strip()[:60]}）")
            continue
        yield result
        return
    raise TriageError(str(last_error))


def triage(text: object, config: Config) -> TriageResult:
    """非流式分诊：丢弃思维链，只返回最终结果。"""
    for event in triage_stream(text, config):
        if isinstance(event, TriageResult):
            return event
    raise AssertionError("triage_stream 结束时未产出结果")


def _stream_model(text: str, config: Config) -> Generator[Reasoning, None, str]:
    """以 SSE 流式调用模型：边收边产出思维链片段，返回完整的 content。"""
    payload = {
        "model": config.model,
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": "输入：" + text},
        ],
        "stream": True,
        "max_tokens": 1024,
        "temperature": 0.1,
        "top_p": 0.95,
        # 实测 thinking_budget 不能限制推理长度（128 与 512 都产生约 700 推理 token），
        # 只有 enable_thinking 能真正开关思考
        "enable_thinking": config.thinking,
    }
    req = urllib.request.Request(
        config.api_url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Authorization": "Bearer " + config.api_key, "Content-Type": "application/json"},
        method="POST",
    )
    parts: list[str] = []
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
                choices = json.loads(data)["choices"]
                if not choices:
                    continue  # 流末尾的用量统计块：choices 为空，只带 usage
                delta = choices[0]["delta"]
                if reasoning := delta.get("reasoning_content"):
                    yield Reasoning(reasoning)
                if content := delta.get("content"):
                    parts.append(content)
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", errors="replace")[:200]
        raise TriageError(f"模型接口返回 {e.code}：{detail}")
    except OSError as e:
        # 读超时抛出的是 TimeoutError 而非 URLError，两者的共同父类是 OSError
        raise _RetryableError(f"模型接口超时或无法连接，请稍后重试（{e}）") from e
    except (UnicodeDecodeError, json.JSONDecodeError, KeyError, IndexError, TypeError):
        raise TriageError("模型接口响应格式异常")

    # 网关故障时可能返回 200 + HTML 错误页，里面没有任何 SSE 数据行
    if not saw_data:
        raise TriageError("模型接口响应格式异常")
    content = "".join(parts)
    if '"dept"' not in content and _OVERLOAD_PATTERN.search(content):
        raise _RetryableError("模型服务繁忙（请求负载过高），请稍后重试")
    return content
