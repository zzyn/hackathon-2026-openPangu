# 工单智能分诊台（Smart Ticket Triage Agent）

## 📝 作品信息

- **作品名称**：工单智能分诊台
- **作者**：@Zack_Zou
- **所属活动**：openPangu 造物工坊 · 实训营第一轮（2026-11-14）
- **使用模型**：openPangu-2.0-Flash

## 💡 作品简介

员工用一句自然语言（≤ 50 字）描述遇到的问题，系统调用 openPangu-2.0-Flash 判断问题该交给哪个部门、有多紧急，并给出判断依据。分诊结果会自动投递到 IT / HR / 财务 / 行政 / 其他 五个部门的工单队列中，同时记录分诊历史。

## 📐 输入输出规范

| 项目 | 约束 |
|------|------|
| 输入 | 单条自然语言，≤ 50 字 |
| 输出 | 恰好 3 个字段，不得增删 |
| `dept` | `IT` / `HR` / `财务` / `行政` / `其他` |
| `urgency` | `高` / `一般` / `低` |
| `reason` | 20 字以内的判断依据 |

示例输出：

```json
{"dept": "IT", "urgency": "高", "reason": "电脑无法开机，下午需交报告"}
```

## 🏗️ 技术方案

```
浏览器 (static/index.html)
   │  POST /api/triage/stream {"text": "...", "thinking": true}
   │  ◀── SSE：思维链片段 … → 最终结果
   ▼
server.py  ── 本地 HTTP 服务，持有 API Key，转发请求（规避跨域、避免密钥暴露到前端）
   │
   ▼
triage.py  ── 提示词构造 → 流式调用 openPangu-2.0-Flash → 解析 → 校验/规范化
   │
   ▼
https://api-ai.gitcode.com/v1/chat/completions  (stream=true, enable_thinking)
```

保证输出字段固定的几项处理：

1. **提示词约束**：系统提示词明确三个字段的取值范围、各部门的职责边界、跨部门边界规则（如「电子设备归 IT、家具设施归行政」）和紧急度判定标准，并附一个少样本示例；温度设为 0.1 让结果更稳定。提示词由代码中的枚举常量生成，与校验逻辑共用一份定义。
2. **鲁棒解析**：兼容模型输出 `<think>` 思维链、```json 代码块或前后附带说明文字的情况。
3. **强制规范化**：只取 `dept` / `urgency` / `reason` 三个字段并丢弃多余字段；`IT部`、`人力资源`、`紧急` 这类同义写法会映射回规范值；无法映射的值直接报错，不会进入队列；`reason` 超过 20 字时优先在标点处截断，避免把词切成半截。
4. **输入校验**：前后端都限制 50 字，空输入直接拒绝。
5. **容错重试**：单次请求 30 秒超时；超时、连接失败、接口过载（该接口过载时返回 HTTP 200 + 「负载过高」文字，而非 429）、模型偶发输出不合法时退避重试一次，仍失败则返回明确的中文提示。
6. **思维链流式展示**：默认开启模型思考模式（`enable_thinking`），通过 SSE 把 `reasoning_content` 实时推送到页面；思维链与结果分开传输，结果始终只有 3 个字段。

## 📁 目录结构

```
zack-zou_smart-ticket-triage/
├── README.md
├── docs/
│   ├── requirements.md    # 需求说明
│   ├── architecture.md    # 架构设计
│   ├── tasks.md           # 任务列表
│   └── issues.md          # 当前问题
├── reports/               # 评测报告（`cli.py --batch --save` 生成，按时间戳命名）
├── code/
│   ├── server.py          # Web 服务：/api/meta、/api/triage、/api/triage/stream（SSE）
│   ├── cli.py             # 命令行入口：单条分诊 / 批量评测
│   ├── triage.py          # 分诊核心逻辑（提示词、模型调用、校验）
│   ├── static/index.html  # 前端页面（结果卡片、五部门队列、分诊历史），Cloudflare 版共用
│   ├── tests/test_triage.py  # 离线单元测试
│   ├── pyproject.toml     # uv 项目配置（Python >= 3.12，无第三方依赖）
│   ├── uv.lock            # uv 锁文件
│   └── .python-version    # 指定 Python 3.12
└── cloudflare/            # Cloudflare Workers 部署版（见「☁️ Cloudflare 部署」）
    ├── src/triage.ts      # 分诊核心逻辑，按 triage.py 逐条移植
    ├── src/index.ts       # Worker 入口：同样的 3 个接口，模型换成 Workers AI
    ├── test/index.test.ts # 离线单元测试（与 test_triage.py 对应，不调用模型）
    ├── cloudflare.config.ts  # Worker 名称、Workers AI / 限流绑定、模型配置
    └── vite.config.ts     # 构建配置，静态页面直接取自 ../code/static
```

## 🚀 运行指南

**环境**：Python >= 3.12，使用 [uv](https://docs.astral.sh/uv/) 管理环境（`uv` 会自动下载匹配的 Python 版本），无第三方依赖。

0. 安装 uv（如未安装）：`curl -LsSf https://astral.sh/uv/install.sh | sh`
1. 在 https://gitcode.com/dashboard/api-key 创建 API Key
2. 启动服务：

```bash
cd code
export OPENPANGU_API_KEY=你的密钥
uv run server.py             # 默认 http://127.0.0.1:8000，可用 --port 指定端口
```

3. 浏览器打开 http://127.0.0.1:8000 ，输入问题描述后点击「智能分诊」

也可以直接调用接口：

```bash
# 一次性返回 3 字段结果
curl -X POST http://127.0.0.1:8000/api/triage \
  -H 'Content-Type: application/json' \
  -d '{"text": "我的电脑开不了机，下午要交报告"}'

# 流式返回：先推送思维链片段，最后推送结果；thinking 可按次覆盖默认思考模式
curl -N -X POST http://127.0.0.1:8000/api/triage/stream \
  -H 'Content-Type: application/json' \
  -d '{"text": "想咨询年假怎么申请", "thinking": true}'
```

或使用命令行：

```bash
uv run cli.py "我的电脑开不了机，下午要交报告"   # 单条分诊，输出 JSON
uv run cli.py --batch                          # 批量评测内置用例，输出表格与准确率（全对时退出码为 0）
uv run cli.py --batch --repeat 3               # 每条跑 3 次，同时统计输出稳定性
uv run cli.py --batch --thinking off           # 关闭思考模式进行对比
uv run cli.py --batch --repeat 3 --save        # 同时把报告保存到 reports/ 目录
```

可选环境变量：`OPENPANGU_THINKING`（默认 `on`，设为 `off` 关闭思考模式，单次约 2 秒）、`OPENPANGU_MODEL`（默认 `openPangu-2.0-Flash`）、`OPENPANGU_API_URL`。

运行单元测试（不调用真实接口）：

```bash
cd code
uv run python -m unittest discover tests
```

## ☁️ Cloudflare 部署

`cloudflare/` 是部署到 Cloudflare Workers 免费版的版本，在线地址：https://smart-ticket-triage.zzyn125.workers.dev

- **模型**：Workers 免费版用不了 openPangu，这里换成 Workers AI 的 `@cf/zai-org/glm-4.7-flash`。它在免费版可用、单价最低，并且用中文思考，页面上的思维链可以直接阅读。不需要另配 API Key。
- **接口与页面不变**：`/api/meta`、`/api/triage`、`/api/triage/stream` 的请求和返回格式与 Python 版一致，页面直接复用 `code/static/index.html`。页面显示的模型名来自 `/api/meta`，所以 Python 版仍显示 openPangu。
- **规则不变**：提示词、同义词映射、`reason` 截断和重试策略都从 `triage.py` 逐条移植。
- **额度保护**：Workers AI 免费版每天 10,000 Neurons，按一次分诊的 token 用量估算，每天约可免费调用 300 次。额度用完后接口返回「今日免费模型额度已用完」，不会产生费用。另外，每个 IP 每分钟限 10 次请求（Cloudflare 的限流按机房近似计数，短时间突发可能放过少量请求）。

**环境**：Node.js ≥ 22.19 和 Cloudflare 的 [`cf` 命令行工具](https://developers.cloudflare.com/cf/get-started/)。

```bash
npm install --global cf     # 安装 cf
cf auth login               # 登录 Cloudflare 账号（浏览器授权）

cd cloudflare
npm install
npm test                    # 离线单元测试（22 个，不调用模型）
npm run check               # 格式、lint、类型检查
cf dev                      # 本地运行 http://localhost:8787（会调用远程 Workers AI，消耗当日额度）
cf deploy                   # 部署到 <worker 名>.<账号子域>.workers.dev
```

换模型只需修改 `cloudflare.config.ts` 里的 `MODEL`、`MODEL_LABEL`、`MODEL_SHORT` 三项。可以用 `cf ai models list` 查看模型，但部分模型（如 DeepSeek V4.1 Flash、GLM-5.3）仅对 Workers 付费版开放。

**实测**（2026-12-19，GLM-4.7-Flash，思考模式开启，每条 1 次）：「🧪 测试结果」中的 10 条用例命中 9 条。两条活动指定用例都正确，单次 4~18 秒。唯一未命中的是「显示器一直闪屏」：部门正确，紧急度判为「高」，期望是「一般」，与 openPangu 评测中出现过的分歧相同。所有输出都恰好 3 个字段，`reason` 不超过 20 字。

## 🧪 测试结果

以下为 `uv run cli.py --batch --repeat 3` 调用真实 openPangu-2.0-Flash 接口的实测输出（2026-11-14，思考模式开启）。前两条为活动指定测试用例，其余覆盖全部 5 个部门，后三条为部门边界样本；每条用例运行 3 次，脚本自动判定命中与稳定性：

| 输入 | 期望 | 输出 | 命中 | 稳定 | reason（首次） |
|------|------|------|------|------|----------------|
| 我的电脑开不了机，下午要交报告 | IT/高 | IT/高×3 | 3/3 ✅ | ✅ | 电脑故障影响下午报告提交 |
| 想咨询年假怎么申请 | HR/低 | HR/低×3 | 3/3 ✅ | ✅ | 咨询年假申请流程，无时间压力 |
| 下午的面试，候选人没联系上 | HR/高 | HR/高×3 | 3/3 ✅ | ✅ | 面试候选人联系不上，下午紧急 |
| 上个月的差旅报销还没到账 | 财务/一般 | 财务/一般×2、出错×1 | 2/3 ❌ | ⚠️ | （出错为上游 429 限流，见下） |
| 会议室投影仪坏了，十分钟后开会 | IT/高 | IT/高×3 | 3/3 ✅ | ✅ | 投影仪故障，十分钟后开会需紧急 |
| 工位的椅子坏了，方便时换一把 | 行政/低 | 行政/低×3 | 3/3 ✅ | ✅ | 家具损坏，无紧急时间要求 |
| 公司附近有什么好吃的 | 其他/低 | 其他/低×3 | 3/3 ✅ | ✅ | 餐饮咨询，无紧急时间压力 |
| 显示器一直闪屏，看久了眼睛疼 | IT/一般 | IT/一般×2、IT/高×1 | 2/3 ❌ | ⚠️ | 显示器闪屏属IT，影响工作但无急迫 |
| 会议室的空调不制冷，明天才用 | 行政/低 | 行政/低×3 | 3/3 ✅ | ✅ | 空调故障，明天才用不急 |
| 新同事下周入职，电脑账号还没开通 | IT/一般 | IT/一般×3 | 3/3 ✅ | ✅ | 账号开通属IT，下周入职不急 |

准确率 28/30（93%），稳定用例 8/10，单次耗时中位数 11.8 秒。两次未命中：
- **差旅报销**的 1 次出错是接口限流：上游把 `三方请求失败: 429 {"error": ...}` 当作正文返回。评测后已能识别这类回复并退避重试。
- **显示器闪屏**有 1 次把紧急度判为「高」（模型认为影响当天工作），部门三次都正确，属于紧急度的主观分歧。

所有成功的输出均恰好包含 3 个字段，取值都在规定枚举内，`reason` 均不超过 20 字。

完整报告见 [reports/](reports/)。

**思考模式对比**（同一批用例各跑 3 次，详见 [reports/20261114-thinking-comparison.md](reports/20261114-thinking-comparison.md)）：

| | 思考开（默认） | 思考关 |
|---|---|---|
| 成功返回时的命中率 | 28/30 | 11/12 |
| 单次耗时中位数 | 10.7 秒 | 2.7 秒 |
| 被接口限流 | 0 次 | 18/30 次 |

关闭思考时速度快 4 倍，但「新同事入职开账号」3 次都把紧急度误判为「高」；且请求频率高，更容易触发接口限流。因此默认开启思考，并在页面上实时展示思维链。

页面上提供了两条指定用例的快捷按钮，点击即可填入。

## ✨ 页面功能

- 字数实时计数（x / 50），超长提示
- 「🧠 深度思考」开关（默认开启，选择会记住）：开启时下方「思考过程」面板实时打字显示模型的思维链，完成后显示字数与耗时，可折叠
- 等待模型时结果卡片显示加载动画和已等待秒数；接口繁忙自动重试时给出提示
- 分诊结果卡片：部门、紧急度（按高/一般/低着色）、判断依据
- 五个部门工单队列，新工单所在队列高亮
- 分诊历史，保存在浏览器本地，刷新不丢失，可一键清空

## 📚 文档

- [需求说明](docs/requirements.md)
- [架构设计](docs/architecture.md)
- [任务列表](docs/tasks.md)
- [当前问题](docs/issues.md)

## 📄 许可证

本项目采用 [木兰宽松许可证，第2版（Mulan PSL v2）](../../../../LICENSE)。
