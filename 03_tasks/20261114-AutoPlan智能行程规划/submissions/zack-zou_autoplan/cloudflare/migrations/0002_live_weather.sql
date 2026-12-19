-- 接入 Open-Meteo 实时天气（仅 Cloudflare 版）：
-- 1. 来源类型新增 api（按需从外部接口获取的实时数据），并登记 Open-Meteo；
-- 2. weather 表新增 fetched_at，记录每行天气的抓取时间（样例行为 NULL）。
-- SQLite 不能直接修改 CHECK 约束，按 D1 推荐做法重建 sources 表；其他表的外键引用表名不变，延迟到提交时校验。
PRAGMA defer_foreign_keys = true;

CREATE TABLE sources_new (
    id      TEXT PRIMARY KEY,
    kind    TEXT NOT NULL CHECK (kind IN ('official', 'sample', 'constant', 'api')),
    title   TEXT NOT NULL,
    url     TEXT NOT NULL DEFAULT '',
    covers  TEXT NOT NULL,
    note    TEXT NOT NULL DEFAULT ''
);
INSERT INTO sources_new (id, kind, title, url, covers, note) SELECT id, kind, title, url, covers, note FROM sources;
DROP TABLE sources;
ALTER TABLE sources_new RENAME TO sources;

INSERT INTO sources (id, kind, title, url, covers, note) VALUES (
    'src_open_meteo', 'api', 'Open-Meteo 天气预报 API', 'https://open-meteo.com/',
    '北京、杭州、上海、东京今天起 16 天的逐日天气：天气现象、最高/最低气温、最大降水概率、最大风速',
    '基于各国气象机构的数值预报模型；按需抓取并缓存约 3 小时，每行记录抓取时间。天气现象由 WMO 天气代码换算，风力等级由最大风速按蒲福风级换算。数据采用 CC BY 4.0 许可'
);

ALTER TABLE weather ADD COLUMN fetched_at TEXT;

PRAGMA defer_foreign_keys = false;
