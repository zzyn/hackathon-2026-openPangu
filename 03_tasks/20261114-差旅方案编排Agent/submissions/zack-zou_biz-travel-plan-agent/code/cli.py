"""差旅方案编排 Agent 命令行入口。

用法：
    uv run cli.py "下周三从北京去深圳见客户，两天，预算5000"   # 单条规划（需 OPENPANGU_API_KEY）
    uv run cli.py --offline "..."                            # 离线规则编排，不调用模型
    uv run cli.py --batch                                     # 评测题目给定的 5 条用例
    uv run cli.py --batch --offline                           # 离线模式跑同样的评测（对照基准）
    uv run cli.py --batch --thinking off --save               # 关闭思考模式，并把报告保存到 reports/
"""
import argparse
import dataclasses
import datetime as dt
import sys
import time
from pathlib import Path
from typing import NamedTuple

from agent import AgentError, Config, Final, Reasoning, Retry, ToolCall, ToolResult, plan_offline, plan_stream
from cases import EVENT_DAY, TEST_CASES, Case
from tools import recommend
from trip_parser import parse_trip_request

REPORTS_DIR = Path(__file__).resolve().parent.parent / "reports"


def run_events(text: str, config: Config, offline: bool, today: dt.date, verbose: bool):
    events = plan_offline(text, today) if offline else plan_stream(text, config, today)
    for event in events:
        if not verbose:
            if isinstance(event, Final):
                return event
            continue
        match event:
            case Reasoning():
                pass  # 命令行不展示思维链，避免刷屏
            case Retry(message):
                print(f"  ↻ 重试：{message}", file=sys.stderr)
            case ToolCall(name, arguments):
                print(f"  → {name}({', '.join(f'{k}={v}' for k, v in arguments.items())})", file=sys.stderr)
            case ToolResult(name, result):
                print(f"  ← {_summarize(result)}", file=sys.stderr)
            case Final():
                return event
    raise AgentError("未产出结果")


def _summarize(result: dict) -> str:
    if "error" in result:
        return "错误：" + result["error"]
    if "flights" in result:
        cheapest = result["flights"][0]
        return f"{result['count']} 个航班，最低 ¥{cheapest['price']}（{cheapest['flight_no']} {cheapest['depart_time']}）"
    if "hotels" in result:
        return f"{result['count']} 家酒店，¥{result['hotels'][0]['price_per_night']} 起/晚"
    if "formula" in result:
        return result["formula"]
    if "raw_text" in result:
        return (f"{result['origin']}→{result['destination']} {result['depart_date']}~{result['return_date']} "
                f"{result['nights']} 晚 预算 {result['budget']}")
    return str(result)[:80]


# ---------------------------------------------------------------- 评测

class Check(NamedTuple):
    name: str
    ok: bool
    detail: str


def evaluate(case: Case, final: Final, today: dt.date) -> list[Check]:
    """可自动判定的检查项：解析、工具链、晚数、预算判断、关键提示。"""
    checks = []
    trip = final.trip or {}
    expected_date = case.depart_date if today == EVENT_DAY else parse_trip_request(case.text, today).depart_date
    parsed = (trip.get("origin"), trip.get("destination"), trip.get("depart_date"), trip.get("nights"), trip.get("budget"))
    want = (case.origin, case.destination, expected_date, case.nights, case.budget)
    checks.append(Check("解析", parsed == want, f"{parsed}" if parsed != want else ""))

    calls = final.tool_calls
    chain_ok = calls.count("search_flight") >= 2 and "search_hotel" in calls and "calc_budget" in calls
    checks.append(Check("工具链", chain_ok, "→".join(calls)))

    plan = final.plan
    checks.append(Check("晚数", bool(plan) and plan["nights"] == case.nights,
                        f"方案 {plan['nights'] if plan else '无'} 晚"))

    if plan:
        ref = recommend(parse_trip_request(case.text, today))
        feasible = ref["within_budget"]
        if feasible:
            ok, detail = plan["within_budget"], f"¥{plan['total']} / ¥{case.budget:g}"
        else:  # 预算内无解：必须给出超标提示
            ok = not plan["within_budget"] and "超" in final.answer
            detail = f"¥{plan['total']} 超 ¥{plan['over_amount']:g}"
        checks.append(Check("预算", ok, detail))
    else:
        checks.append(Check("预算", False, "未调用 calc_budget"))

    if case.note_keyword:
        checks.append(Check("提示", case.note_keyword in final.answer, f"应提示「{case.note_keyword}」"))
    return checks


def run_batch(config: Config, offline: bool, today: dt.date, save: bool) -> bool:
    started = dt.datetime.now()
    rows, passed, elapsed_all = [], 0, []
    for i, case in enumerate(TEST_CASES, 1):
        print(f"[{i}/{len(TEST_CASES)}] {case.text}", file=sys.stderr)
        start = time.monotonic()
        try:
            final = run_events(case.text, config, offline, today, verbose=True)
            checks = evaluate(case, final, today)
            total = f"¥{final.plan['total']}" if final.plan else "-"
        except AgentError as e:
            checks, total = [Check("运行", False, str(e))], "-"
        elapsed = time.monotonic() - start
        elapsed_all.append(elapsed)
        ok = all(c.ok for c in checks)
        passed += ok
        marks = " ".join(f"{c.name}{'✅' if c.ok else '❌'}" for c in checks)
        failures = "；".join(f"{c.name}：{c.detail}" for c in checks if not c.ok and c.detail)
        rows.append(f"| {i} | {case.text} | {case.expect} | {total} | {marks} | {elapsed:.1f}s | {failures} |")

    mode = "离线规则编排" if offline else f"{config.model}（思考{'开' if config.thinking else '关'}）"
    report = "\n".join([
        f"# 评测报告 {started:%Y-%m-%d %H:%M:%S}",
        "",
        f"- 模式：{mode}",
        f"- 基准日期（今天）：{today}",
        f"- 通过：{passed}/{len(TEST_CASES)}",
        f"- 耗时中位数：{sorted(elapsed_all)[len(elapsed_all) // 2]:.1f}s",
        "",
        "| # | 输入 | 期望行为 | 方案总价 | 检查项 | 耗时 | 失败原因 |",
        "|---|------|----------|----------|--------|------|----------|",
        *rows,
    ])
    print(report)
    if save:
        REPORTS_DIR.mkdir(exist_ok=True)
        suffix = "offline" if offline else f"thinking-{'on' if config.thinking else 'off'}"
        path = REPORTS_DIR / f"{started:%Y%m%d-%H%M%S}-eval-{suffix}.md"
        path.write_text(report + "\n", encoding="utf-8")
        print(f"\n报告已保存：{path}", file=sys.stderr)
    return passed == len(TEST_CASES)


def main():
    parser = argparse.ArgumentParser(description="差旅方案编排 Agent")
    parser.add_argument("text", nargs="?", help="一句话差旅需求")
    parser.add_argument("--batch", action="store_true", help="评测题目给定的 5 条用例")
    parser.add_argument("--offline", action="store_true", help="离线规则编排，不调用模型")
    parser.add_argument("--thinking", choices=("on", "off"), help="覆盖思考模式（默认读 OPENPANGU_THINKING，未设置为 on）")
    parser.add_argument("--today", type=dt.date.fromisoformat,
                        help="指定“今天”（YYYY-MM-DD）；单条默认系统日期，--batch 默认活动日 2026-11-14")
    parser.add_argument("--save", action="store_true", help="把评测报告保存到 reports/")
    args = parser.parse_args()

    config = Config.from_env()
    if args.thinking:
        config = dataclasses.replace(config, thinking=args.thinking == "on")
    if not args.offline and not config.api_key:
        parser.error("未设置 OPENPANGU_API_KEY；可加 --offline 使用离线规则编排")

    if args.batch:
        sys.exit(0 if run_batch(config, args.offline, args.today or EVENT_DAY, args.save) else 1)
    if not args.text:
        parser.error("请提供需求文本，或使用 --batch")
    try:
        final = run_events(args.text, config, args.offline, args.today or dt.date.today(), verbose=True)
    except AgentError as e:
        print(f"规划失败：{e}", file=sys.stderr)
        sys.exit(1)
    print(final.answer)


if __name__ == "__main__":
    main()
