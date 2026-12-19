-- 出发地扩充（仅 Cloudflare 版）：全国地级行政区作为可选出发地。
-- 列表由定时任务调用高德「行政区域查询」每月刷新；坐标由 GCJ-02 换算回 WGS-84，与数据库其他坐标一致。
-- 这些城市没有收录城际班次时，按两地距离估算高铁 / 航班耗时（估算规则见 src_estimate_intercity），票价不估算。

INSERT INTO sources (id, kind, title, url, covers, note) VALUES (
    'src_amap_district', 'api', '高德地图 Web 服务 · 行政区域查询 API', 'https://lbs.amap.com/api/webservice/guide/api/district',
    '全国地级行政区（地级市、地区、自治州、盟）及直辖市、特别行政区的名称、所属省份与中心坐标，用作可选出发地',
    '由定时任务每月刷新并缓存，每行记录抓取时间；中心坐标由 GCJ-02 换算为 WGS-84'
);

INSERT INTO sources (id, kind, title, url, covers, note) VALUES (
    'src_estimate_intercity', 'constant', '城际交通估算规则（代码常量）', '',
    '数据库未收录班次的出发地：按两地直线距离估算高铁 / 航班的时长，并假设每小时一班',
    '1200 km 以内按高铁：直线距离 × 1.25 ÷ 250 km/h + 20 分钟；更远按航班：直线距离 ÷ 700 km/h + 30 分钟。仅用于排行程，不代表真实车次；票价不估算，请以 12306 / 航司为准'
);

CREATE TABLE origin_cities (
    id          TEXT PRIMARY KEY,          -- cn:<adcode>
    adcode      TEXT NOT NULL,
    name        TEXT NOT NULL,             -- 简称，如 武汉
    full_name   TEXT NOT NULL,             -- 全称，如 武汉市
    province    TEXT NOT NULL,
    lat         REAL NOT NULL,
    lng         REAL NOT NULL,
    source      TEXT NOT NULL REFERENCES sources(id),
    fetched_at  TEXT NOT NULL
);
