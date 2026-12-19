-- OSM 设施（仅 Cloudflare 版）：景点与餐厅周边 500 m 内的 AED 与无障碍厕所位置。
-- 由定时任务调用 OpenStreetMap Overpass API 每月刷新；目前只抓取东京（国内城市的 OSM 记录过少）。
-- OSM 是社区数据：有记录说明附近有设施，没有记录不代表没有。数据按 ODbL 授权，页面注明 © OpenStreetMap contributors。

INSERT INTO sources (id, kind, title, url, covers, note) VALUES (
    'src_osm', 'api', 'OpenStreetMap · Overpass API（© OpenStreetMap contributors，ODbL）', 'https://www.openstreetmap.org/copyright',
    '景点与餐厅周边 500 m 内的 AED（emergency=defibrillator）与无障碍厕所（amenity=toilets 且 wheelchair=yes/limited/designated，或 toilets:wheelchair=yes/designated）',
    '社区志愿者标注，由定时任务每月刷新并记录抓取时间；没有记录不代表没有设施，出行前请向场馆确认'
);

CREATE TABLE osm_facilities (
    id          TEXT PRIMARY KEY,          -- 种类:OSM 元素，如 aed:node/123
    city_id     TEXT NOT NULL REFERENCES cities(id),
    kind        TEXT NOT NULL CHECK (kind IN ('aed', 'accessible_toilet')),
    name        TEXT NOT NULL,             -- OSM 名称或位置说明，没有时为空字符串
    lat         REAL NOT NULL,
    lng         REAL NOT NULL,
    source      TEXT NOT NULL REFERENCES sources(id),
    fetched_at  TEXT NOT NULL
);

CREATE INDEX osm_facilities_city ON osm_facilities (city_id);
