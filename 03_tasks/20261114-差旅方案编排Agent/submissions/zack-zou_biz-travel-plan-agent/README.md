# 差旅方案编排 Agent（Travel Plan Agent）

## 📝 作品信息

- **作品名称**：差旅方案编排 Agent
- **作者**：@Zack_Zou
- **所属活动**：openPangu 造物工坊 · 实训营任务 2（2026-11-14）
- **使用模型**：openPangu-2.0-Flash

## 💡 作品简介

用户用一句话描述出差需求（如「下周三从北京去深圳见客户，两天，预算5000」）。openPangu-2.0-Flash 在**一轮对话**内通过 function calling 自主调用工具，完成「解析需求 → 查航班 → 查酒店 → 算预算 → 输出方案」，给出一个符合预算的推荐方案。如果预算内没有可行组合，会明确提示超标金额并给出调整建议。页面实时展示每一步工具调用和模型的思维链。

## 🔧 工具（Agent 可调用的接口）

| 工具 | 参数 | 返回 |
|------|------|------|
| `parse_trip(text)` | 用户原话 | 出发地、目的地、出发/返程日期（YYYY-MM-DD）、天数、晚数、预算、事由、注意事项 |
| `search_flight(city, date, origin)` | 到达城市、日期、出发城市 | 航班列表（航班号、航司、起降时间、含机建价格、余票） |
| `search_hotel(city, checkin, nights)` | 城市、入住日、晚数 | 酒店列表（ID、名称、档次、评分、商圈、每晚价格） |
| `calc_budget(outbound_flight_no, return_flight_no, hotel_id, nights, budget)` | 所选航班号、酒店 ID、晚数、预算 | 机票 + 酒店 × 晚数 的总价、是否超预算、结余/超出金额、核算公式 |

- `search_flight` / `search_hotel` 与题目给定的签名一致。`search_flight` 多加了一个 `origin` 参数，因为不传出发城市就分不清去程和返程。
- **航班与酒店数据是确定性模拟数据**：按航程距离估算票价，体现周末溢价、早晚班折扣、一线城市酒店更贵等规律，同样的输入总是返回同样的结果。在 GitHub 上调研过的真实接口及没有直接接入的原因，见 [docs/api-research.md](docs/api-research.md)。
- `calc_budget` 只接受航班号和酒店 ID，价格从本次会话真正查到的结果里取，**模型无法编造价格**。

## 🏗️ 技术方案

```
浏览器 static/index.html ──POST /api/plan/stream──▶ server.py（持有 API Key，SSE 推送）
                                                     │
                                                     ▼
                       agent.py  plan_stream()：一轮对话内的工具调用循环
                         │  ① 带 tools 流式调用 openPangu-2.0-Flash
                         │  ② 收到 tool_calls → tools.Session 执行 → 把结果作为 tool 消息回填
                         │  ③ 重复直到模型给出最终方案（最多 10 个回合）
                         ▼
          tools.py ── parse_trip → trip_parser.py（规则计算相对日期）
                   ── search_flight / search_hotel → travel_data.py（模拟数据源）
                   ── calc_budget（按 ID 取价，核算总价）
```

关键设计：

1. **日期不交给模型推算**：「下周三」「这周末」「下个月 2 号」由 `trip_parser.py` 按规则换算成具体日期，模型只照抄 `parse_trip` 的结果。大模型推算星期几容易出错，这样做也保证结果可复现。
2. **天数与晚数**：N 天 = N−1 晚（两天 = 1 晚，三天 = 2 晚，四天 = 3 晚），「住一晚」= 2 天行程。返程日期 = 出发日 + 晚数。
3. **价格防幻觉**：最终方案的结构化数据（航班、酒店、总价）以最后一次 `calc_budget` 的结果为准。如果模型没核算预算就直接作答，系统会要求它补算一次。
4. **选择策略**（写在系统提示词里，离线模式用同样的规则）：去程避开 07:00 前和 21:00 后的航班；返程选最后一天 14:00~21:00 起飞的航班；酒店在经济型/舒适型/高档型中选剩余预算能负担、评分最高的。预算内无解时选全局最便宜的组合，并提示超标。
5. **场景提示**：出发日为今天或明天时提示「时间紧，直接查当日航班，尽快出票」；周末出行提示溢价；两地距离不到 300 km 时建议高铁。
6. **兼容与容错**（沿用工单分诊台作品的实测经验）：
   - 流式拼接分片到达的 `tool_calls`。
   - 模型如果把工具调用写在正文里（`<tool_call>{"name":…,"arguments":…}</tool_call>`），同样能识别。
   - 工具参数错误时把错误信息作为工具结果回填，让模型自行修正。
   - 超时、连接失败、接口过载（该接口过载时返回 HTTP 200 加「负载过高」正文）都会退避重试。
7. **离线规则模式**：不调用模型，按同样的工具顺序编排，用于没有 API Key 时体验，也作为评测对照基准。页面和接口都会**明确标注**当前是「离线规则编排」还是「openPangu 编排」，不会在模型失败时偷偷切换到规则结果。

## 📁 目录结构

```
zack-zou_biz-travel-plan-agent/
├── README.md
├── docs/
│   ├── requirements.md     # 需求说明（含 5 条测试用例）
│   ├── architecture.md     # 架构设计
│   ├── api-research.md     # 航班/酒店 API 调研
│   ├── tasks.md            # 任务列表
│   └── issues.md           # 当前问题
├── reports/                # 评测报告（cli.py --batch --save 生成）
├── code/
│   ├── agent.py            # Agent 核心：提示词、流式模型调用、工具调用循环、离线编排
│   ├── tools.py            # 工具实现与 JSON Schema、预算核算、参考方案
│   ├── trip_parser.py      # 一句话需求解析（城市、相对日期、天数/晚数、预算、事由）
│   ├── travel_data.py      # 航班/酒店查询接口（模拟数据源）
│   ├── cases.py            # 题目给定的 5 条测试用例及期望
│   ├── server.py           # Web 服务：/api/meta、/api/plan/stream（SSE）
│   ├── cli.py              # 命令行：单条规划 / 批量评测
│   ├── static/index.html   # 前端页面（Cloudflare 版共用）
│   ├── tests/test_agent.py # 离线单元测试（mock 模型 SSE）
│   ├── pyproject.toml      # uv 项目配置（Python >= 3.12，无第三方依赖）
│   └── .python-version
└── cloudflare/             # Cloudflare Workers 部署版（见「☁️ Cloudflare 部署」）
    ├── src/agent.ts        # 编排循环、提示词、离线编排（对应 agent.py）
    ├── src/tools.ts        # 工具、Schema、预算核算、参考方案（对应 tools.py）
    ├── src/trip-parser.ts  # 需求解析（对应 trip_parser.py）
    ├── src/travel-data.ts  # 模拟航班 / 酒店数据（对应 travel_data.py）
    ├── src/pyrandom.ts     # 复刻 Python random（MT19937）与 md5，保证模拟数据逐条一致
    ├── src/index.ts        # Worker 入口：接口、Workers AI 流式 function calling、SSE、限流
    ├── test/               # 与 Python 版逐项比对 + 编排循环测试（假模型，不调用真实接口）
    ├── scripts/gen_parity_fixtures.py  # 用 Python 版生成比对用的标准答案
    └── cloudflare.config.ts            # Worker 名称、Workers AI / 限流绑定、模型配置
```

## 🚀 运行指南

**环境**：Python >= 3.12，用 [uv](https://docs.astral.sh/uv/) 管理，没有第三方依赖。

```bash
cd code
export OPENPANGU_API_KEY=你的密钥        # 在 https://gitcode.com/dashboard/api-key 创建
uv run server.py                          # http://127.0.0.1:8000
```

浏览器打开 http://127.0.0.1:8000 ，点击示例或输入需求后点「生成方案」。也可以用 `http://127.0.0.1:8000/?q=需求` 直接发起规划。没有配置 Key 时，页面只能使用离线规则模式。

命令行：

```bash
uv run cli.py "下周三从北京去深圳见客户，两天，预算5000"   # 调用 openPangu 规划，过程打印到 stderr
uv run cli.py --offline "明天 从北京去上海开会，住一晚，预算2500"
uv run cli.py --batch                     # 用 openPangu 评测 5 条用例（以 2026-11-14 为“今天”）
uv run cli.py --batch --offline --save    # 离线基准评测，报告存入 reports/
uv run cli.py --batch --thinking off      # 关闭思考模式对比
```

可选环境变量：`OPENPANGU_THINKING`（默认 `on`）、`OPENPANGU_MODEL`（默认 `openPangu-2.0-Flash`）、`OPENPANGU_API_URL`。

单元测试（不调用真实接口）：

```bash
cd code && uv run python -m unittest discover tests     # 29 个用例
```

## ☁️ Cloudflare 部署

`cloudflare/` 是部署到 Cloudflare Workers 免费版的版本，在线地址：https://travel-plan-agent.zzyn125.workers.dev

- **模型**：Workers 免费版用不了 openPangu，这里换成 Workers AI 的 `@cf/zai-org/glm-4.7-flash`。它在免费版可用，支持 function calling，用中文思考，单价最低。不需要另配 API Key。
- **逻辑与 Python 版一致**：4 个工具、提示词、编排循环、离线规则编排都按 Python 版逐个模块移植。模拟数据用 TS 复刻了 Python 的 `random`（MT19937）和 md5 种子，同样的城市和日期得到同样的航班号与价格。`test/parity.test.ts` 会和 Python 版生成的标准答案逐项比对，包括 84 组航班、120 组酒店、60 条需求解析，以及 5 条用例的参考方案和离线方案全文。
- **接口与页面不变**：`/api/meta`、`/api/plan/stream` 与 Python 版一致，页面直接复用 `code/static/index.html`。请求可额外带 `"today": "YYYY-MM-DD"` 固定基准日期，便于复现评测。
- **额度保护**：一次规划会多轮调用模型，比分诊台更耗额度，每个 IP 每分钟限 5 次。免费额度（每天 10,000 Neurons，与同账号下的分诊台共用）用完后接口会提示改用「离线规则模式」，不会产生费用。

```bash
cd cloudflare
npm install
npm test                    # 22 个离线测试（含与 Python 版逐项比对）
npm run check               # 格式、lint、类型检查
cf dev                      # 本地运行（会调用远程 Workers AI，消耗当日额度）
cf deploy                   # 部署
```

Python 版的模拟数据或解析规则有改动时，先重新生成标准答案：`cd code && uv run python ../cloudflare/scripts/gen_parity_fixtures.py`。

**实测**（2026-12-19，线上部署，GLM-4.7-Flash，思考模式开启，以 2026-11-14 为“今天”）：5 条用例 **5/5 通过**，解析、工具链、晚数、预算、提示各项检查全部正确，单次 12~65 秒（中位数 56 秒）。用例 5 预算内无解，模型多次尝试更便宜的组合后正确提示超标。

## 🧪 测试结果

批量评测对每条用例自动检查以下几项：
- **解析**：出发地、目的地、出发日、晚数、预算是否正确
- **工具链**：是否查了去程和返程航班、酒店，并核算了预算
- **晚数**：方案的住宿晚数是否正确
- **预算**：参考方案能在预算内时，方案也必须在预算内；参考方案也超预算时，必须明确提示超标
- **提示**：用例 2 须提示「时间紧」，用例 5 须提示「周末」

**离线规则编排**（`uv run cli.py --batch --offline`，基准日 2026-11-14 周六）：5/5 通过，报告见 [reports/](reports/)。

| # | 输入 | 期望行为 | 解析结果 | 方案 |
|---|------|----------|----------|------|
| 1 | 下周三从北京去深圳见客户，两天，预算5000 | 查航班 → 查酒店 → 算总价 → 不超 5000 | 11-18 出发，1 晚 | ¥3350，预算内 ✅ |
| 2 | 明天 从北京去上海开会，住一晚，预算2500 | 时间紧，需查次日航班 | 11-15 出发，1 晚，提示时间紧 | ¥2090，07:05 早班机 ✅ |
| 3 | 周五 大连去北京，三天，预算5000 | 三天 = 2 晚酒店 | 11-20 出发，2 晚 | ¥3430 ✅ |
| 4 | 下个月 2 号深圳去广州参加展会，四天，预算8000 | 四天 = 3 晚酒店 | 12-02 出发，3 晚，建议高铁 | ¥2350 ✅ |
| 5 | 这周末 从重庆去成都探望某公司，两天，预算1000 | 周末航班价高，需提示是否超标 | 11-14 出发，1 晚，周末 | ¥1250，**超标 ¥250** ⚠️ ✅ |

**openPangu 编排**：开发环境中没有 API Key，**尚未用真实接口跑过评测**。模型调用链路已用 mock 接口按 OpenAI 兼容的流式 `tool_calls` 格式做了单元测试。配置 Key 后运行 `uv run cli.py --batch --save` 即可得到实测报告，详见 [docs/issues.md](docs/issues.md)。

## 📚 文档

- [需求说明](docs/requirements.md)
- [架构设计](docs/architecture.md)
- [航班/酒店 API 调研](docs/api-research.md)
- [任务列表](docs/tasks.md)
- [当前问题](docs/issues.md)

## 📄 许可证

本项目采用 [木兰宽松许可证，第2版（Mulan PSL v2）](../../../../LICENSE)。
