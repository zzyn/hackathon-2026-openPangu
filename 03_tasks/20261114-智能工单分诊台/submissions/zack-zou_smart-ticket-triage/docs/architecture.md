# 架构设计

## 总览

```
┌──────────────────────────┐
│ 浏览器 static/index.html │  输入框 / 深度思考开关 / 结果卡片 / 思考过程面板
│  - 前端 50 字校验         │  五部门队列 / 分诊历史（localStorage）
└────────────┬─────────────┘
             │ POST /api/triage/stream  {"text": "...", "thinking": true}
             │ ◀── SSE: reasoning … reasoning → result
             ▼
┌──────────────────────────┐
│ server.py                │  标准库 ThreadingHTTPServer
│  - 托管静态页面           │  启动时 Config.from_env() 读取一次配置
│  - GET  /api/meta         │  请求体 thinking 字段可按次覆盖思考模式
│  - POST /api/triage       │  TriageError → 带状态码的中文错误
│  - POST /api/triage/stream│
└────────────┬─────────────┘
             ▼
┌──────────────────────────┐      ┌──────────────┐
│ triage.py                │      │ cli.py       │ 单条 / 批量评测
│  triage_stream（生成器）  │ ◀────┤ （复用核心） │ --repeat / --thinking
│   ├ validate_input        │      └──────────────┘
│   ├ _stream_model（SSE）  │
│   ├ extract_json          │
│   └ normalize / shorten   │
│  triage = 消费 stream     │
└────────────┬─────────────┘
             │ HTTPS, stream=true, enable_thinking
             ▼
  https://api-ai.gitcode.com/v1/chat/completions
  model = openPangu-2.0-Flash
```

## 模块职责

| 模块 | 职责 |
|------|------|
| `triage.py` | 唯一的业务核心：部门/紧急度枚举与边界规则、提示词生成、流式模型调用、重试、结果解析与规范化。对外暴露 `Config`、`TriageResult`、`triage_stream()`、`triage()`、`metadata()`。不依赖 HTTP 层 |
| `server.py` | HTTP 适配层：静态文件、`/api/meta`、`/api/triage`（一次性 JSON）、`/api/triage/stream`（SSE）、请求体大小限制（4 KB）、错误映射 |
| `cli.py` | 命令行入口：单条分诊输出 JSON；`--batch` 评测内置 10 条带期望值的用例，支持 `--repeat` 统计稳定性、`--thinking` 切换思考模式、`--workers` 并发、`--save` 把报告写入 `reports/` |
| `reports/` | 评测报告，文件名形如 `20261114-111500-eval-thinking-on-x3.md`，包含配置、结果表、准确率和失败明细 |
| `static/index.html` | 单文件前端，原生 JS，无构建步骤。部门列表、长度限制、默认思考模式从 `/api/meta` 获取；用 `fetch` + `ReadableStream` 读取 SSE |
| `tests/test_triage.py` | 离线单元测试（43 个），按真实接口的 SSE 格式 mock，覆盖核心逻辑、流式事件、重试、HTTP 层和批量评测 |

## 分诊流程

1. **输入校验**：去首尾空白，空串或超过 50 字直接返回 400
2. **流式调用模型**：system 提示词 + `输入：<text>`；`stream=true`，`temperature=0.1`，`max_tokens=1024`，`enable_thinking` 由配置决定（默认开）
3. **边收边推**：每个 SSE 块的 `delta.reasoning_content` 立即作为 `Reasoning` 事件产出；`delta.content` 累积成正文；流末尾 `choices` 为空的用量统计块跳过
4. **过载识别**：正文不含 `{` 且匹配「负载过高 / 请稍后再试」等字样时，视为接口过载（该接口过载时返回 HTTP 200 而非 429）
5. **解析**：去掉 `<think>…</think>`，用正则取第一个 `{` 到最后一个 `}` 之间的内容做 JSON 解析
6. **规范化**：
   - 只保留 `dept` / `urgency` / `reason`，多余字段丢弃
   - 同义词映射：`IT部`/`人力资源`/`紧急`/`low` 等 → 规范值
   - 映射后仍不在枚举内 → 视为模型偶发错误，重试；重试后仍不合法则报错，不进队列
   - `reason` 超过 20 字：优先在 20 字内最后一个标点处截断（不少于 10 字），否则硬截断
7. **产出** `TriageResult(dept, urgency, reason)`；HTTP 层序列化为 JSON 或 SSE `result` 事件

## SSE 事件协议（`/api/triage/stream`）

每个事件为一行 `data: <JSON>`：

| type | 字段 | 含义 |
|------|------|------|
| `reasoning` | `delta` | 思维链增量片段（仅思考模式） |
| `retry` | `message` | 本次尝试失败、即将重试；前端清空已显示的思维链 |
| `result` | `result` | 最终 3 字段结果 |
| `error` | `message` | 推送开始后发生的失败 |

推送开始前就能发现的错误（输入校验、未配置 Key、鉴权失败等）仍以普通 JSON + 4xx/5xx 返回，前端统一按 `resp.ok` 判断。

## 错误处理

| 场景 | 处理 | HTTP 状态 |
|------|------|-----------|
| 空输入 / 超长 | 拒绝 | 400 |
| 请求体非 JSON / 过大 / Content-Length 非法 | 拒绝 | 400 |
| 服务端未配置 Key | 提示配置 | 500 |
| 模型接口返回 HTTP 错误（鉴权等） | 透传状态码与前 200 字响应，不重试 | 502 |
| 网络超时 / 连接失败 | 单次 30 s 超时，退避后重试 1 次 | 502 / SSE error |
| 接口过载（HTTP 200 +「负载过高」文字） | 退避后重试 1 次，仍失败提示「服务繁忙」 | 502 / SSE error |
| 响应不是 SSE（如网关 HTML 错误页）或数据块格式错误 | 报错 | 502 / SSE error |
| 模型输出无 JSON / 缺字段 / 枚举不合法 | 重试 1 次，仍失败则报错并附模型原文前 60 字 | 502 / SSE error |

## 关键设计决策

| 决策 | 理由 |
|------|------|
| 加一层本地服务而不是前端直连 API | 避免 API Key 暴露在页面里；规避浏览器跨域限制 |
| 只用标准库 | 现场环境不确定，零依赖即可运行；uv 仅用于锁定 Python 版本 |
| 后端做规范化，而不是完全信任提示词 | 模型偶尔会输出同义写法、超长依据或多余字段，题目要求「不得增删」必须由代码兜底 |
| 枚举不合法时报错而不是猜一个部门 | 宁可失败也不把工单错投到队列 |
| 枚举与边界规则只在 `triage.py` 定义一份 | 提示词、校验、前端队列都由它生成，新增部门只改一处 |
| 配置集中为 `Config` 并显式传入 | 入口处读一次环境变量；测试可直接构造配置，不依赖全局状态 |
| 所有调用都走流式，`triage()` 只是消费 `triage_stream()` | 网页、命令行、评测共用一条代码路径，评测结果能代表网页上的实际表现 |
| 默认开启思考模式 | 评测中准确率 28/30，边界用例更稳；关闭时快 4 倍但更易误判紧急度、更易触发限流。慢的问题用流式思维链缓解 |
| 用 `enable_thinking` 而不是 `thinking_budget` | 实测 `thinking_budget` 设为 128 和 512 都产生约 700 推理 token，没有限制效果 |
| 思维链与结果分开传输 | 结果始终只有 3 个字段，符合题目要求 |
| 不做规则兜底分诊 | 题目要求调用 API；规则结果会混淆来源（见 [issues.md](issues.md)） |
| 历史存在浏览器 localStorage | 演示用途，无需数据库；代价是不能多人共享 |
