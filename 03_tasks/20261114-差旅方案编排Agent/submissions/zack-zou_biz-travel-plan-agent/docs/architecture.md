# 架构设计

## 总览

```
┌───────────────────────────┐
│ 浏览器 static/index.html  │  输入框 / 示例 / 深度思考开关 / 离线模式开关
│                           │  五步进度条 / 工具调用日志 / 思维链 / 方案卡片 + 预算条
└─────────────┬─────────────┘
              │ POST /api/plan/stream {"text", "thinking"?, "offline"?}
              │ ◀── SSE: reasoning / tool_call / tool_result / retry / final / error
              ▼
┌───────────────────────────┐
│ server.py                 │  ThreadingHTTPServer，静态页面 + /api/meta + /api/plan/stream
└─────────────┬─────────────┘
              ▼
┌───────────────────────────┐        ┌──────────────┐
│ agent.py                  │ ◀──────┤ cli.py       │ 单条规划 / --batch 评测
│  plan_stream（生成器）     │        │ cases.py     │ 5 条用例与期望
│   ├ _call_with_retry      │        └──────────────┘
│   │  └ _stream_model (SSE, tools)
│   ├ _parse_text_tool_calls（正文里的工具调用兼容）
│   └ Session.run(tool) ──────────┐
│  plan_offline（规则编排）  │      │
└─────────────┬─────────────┘      ▼
              │           ┌────────────────────────────┐
              │           │ tools.py                   │
              │           │  parse_trip  → trip_parser │
              │           │  search_*    → travel_data │
              │           │  calc_budget（按 ID 取价）  │
              │           │  recommend（参考方案）      │
              │           └────────────────────────────┘
              ▼
  https://api-ai.gitcode.com/v1/chat/completions  (stream, tools, enable_thinking)
```

## 模块职责

| 模块 | 职责 |
|------|------|
| `trip_parser.py` | 规则解析一句话需求：城市（含别称、倒装「去深圳，从北京出发」）、相对日期（今天/明天/后天、(下)周X、这周末、下个月X号、X月X日、ISO 日期）、天数↔晚数、预算（支持 5k、1.2万）、事由；生成「时间紧」「周末」提示和缺失字段 |
| `travel_data.py` | 航班/酒店查询接口与城市数据。确定性模拟：票价 = (400 + 距离×0.75) × 折扣 × 周末溢价 + 机建 50；早晚班 85 折；酒店 4 个档次，一线城市 ×1.3 |
| `tools.py` | 4 个工具的 JSON Schema 与实现；`Session` 缓存查询结果，供 `calc_budget` 按 ID 取价；`recommend` 是确定性参考方案 |
| `agent.py` | 系统提示词、流式模型调用（拼接 `tool_calls` 分片、思维链）、工具调用循环、重试、补算预算、离线编排与模板化方案 |
| `server.py` | HTTP 适配层，事件 → SSE |
| `cli.py` | 命令行与批量评测（解析 / 工具链 / 晚数 / 预算 / 提示 5 项自动检查），`--save` 写入 `reports/` |

## Agent 循环（一轮对话）

1. `messages = [system(含今天日期与工作流程), user(原话)]`
2. 带 `tools` 流式请求模型，`tool_choice=auto`，`temperature=0.1`，`enable_thinking` 由配置决定
3. 若返回 `tool_calls`（或正文中可解析出工具调用）：
   - 追加 assistant 消息（含 tool_calls）
   - 逐个执行工具 → 产出 `ToolCall` / `ToolResult` 事件 → 追加 `role=tool` 消息
   - 回到 2
4. 若返回纯文本：
   - 已解析出完整需求但还没调用过 `calc_budget` → 追加一条要求补算的 user 消息，回到 2（只催一次）
   - 否则产出 `Final(answer, plan=最后一次 calc_budget 结果)`
5. 超过 `max_steps`（10）个回合仍未完成 → 报错

## 事件流（SSE）

```
{"type": "reasoning",   "delta": "..."}
{"type": "retry",       "message": "..."}
{"type": "tool_call",   "name": "search_flight", "arguments": {...}}
{"type": "tool_result", "name": "search_flight", "result": {...}}
{"type": "final",       "answer": "Markdown", "plan": {...}, "trip": {...}, "toolCalls": [...], "mode": "agent|offline"}
{"type": "error",       "message": "..."}
```

## 设计取舍

- **日期用规则而非模型推算**：相对日期必须准确且可复现，交给 `parse_trip` 工具算。模型负责的是编排和选择。
- **价格只认 ID**：`calc_budget` 不接受价格参数，从根本上避免模型把价格算错或编造。
- **离线模式显式开启**：与工单分诊台作品的结论一致，不在模型失败时静默降级为规则结果，避免让人误以为结果来自模型。
