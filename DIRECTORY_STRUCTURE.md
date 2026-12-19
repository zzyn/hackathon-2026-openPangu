# openPangu-hackathon 仓库目录结构

## 📁 顶层目录结构

```
openPangu-hackathon/
├── README.md               # 仓库说明、参与指南、目录导航
├── LICENSE                 # 开源协议（木兰宽松许可证 v2）
├── CONTRIBUTING.md         # 作品提交规范
├── DIRECTORY_STRUCTURE.md  # 目录结构说明（本文档）
├── 01_events/              # 开发者活动
├── 02_competitions/        # 大赛
├── 03_tasks/               # 开源课题/社区任务
├── 04_collaborations/      # 高校合作
└── 05_honor/               # 荣誉展示
```

## 🎪 开发者活动目录 (01_events/)

```
01_events/
└── {YYYYMMDD}-{活动类型}-{活动名称}/
    ├── README.md           # 活动说明
    ├── docs/               # 活动资料（课件、议程等）
    ├── submissions/        # 活动产出提交目录
    └── resources/          # 相关资源
```

活动类型示例：meetup（沙龙）、bootcamp（训练营）、workshop、devday 等。

命名示例：`20260312-bootcamp-昇腾开发训练营`。同一年可能举办多场同类型活动，使用活动举办日期（YYYYMMDD）作为前缀区分，目录按时间自然排序。

## 🏆 大赛目录 (02_competitions/)

```
02_competitions/
├── official/               # 官方赛事
│   └── {YYYYMMDD}-{赛事名称}/
├── university/             # 高校赛事
│   └── {学校代码}/
│       └── {YYYYMMDD}-{赛事名称}/
└── enterprise/             # 行业/区域赛事
    └── {行业或区域}/{YYYYMMDD}-{赛事名称}/
```

命名示例：`20260320-昇腾AI应用创新赛`。日期取赛事启动日，用于区分同一年内的多场赛事。

每个赛事目录内包含：

```
{YYYYMMDD}-{赛事名称}/
├── README.md               # 赛事说明文档
├── docs/                   # 赛题文档
├── submissions/            # 作品提交目录
└── resources/              # 开发资源
```

## 📝 开源课题/社区任务目录 (03_tasks/)

```
03_tasks/
└── {YYYYMMDD}-{任务名称}/
    ├── README.md           # 任务介绍
    ├── docs/               # 任务说明书文档
    ├── resources/          # 任务相关资源
    └── submissions/        # 任务提交
```

命名示例：`20260401-算子优化课题`。日期取任务发布日。

## 🤝 高校合作目录 (04_collaborations/)

```
04_collaborations/
└── {YYYYMMDD}-{合作名称}/          # 一期合作项目
    ├── README.md                   # 合作背景与整体说明
    └── {学校代码或课题名}/          # 各高校课题
        ├── README.md               # 课题说明与产出清单
        ├── papers/                 # 论文（正文放链接或 PDF）
        ├── courses/                # 课程资料
        ├── code/                   # 配套代码
        └── models/                 # 衍生模型（放链接）
```

命名示例：`20260510-昇腾高校合作计划第一期`，日期取该期合作启动日。合作项目通常周期较长且分多期开展，每期一个目录，期内的各高校课题作为子目录。社区框架收录不再单设目录，此类内容作为社区任务归档至 `03_tasks/`。

> 衍生模型权重、外部框架等大体积内容统一在 README 中以链接方式收录，不直接存放文件。

## 🏅 荣誉展示目录 (05_honor/)

```
05_honor/
├── competitions/           # 赛事获奖展示
│   └── {YYYYMMDD}-{赛事名称}/
└── tasks/                  # 课题/任务优秀成果展示
    └── {YYYYMMDD}-{任务名称}/
```

命名与对应活动/赛事/任务目录保持一致，便于关联查阅。

## 📦 作品提交目录结构

所有类型目录下的作品提交遵循统一规范，详见 [CONTRIBUTING.md](./CONTRIBUTING.md)：

```
{submissions}/{team-id}_{school}_{work-title}/
├── README.md          # 必选：作品详细说明
├── code/              # 必选：源代码
├── model/             # 可选：模型文件（大文件放链接）
├── results/           # 可选：实验结果
└── docs/              # 可选：相关文档
```
