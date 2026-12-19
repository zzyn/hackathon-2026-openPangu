"""工单分诊命令行入口。

用法（需先设置 OPENPANGU_API_KEY）：
    uv run cli.py "我的电脑开不了机，下午要交报告"   # 单条分诊，输出 JSON
    uv run cli.py --batch                          # 批量评测内置用例，输出表格与准确率
    uv run cli.py --batch --repeat 3               # 每条跑 3 次，同时统计输出稳定性
    uv run cli.py --batch --thinking off           # 关闭模型思考模式进行对比（默认开启）
    uv run cli.py --batch --repeat 3 --save        # 同时把报告保存到 reports/ 目录
"""
import argparse
import dataclasses
import json
import statistics
import sys
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path
from typing import NamedTuple

from triage import Config, TriageError, TriageResult, triage


class Case(NamedTuple):
    text: str
    dept: str
    urgency: str


# 前两条为活动指定测试用例；其余覆盖全部部门，并包含部门边界样本（设备归属、入职开通账号）
TEST_CASES = [
    Case("我的电脑开不了机，下午要交报告", "IT", "高"),
    Case("想咨询年假怎么申请", "HR", "低"),
    Case("下午的面试，候选人没联系上", "HR", "高"),
    Case("上个月的差旅报销还没到账", "财务", "一般"),
    Case("会议室投影仪坏了，十分钟后开会", "IT", "高"),
    Case("工位的椅子坏了，方便时换一把", "行政", "低"),
    Case("公司附近有什么好吃的", "其他", "低"),
    Case("显示器一直闪屏，看久了眼睛疼", "IT", "一般"),
    Case("会议室的空调不制冷，明天才用", "行政", "低"),
    Case("新同事下周入职，电脑账号还没开通", "IT", "一般"),
]

Outcome = TriageResult | TriageError

# 评测报告默认保存在作品根目录的 reports/ 下（与 code/、docs/ 同级）
REPORTS_DIR = Path(__file__).resolve().parent.parent / "reports"


class Run(NamedTuple):
    outcome: Outcome
    elapsed: float


def run_one(text: str, config: Config) -> Run:
    start = time.monotonic()
    try:
        outcome: Outcome = triage(text, config)
    except TriageError as e:
        outcome = e
    return Run(outcome, time.monotonic() - start)


def _label(outcome: Outcome) -> str:
    if isinstance(outcome, TriageError):
        return "出错"
    return f"{outcome.dept}/{outcome.urgency}"


def run_batch(config: Config, repeat: int = 1, workers: int = 1, save_dir: Path | None = None) -> bool:
    """逐条评测并打印 Markdown 报告；所有运行全部命中返回 True。

    repeat > 1 时每条用例调用多次：「命中」统计与期望一致的次数，
    「稳定」表示多次输出的 dept/urgency 完全相同。
    save_dir 不为空时，同时把报告写入该目录下带时间戳的 .md 文件。
    """
    started = datetime.now()
    jobs = [(i, case) for i, case in enumerate(TEST_CASES) for _ in range(repeat)]
    with ThreadPoolExecutor(max_workers=workers) as pool:
        runs = list(pool.map(lambda job: run_one(job[1].text, config), jobs))

    by_case: dict[int, list[Run]] = {i: [] for i in range(len(TEST_CASES))}
    for (i, _), run in zip(jobs, runs):
        by_case[i].append(run)

    lines = [
        f"思考模式：{'开' if config.thinking else '关'}　每条运行：{repeat} 次",
        "",
        "| 输入 | 期望 | 输出 | 命中 | 稳定 | reason（首次） | 平均耗时 |",
        "|------|------|------|------|------|----------------|----------|",
    ]
    hits = stable = 0
    for i, case in enumerate(TEST_CASES):
        case_runs = by_case[i]
        expected = f"{case.dept}/{case.urgency}"
        labels = Counter(_label(r.outcome) for r in case_runs)
        case_hits = labels[expected]
        is_stable = len(labels) == 1
        hits += case_hits
        stable += is_stable
        first = case_runs[0].outcome
        reason = str(first) if isinstance(first, TriageError) else first.reason
        output = "、".join(f"{k}×{v}" if repeat > 1 else k for k, v in labels.most_common())
        avg = statistics.mean(r.elapsed for r in case_runs)
        lines.append(f"| {case.text} | {expected} | {output} | {case_hits}/{repeat} "
                     f"{'✅' if case_hits == repeat else '❌'} | {'✅' if is_stable else '⚠️'} | {reason} | {avg:.1f}s |")

    total = len(runs)
    times = [r.elapsed for r in runs]
    lines += ["", f"准确率：{hits}/{total}（{hits / total:.0%}）"]
    if repeat > 1:
        lines.append(f"稳定用例：{stable}/{len(TEST_CASES)}")
    lines.append(f"耗时：中位数 {statistics.median(times):.1f}s，最大 {max(times):.1f}s")

    errors = [(case.text, r.outcome) for (_, case), r in zip(jobs, runs) if isinstance(r.outcome, TriageError)]
    if errors:
        lines += ["", "失败明细：", ""]
        lines += [f"- {text}：{err}" for text, err in errors]

    body = "\n".join(lines)
    print(body)
    if save_dir is not None:
        path = save_report(save_dir, body, config, repeat, workers, started)
        print(f"\n报告已保存：{path}")
    return hits == total


def save_report(save_dir: Path, body: str, config: Config, repeat: int, workers: int, started: datetime) -> Path:
    save_dir.mkdir(parents=True, exist_ok=True)
    mode = "thinking-on" if config.thinking else "thinking-off"
    path = save_dir / f"{started:%Y%m%d-%H%M%S}-eval-{mode}-x{repeat}.md"
    header = "\n".join([
        f"# 评测报告 {started:%Y-%m-%d %H:%M:%S}",
        "",
        "| 项目 | 值 |",
        "|------|----|",
        f"| 模型 | {config.model} |",
        f"| 思考模式 | {'开' if config.thinking else '关'} |",
        f"| 每条运行次数 | {repeat} |",
        f"| 并发数 | {workers} |",
        f"| 用例数 | {len(TEST_CASES)} |",
        f"| 生成命令 | `uv run cli.py --batch --repeat {repeat} --thinking {'on' if config.thinking else 'off'} --save` |",
        "",
        "## 结果",
        "",
    ])
    path.write_text(header + body + "\n", encoding="utf-8")
    return path


def main():
    parser = argparse.ArgumentParser(description="工单智能分诊（命令行）")
    parser.add_argument("text", nargs="?", help="问题描述（≤ 50 字）")
    parser.add_argument("--batch", action="store_true", help="批量评测内置用例")
    parser.add_argument("--repeat", type=int, default=1, help="批量评测时每条用例的运行次数")
    parser.add_argument("--workers", type=int, default=1,
                        help="批量评测的并发请求数（接口有限流，并发过高会触发「负载过高」）")
    parser.add_argument("--thinking", choices=["on", "off"], help="覆盖 OPENPANGU_THINKING 配置")
    parser.add_argument("--save", action="store_true", help=f"批量评测时把报告保存到 {REPORTS_DIR.name}/ 目录")
    args = parser.parse_args()

    config = Config.from_env()
    if args.thinking:
        config = dataclasses.replace(config, thinking=args.thinking == "on")

    if args.batch:
        save_dir = REPORTS_DIR if args.save else None
        sys.exit(0 if run_batch(config, max(1, args.repeat), max(1, args.workers), save_dir) else 1)
    if not args.text:
        parser.error("请提供问题描述，或使用 --batch")

    run = run_one(args.text, config)
    if isinstance(run.outcome, TriageError):
        print(json.dumps({"error": str(run.outcome)}, ensure_ascii=False))
        sys.exit(1)
    print(json.dumps(run.outcome.to_dict(), ensure_ascii=False))


if __name__ == "__main__":
    main()
