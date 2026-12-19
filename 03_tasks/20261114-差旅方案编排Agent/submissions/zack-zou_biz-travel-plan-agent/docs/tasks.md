# 任务列表

## 已完成

- [x] 需求解析 `trip_parser.py`：城市、相对日期、天数/晚数、预算、事由、提示与缺失字段
- [x] 航班/酒店模拟接口 `travel_data.py`，签名与题目一致，数据确定性生成
- [x] 工具层 `tools.py`：4 个工具的 JSON Schema、按 ID 取价的预算核算、确定性参考方案
- [x] Agent `agent.py`：流式 function calling 循环、正文工具调用兼容、过载/超时重试、补算预算
- [x] 离线规则编排（显式开启，结果标注模式）
- [x] Web 服务 `server.py` + SSE；前端页面：进度条、工具调用日志、思维链、方案卡片、预算条、`?q=` 直达
- [x] 命令行 `cli.py`：单条规划、`--batch` 自动评测 5 条用例、`--save` 保存报告
- [x] 离线单元测试 29 个（解析、数据、工具、mock 模型 SSE 的 Agent 循环、HTTP 层）
- [x] 离线基准评测 5/5，报告存入 `reports/`
- [x] 无头 Chrome 截图验证桌面与 500px 窄屏布局
- [x] 文档：需求、架构、API 调研、任务、问题

## 待办

- [ ] **配置 API Key 后用真实 openPangu-2.0-Flash 跑 `uv run cli.py --batch --save`**，把结果写进 README（见 [issues.md](issues.md) #1）
- [ ] 根据实测结果调整系统提示词（尤其是组合选择和超标说明）
- [ ] 提交 commit，推送到个人 fork，并向源仓库提 PR

## 可选改进

- [ ] 接入一个真实航班数据源（如 fast-flights），作为可选 provider
- [ ] 出发日为今天时过滤掉已起飞的航班
- [ ] 支持单程、多人出行、指定舱位或酒店档次
- [ ] 多轮追问补全缺失信息（目前缺信息时直接告诉用户缺什么）
