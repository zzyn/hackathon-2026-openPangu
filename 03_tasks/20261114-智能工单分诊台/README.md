# 智能工单分诊台

## 📝 任务简介

做一个「工单智能分诊台」页面：用户输入一句自然语言描述问题，系统调用 openPangu-2.0-Flash API，输出固定字段的分诊结果，并根据结果把工单显示到对应部门的工单队列中。

- **来源**：openPangu 造物工坊 · 实训营第一轮命题（2026-11-14）
- **指定模型**：openPangu-2.0-Flash（接口 `https://api-ai.gitcode.com/v1/chat/completions`）

## 🎯 任务要求

### 输入输出规范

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

### 功能要求

1. 页面输入一句自然语言，调用 openPangu-2.0-Flash 完成分诊
2. 展示部门、紧急度和判断依据
3. 按 `dept` 把工单投递到 IT / HR / 财务 / 行政 / 其他 五个部门队列
4. API Key 只保存在服务端，不得出现在前端代码或仓库中

## 🧪 测试用例

| # | 输入 | 期望 |
|---|------|------|
| 1 | 我的电脑开不了机，下午要交报告 | IT / 高 |
| 2 | 想咨询年假怎么申请 | HR / 低 |

## 📦 提交作品

| 作品 | 作者 | 简介 |
|------|------|------|
| [zack-zou_smart-ticket-triage](./submissions/zack-zou_smart-ticket-triage/README.md) | @Zack_Zou | 流式展示思维链；枚举规范化与同义词映射保证 3 字段输出；过载与超时自动重试；离线单元测试 44 个。[在线体验](https://smart-ticket-triage.zzyn125.workers.dev)（Cloudflare Workers + GLM-4.7-Flash） |

## 📁 目录结构

```
20261114-智能工单分诊台/
├── README.md           # 任务说明（本文档）
├── docs/               # 任务说明书
├── resources/          # 相关资源
└── submissions/        # 作品提交目录
    └── zack-zou_smart-ticket-triage/
```

作品提交规范见 [CONTRIBUTING.md](../../CONTRIBUTING.md)。

## 📄 许可证

本项目采用 [木兰宽松许可证，第2版（Mulan PSL v2）](../../LICENSE)。
