"""命令行：单条规划 / 批量评测。

    uv run cli.py "明天带爸妈在北京玩一天，我妈腿脚不好"          # openPangu 编排（需 OPENPANGU_API_KEY）
    uv run cli.py --offline "下周一从上海去杭州一日游"             # 离线规则编排
    uv run cli.py --batch --offline --save                         # 批量评测并把报告写入 ../reports/
"""
import argparse
import dataclasses
import datetime as dt
import sys
from pathlib import Path

from agent import AgentError, Config, Content, Final, Reasoning, Retry, ToolCall, ToolResult, plan_offline, plan_stream
from cases import TEST_CASES, Case
from db import Repo
from tools import MODE_CN

BASE_DATE = dt.date(2026, 11, 14)
REPORT_DIR = Path(__file__).resolve().parent.parent / "reports"


def run(text: str, config: Config, repo: Repo, offline: bool, today: dt.date, verbose: bool) -> Final:
    events = plan_offline(text, repo, today=today, save=False) if offline else \
        plan_stream(text, config, repo, today=today, save=False)
    for ev in events:
        if not verbose:
            if isinstance(ev, Final):
                return ev
            continue
        match ev:
            case ToolCall(name, args):
                print(f"  → {name}({args})", file=sys.stderr)
            case ToolResult(name, result):
                print(f"  ← {name}: {'error ' + result['error'] if 'error' in result else 'ok'}", file=sys.stderr)
            case Reasoning(delta) | Content(delta):
                print(delta, end="", file=sys.stderr, flush=True)
            case Retry(msg):
                print(f"  ↻ {msg}", file=sys.stderr)
            case Final():
                return ev
    raise AgentError("未产生结果")


def render_timeline(plan: dict) -> str:
    out = [f"# {plan['title']}"]
    for d in plan["days"]:
        w = d["weather"]
        out.append(f"\n## 第 {d['index']} 天 {d['date']} {d['weekday']}"
                   + (f" · {w['condition']} {w['temp_min']}~{w['temp_max']}℃" if w else ""))
        for x in d["items"]:
            if x["type"] == "stop":
                flags = " ".join(("✅" if f["ok"] else "❌") + f["label"] for f in x["need_flags"])
                out.append(f"- {x['start']}–{x['end']} **{x['name']}** 排队 {x['queue_min']} 分 · 门票 {x['ticket']['formula']}"
                           f" · 强度 {x['walking']['intensity']}/3 {flags}")
                out += [f"  - {w}" for w in x["warnings"]]
            elif x["type"] == "travel":
                out.append(f"- {x['depart']}–{x['arrive']} {MODE_CN[x['mode']]} {x['from']} → {x['to']}（{x['minutes']} 分）")
            elif x["type"] == "intercity":
                out.append(f"- {x['depart']}–{x['arrive']} {x['mode']} {x['code']} {x['from']} → {x['to']}（{x['formula']}）")
            elif x["type"] == "meal":
                out.append(f"- {x['start']}–{x['end']} {x['label']} · {x['name']}")
            elif x["type"] == "rest":
                out.append(f"- {x['start']}–{x['end']} 休息 · {x['reason']}")
            elif x["type"] == "wait":
                out.append(f"- {x['start']}–{x['end']} {x['reason']}")
    if plan["hotel"]:
        out.append(f"\n住宿：{plan['hotel']['name']} {plan['hotel']['formula']}")
    out.append("费用合计：" + "，".join(f"{v:g} {c}" for c, v in plan["cost"]["totals"].items()))
    if plan["warnings"] or plan["notes"]:
        out.append("\n出行提醒：")
        out += [f"- ⚠️ {w}" for w in plan["warnings"]] + [f"- {n}" for n in plan["notes"]]
    return "\n".join(out)


def check(case: Case, final: Final) -> dict[str, tuple[bool, str]]:
    req, plan = final.request or {}, final.plan
    res: dict[str, tuple[bool, str]] = {}
    search_case = case.expect.get("intent") == "search"
    if search_case and not req and "find_places" in final.tool_calls:
        res["解析"] = (True, "模型直接按条件检索（未调用 parse_request）")
    else:
        bad = [f"{k}={req.get(k)!r}" for k, v in case.expect.items() if req.get(k) != v]
        res["解析"] = (not bad, "；".join(bad) or "全部字段符合")
    need_tools = (("find_places",) if search_case else ("parse_request", "find_places") if "asks_city" in case.checks
                  else ("parse_request", "plan_itinerary"))
    chain = [n for n in need_tools if n not in final.tool_calls]
    res["工具链"] = (not chain, "缺少 " + "、".join(chain) if chain else " → ".join(final.tool_calls))
    if case.checks:
        ok, msg = check_behaviors(case, final)
        res["行为"] = (ok, msg)
    if case.expect.get("intent") == "search" or "asks_city" in case.checks:
        au = final.audit
        res["数字溯源"] = (au["ok"], f"{au['verified']}/{au['checked']} 个数字有出处"
                           + (f"；无出处：{'、'.join(au['unverified'])}" if au["unverified"] else ""))
        return res
    if plan is None:
        res["行程"] = (False, "未生成行程")
        return res
    stops = [x for d in plan["days"] for x in d["items"] if x["type"] == "stop"]
    hit = [x["name"] for x in stops if x["poi_id"] in case.forbid_pois]
    res["约束"] = (not hit, "不应出现：" + "、".join(hit) if hit else f"{len(stops)} 站均满足闭馆/需求约束")
    marked = {c["need"] for c in plan["needs_coverage"]}
    miss = [n for n in case.must_need if n not in marked]
    res["需求标注"] = (not miss, "未标注 " + "、".join(miss) if miss else
                       "；".join(f"{c['label']} {c['covered']}/{c['total']}" for c in plan["needs_coverage"]) or "无特殊需求")
    pc = final.audit.get("plan_checks") or {}
    res["数据库回查"] = (pc.get("ok", False), f"{pc.get('passed')}/{pc.get('checks')}"
                         + ("；" + "；".join(pc["failures"]) if pc.get("failures") else ""))
    au = final.audit
    res["数字溯源"] = (au["ok"], f"{au['verified']}/{au['checked']} 个数字有出处"
                       + (f"；无出处：{'、'.join(au['unverified'])}" if au["unverified"] else ""))
    return res


def check_behaviors(case: Case, final: Final) -> tuple[bool, str]:
    """压力用例的行为检查：逐项给出通过/失败说明。"""
    from planner import to_min
    plan, req = final.plan, final.request or {}
    items = [x for d in plan["days"] for x in d["items"]] if plan else []
    text = "\n".join((plan or {}).get("warnings", []) + (plan or {}).get("notes", []) + [final.answer])
    out = []
    for c in case.checks:
        if c == "hotel_by":
            back = next((x for x in items if x["type"] == "rest" and "取行李" in x["reason"]), None)
            ok = back is not None and to_min(back["start"]) <= to_min(req["hotel_by"])
            out.append((ok, f"{back['start'] if back else '未'}回酒店（要求 {req.get('hotel_by')} 前）"))
        elif c == "depart":
            dep = next((x for x in items if x["type"] == "depart"), None)
            arrive = next((x["arrive"] for x in reversed(items) if x["type"] == "travel"), None)
            ok = dep is not None and arrive is not None and to_min(arrive) <= to_min(dep["time"]) - 30
            out.append((ok, f"{arrive} 到站，{dep['time'] if dep else '?'} 出发"))
        elif c == "local_lunch":
            meal = next((x for x in items if x["type"] == "meal" and x["label"] == "午餐"), None)
            ok = bool(meal and meal.get("local"))
            out.append((ok, f"午餐 {meal['name'] if meal else '无'}{'（当地特色）' if ok else ''}"))
        elif c == "hotel":
            out.append((bool(plan and plan["hotel"]), f"住宿 {plan['hotel']['name'] if plan and plan['hotel'] else '未安排'}"))
        elif c == "lunch_at":
            meal = next((x for x in items if x["type"] == "meal" and x["label"] == "午餐"), None)
            ok = bool(meal and meal["start"] == req["lunch_at"])
            out.append((ok, f"午餐 {meal['start'] if meal else '无'}（要求 {req.get('lunch_at')}）"))
        elif c == "nap":
            ok = any(x["type"] == "rest" and "午睡" in x["reason"] for x in items)
            out.append((ok, "安排婴儿午睡" if ok else "未安排午睡"))
        elif c == "claim_corrected":
            ok = "与数据库不一致" in text
            out.append((ok, "指出闭馆时间与数据库不一致" if ok else "未指出用户说法有误"))
        elif c == "pref_refused":
            ok = "无法按要求" in text
            out.append((ok, "明确拒绝不可行的时间" if ok else "未拒绝不可行的时间"))
        elif c == "excluded_explained":
            ok = "不符合平缓路线" in text
            out.append((ok, "说明了移出原因" if ok else "未说明移出原因"))
        elif c == "rain_note":
            ok = "可能下雨" in text
            out.append((ok, "回应了下雨预期" if ok else "未回应下雨预期"))
        elif c == "search_easy":
            ok = "find_places" in final.tool_calls and "距离" in final.answer and "高（3/3）" not in final.answer
            out.append((ok, "找了地点、说明局限且未推荐高强度地点" if ok else "未找地点 / 未说明局限 / 推荐了高强度地点"))
        elif c == "asks_city":
            ok = final.plan is None and "城市" in final.answer
            out.append((ok, "缺城市时追问" if ok else "未追问城市"))
        elif c == "search_honest":
            ok = ("距离" in final.answer and ("无法" in final.answer or "没有" in final.answer)) and final.plan is None
            out.append((ok, "说明 AED 距离无法核实" if ok else "未说明数据局限"))
    return all(ok for ok, _ in out), "；".join(("✓" if ok else "✗") + m for ok, m in out)


def batch(config: Config, repo: Repo, offline: bool, save: bool) -> int:
    mode = "离线规则编排" if offline else f"openPangu 编排（{config.model}，思考{'开' if config.thinking else '关'}）"
    lines = [f"# AutoPlan 批量评测 · {mode}", "", f"- 基准日期：{BASE_DATE}（周六）",
             f"- 生成时间：{dt.datetime.now():%Y-%m-%d %H:%M:%S}", ""]
    passed = 0
    for i, case in enumerate(TEST_CASES, 1):
        print(f"[{i}/{len(TEST_CASES)}] {case.text}", file=sys.stderr)
        lines.append(f"## {i}. {case.text}\n\n_{case.label}_\n")
        try:
            final = run(case.text, config, repo, offline, BASE_DATE, verbose=False)
        except AgentError as e:
            lines.append(f"❌ 失败：{e}\n")
            continue
        res = check(case, final)
        ok = all(v for v, _ in res.values())
        passed += ok
        lines += [f"| 检查项 | 结果 | 说明 |", "|---|---|---|"]
        lines += [f"| {k} | {'✅' if v else '❌'} | {msg} |" for k, (v, msg) in res.items()]
        lines += ["", "<details><summary>行程与讲解</summary>", "", render_timeline(final.plan) if final.plan else "",
                  "", final.answer, "", "</details>", ""]
        print(f"    {'✅' if ok else '❌'} " + "  ".join(f"{k}{'✓' if v else '✗'}" for k, (v, _) in res.items()),
              file=sys.stderr)
    summary = f"**通过 {passed}/{len(TEST_CASES)}**"
    lines.insert(4, summary)
    report = "\n".join(lines)
    print(summary, file=sys.stderr)
    if save:
        REPORT_DIR.mkdir(exist_ok=True)
        path = REPORT_DIR / f"{dt.datetime.now():%Y%m%d-%H%M%S}-eval-{'offline' if offline else 'agent'}.md"
        path.write_text(report, encoding="utf-8")
        print(f"报告已保存：{path}", file=sys.stderr)
    else:
        print(report)
    return 0 if passed == len(TEST_CASES) else 1


def main():
    parser = argparse.ArgumentParser(description="AutoPlan 命令行")
    parser.add_argument("text", nargs="?")
    parser.add_argument("--offline", action="store_true", help="离线规则编排，不调用模型")
    parser.add_argument("--batch", action="store_true", help="批量评测 cases.py 中的用例")
    parser.add_argument("--save", action="store_true", help="评测报告写入 reports/")
    parser.add_argument("--thinking", choices=["on", "off"])
    args = parser.parse_args()

    config = Config.from_env()
    if args.thinking:
        config = dataclasses.replace(config, thinking=args.thinking == "on")
    repo = Repo()
    if args.batch:
        sys.exit(batch(config, repo, args.offline, args.save))
    if not args.text:
        parser.print_help()
        return
    try:
        final = run(args.text, config, repo, args.offline, BASE_DATE, verbose=True)
    except AgentError as e:
        print(f"规划失败：{e}", file=sys.stderr)
        sys.exit(1)
    print()
    if final.plan:
        print(render_timeline(final.plan))
    print("\n" + final.answer)
    au = final.audit
    print(f"\n[数字溯源] {au['verified']}/{au['checked']} 有出处" + (f"，无出处：{au['unverified']}" if au["unverified"] else ""))


if __name__ == "__main__":
    main()
