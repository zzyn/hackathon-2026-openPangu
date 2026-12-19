# 架构设计

## 分层

| 层 | 文件 | 职责 |
|----|------|------|
| 数据层 | `data/schema.sql`、`data/seed/*.json`、`db.py` | SQLite 建库与导入；`Repo` 提供只读查询；`plans` 表存放规划历史 |
| 理解层 | `request_parser.py` | 规则解析（日期、人员、需求、交通、节奏、兴趣、指定景点）；`apply_overrides` 合并模型和页面的修正 |
| 规划层 | `planner.py` | 确定性规划，所有数字都由数据库数据和代码常量计算 |
| 工具层 | `tools.py` | 6 个工具与 JSON Schema；`Session` 记录本次会话中工具返回的全部数据，供数字溯源使用；`verify_plan` 负责数据库回查 |
| 编排层 | `agent.py` | openPangu 流式 function calling 循环，以及离线规则编排 |
| 接口层 | `server.py`、`cli.py` | HTTP、SSE 和静态文件托管；命令行与批量评测 |
| 展示层 | `web/` | Next.js 16 静态导出，Tailwind v4、radix-ui、lucide |

## 数据库

```
sources ◄──────────────── 所有业务表的 *_source / source 列（外键）
cities ─┬─ hubs
        ├─ pois ── poi_queue
        ├─ restaurants
        ├─ hotels
        ├─ weather
        └─ intercity_routes ── intercity_departures
plans（运行期写入）
```

- `pois` 的开放时间、门票、步行、设施四组字段各有一个来源列，粒度到字段组。
- `PRAGMA foreign_keys = ON`：没有来源的数据无法入库，单元测试 `test_row_without_source_is_rejected` 覆盖这一点。
- 种子数据或表结构的修改时间晚于数据库文件时，会自动重建数据库，重建时保留规划历史。

## 规划算法（planner.py）

1. **候选池**：每天先过滤闭馆日、轮椅可达、腿脚不便时的强度 3、自驾时的停车场，以及 AED 和无障碍厕所。候选不足时放宽 AED 和无障碍厕所两项，并在路线中标红。指定景点只受闭馆日约束。
2. **打分**：推荐度 × 2 + 兴趣匹配 × 3 + 指定景点 100 + 天气（雨天户外 −4，雨天室内 +2）+ 体力（老人或行动不便时按强度和园内步行距离降权）+ 亲子。
3. **贪心插入**：从当前位置出发，依次计算到达时间、等开门、排队（按工作日或周末、时段查表）、游览（节奏系数 × 行动不便系数）、闭馆截断，以及返回终点的耗时。按「分数 − 路程 / 等待 / 排队惩罚」选出最优景点，直到站数达到上限或时间用完。
4. **餐食与休息**：11:15–14:00 之间安排午餐；会挤掉午餐的长时间游览暂缓。行程超过 19:00 时安排晚餐。老人或行动不便时，每个强度 ≥ 2 的景点后休息 15 分钟。
5. **城际**：单程 ≤ 150 分钟且没有时差的线路视为可一日往返。去程取节奏允许的最早班次；返程取结束时间附近的最晚班次，并按「到站时间」倒推当天的截止时间。长途或出境自动安排住宿。
6. **汇总**：费用（按币种和类别）、需求覆盖率、已排除的景点及原因、警告、引用的来源。

## Agent 循环（agent.py）

```
system prompt（今日日期、工作流程、数字规则、页面已确认字段）
loop ≤ 10:
    流式请求（tools=6 个工具）→ 推送 Round / Reasoning / Content
    有 tool_calls（含正文中的 <tool_call>）→ 执行 → 推送 ToolCall / ToolResult → 结果回填
    无 tool_calls：
        已解析但未规划 → 追加一条「请先调用 plan_itinerary」（仅一次）
        否则 → audit_numbers + verify_plan → 存入 plans → 推送 Final
```

## 前端

- `app/page.tsx`：管理状态（输入文本、表单、手动修改过的字段集合、SSE 事件流）。
- `components/planner/request-form.tsx`：输入框、示例、目的地和日期等字段、人员步进器、5 类需求开关、交通、节奏、兴趣、模型开关。
- `components/planner/agent-trace.tsx`：四阶段进度、可展开的工具调用记录、思维链、流式草稿。
- `components/planner/result-view.tsx`：概览、需求覆盖率、讲解（数字核验高亮）、提醒，以及时间线 / 路线图 / 费用 / 来源四个标签页，外加住宿。
- `components/planner/timeline.tsx` 和 `route-map.tsx`：通过悬停联动。路线图基于 Leaflet，底图只选用无需 Key、国内网络可访问的瓦片：国内城市用高德（数据库的 WGS-84 坐标会转换为 GCJ-02），日本用国土地理院，其他地区用 Esri。交通方式用颜色区分。
