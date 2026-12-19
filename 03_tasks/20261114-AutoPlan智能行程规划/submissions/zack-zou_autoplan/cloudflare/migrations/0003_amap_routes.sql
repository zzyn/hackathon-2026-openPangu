-- 接入高德路径规划（仅 Cloudflare 版，覆盖国内目的地城市）：
-- route_matrix 存两地之间的真实驾车 / 步行距离与耗时；route_jobs 记录每个「终点 × 方式」的抓取时间，
-- 由定时任务分批刷新（每次调用高德「距离测量」接口：一个终点、最多 100 个起点）。
-- 地点键：景点 / 餐厅 / 酒店 / 车站用各自 id，市中心用 center:<城市 id>；坐标为数据库中的 WGS-84，请求前转换为 GCJ-02。

INSERT INTO sources (id, kind, title, url, covers, note) VALUES (
    'src_amap_route', 'api', '高德地图 Web 服务 · 距离测量 API', 'https://lbs.amap.com/api/webservice/guide/api/direction',
    '北京、杭州、上海的景点、餐厅、酒店、车站与市中心之间的驾车 / 步行距离与耗时',
    '由定时任务每月刷新并缓存，每行记录抓取时间；打车费按真实驾车距离套用官方运价规则计算，地铁仍按距离估算；东京等境外城市不使用'
);

CREATE TABLE route_matrix (
    city_id     TEXT NOT NULL REFERENCES cities(id),
    mode        TEXT NOT NULL CHECK (mode IN ('drive', 'walk')),
    from_key    TEXT NOT NULL,
    to_key      TEXT NOT NULL,
    distance_m  INTEGER NOT NULL,
    duration_s  INTEGER NOT NULL,
    source      TEXT NOT NULL REFERENCES sources(id),
    fetched_at  TEXT NOT NULL,
    PRIMARY KEY (city_id, mode, from_key, to_key)
);

CREATE TABLE route_jobs (
    city_id     TEXT NOT NULL REFERENCES cities(id),
    mode        TEXT NOT NULL CHECK (mode IN ('drive', 'walk')),
    to_key      TEXT NOT NULL,
    fetched_at  TEXT,
    last_error  TEXT,
    PRIMARY KEY (city_id, mode, to_key)
);
