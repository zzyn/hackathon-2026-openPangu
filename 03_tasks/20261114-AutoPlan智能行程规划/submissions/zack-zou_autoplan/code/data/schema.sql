-- AutoPlan 临时数据库（SQLite）
-- 由 db.py 根据 data/seed/*.json 重建。所有业务数据行都通过外键指向 sources 表，
-- 没有来源的数据无法入库（PRAGMA foreign_keys = ON）。

PRAGMA foreign_keys = ON;

CREATE TABLE sources (
    id      TEXT PRIMARY KEY,
    kind    TEXT NOT NULL CHECK (kind IN ('official', 'sample', 'constant')),
    title   TEXT NOT NULL,
    url     TEXT NOT NULL DEFAULT '',
    covers  TEXT NOT NULL,
    note    TEXT NOT NULL DEFAULT ''
);

CREATE TABLE cities (
    id               TEXT PRIMARY KEY,
    name             TEXT NOT NULL UNIQUE,
    country          TEXT NOT NULL,
    currency         TEXT NOT NULL,
    lat              REAL NOT NULL,
    lng              REAL NOT NULL,
    origin_only      INTEGER NOT NULL DEFAULT 0,
    local_cuisines   TEXT NOT NULL DEFAULT '[]',   -- JSON：当地特色菜系，用于「想吃当地特色」
    taxi_base_fare   REAL NOT NULL,
    taxi_base_km     REAL NOT NULL,
    taxi_per_km      REAL NOT NULL,
    taxi_source      TEXT NOT NULL REFERENCES sources(id),
    metro_tiers      TEXT NOT NULL,            -- JSON: [[上限km, 票价], ...]
    metro_extra      REAL NOT NULL,            -- 超出最后一档后每 20 km 加价
    metro_source     TEXT NOT NULL REFERENCES sources(id)
);

CREATE TABLE hubs (
    id       TEXT PRIMARY KEY,
    city_id  TEXT NOT NULL REFERENCES cities(id),
    name     TEXT NOT NULL,
    kind     TEXT NOT NULL CHECK (kind IN ('rail', 'air')),
    lat      REAL NOT NULL,
    lng      REAL NOT NULL
);

CREATE TABLE pois (
    id                 TEXT PRIMARY KEY,
    city_id            TEXT NOT NULL REFERENCES cities(id),
    name               TEXT NOT NULL,
    aliases            TEXT NOT NULL,          -- JSON 数组
    area               TEXT NOT NULL,
    lat                REAL NOT NULL,
    lng                REAL NOT NULL,
    tags               TEXT NOT NULL,          -- JSON 数组
    indoor             INTEGER NOT NULL,
    rating             INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
    visit_min          INTEGER NOT NULL,
    -- 开放时间
    open_time          TEXT NOT NULL,
    close_time         TEXT NOT NULL,
    last_entry         TEXT NOT NULL,
    closed_weekdays    TEXT NOT NULL,          -- JSON 数组，0=周一 … 6=周日
    hours_note         TEXT NOT NULL,
    hours_source       TEXT NOT NULL REFERENCES sources(id),
    -- 门票（当地货币）
    ticket_adult       REAL NOT NULL,
    ticket_senior      REAL NOT NULL,
    ticket_child       REAL NOT NULL,
    ticket_note        TEXT NOT NULL,
    ticket_source      TEXT NOT NULL REFERENCES sources(id),
    -- 步行强度
    intensity          INTEGER NOT NULL CHECK (intensity BETWEEN 1 AND 3),
    walk_m             INTEGER NOT NULL,
    stairs             INTEGER NOT NULL,
    walking_note       TEXT NOT NULL,
    walking_source     TEXT NOT NULL REFERENCES sources(id),
    -- 无障碍 / 安全设施
    wheelchair         INTEGER NOT NULL,
    accessible_toilet  INTEGER NOT NULL,
    aed                INTEGER NOT NULL,
    parking            INTEGER NOT NULL,
    elevator           INTEGER NOT NULL,
    rest_seats         INTEGER NOT NULL,
    access_note        TEXT NOT NULL,
    access_source      TEXT NOT NULL REFERENCES sources(id)
);

-- 排队时长：工作日/周末 × 上午(<11:00)/午间(11–14)/下午(≥14:00)
CREATE TABLE poi_queue (
    poi_id    TEXT NOT NULL REFERENCES pois(id),
    day_type  TEXT NOT NULL CHECK (day_type IN ('weekday', 'weekend')),
    period    TEXT NOT NULL CHECK (period IN ('morning', 'midday', 'afternoon')),
    minutes   INTEGER NOT NULL,
    source    TEXT NOT NULL REFERENCES sources(id),
    PRIMARY KEY (poi_id, day_type, period)
);

CREATE TABLE restaurants (
    id                 TEXT PRIMARY KEY,
    city_id            TEXT NOT NULL REFERENCES cities(id),
    name               TEXT NOT NULL,
    cuisine            TEXT NOT NULL,
    lat                REAL NOT NULL,
    lng                REAL NOT NULL,
    open_time          TEXT NOT NULL,
    close_time         TEXT NOT NULL,
    avg_price          REAL NOT NULL,
    wheelchair         INTEGER NOT NULL,
    accessible_toilet  INTEGER NOT NULL,
    aed                INTEGER NOT NULL,
    parking            INTEGER NOT NULL,
    source             TEXT NOT NULL REFERENCES sources(id)
);

CREATE TABLE hotels (
    id               TEXT PRIMARY KEY,
    city_id          TEXT NOT NULL REFERENCES cities(id),
    name             TEXT NOT NULL,
    area             TEXT NOT NULL,
    lat              REAL NOT NULL,
    lng              REAL NOT NULL,
    tier             TEXT NOT NULL,
    rating           REAL NOT NULL,
    price_per_night  REAL NOT NULL,
    accessible_room  INTEGER NOT NULL,
    parking          INTEGER NOT NULL,
    aed              INTEGER NOT NULL,
    elevator         INTEGER NOT NULL,
    source           TEXT NOT NULL REFERENCES sources(id)
);

CREATE TABLE weather (
    city_id      TEXT NOT NULL REFERENCES cities(id),
    date         TEXT NOT NULL,
    condition    TEXT NOT NULL,
    temp_min     INTEGER NOT NULL,
    temp_max     INTEGER NOT NULL,
    precip_prob  INTEGER NOT NULL,
    wind_level   INTEGER NOT NULL,
    source       TEXT NOT NULL REFERENCES sources(id),
    PRIMARY KEY (city_id, date)
);

CREATE TABLE intercity_routes (
    id             TEXT PRIMARY KEY,
    from_city      TEXT NOT NULL REFERENCES cities(id),
    to_city        TEXT NOT NULL REFERENCES cities(id),
    mode           TEXT NOT NULL,
    from_hub       TEXT NOT NULL REFERENCES hubs(id),
    to_hub         TEXT NOT NULL REFERENCES hubs(id),
    duration_min   INTEGER NOT NULL,
    tz_shift_min   INTEGER NOT NULL,           -- 到达地相对出发地的时差（分钟）
    price_adult    REAL NOT NULL,
    price_senior   REAL NOT NULL,
    price_child    REAL NOT NULL,
    currency       TEXT NOT NULL,
    code_prefix    TEXT NOT NULL,
    source         TEXT NOT NULL REFERENCES sources(id)
);

-- 班次：direction = outbound（from→to，出发地当地时间）/ inbound（to→from，to 当地时间）
CREATE TABLE intercity_departures (
    route_id   TEXT NOT NULL REFERENCES intercity_routes(id),
    direction  TEXT NOT NULL CHECK (direction IN ('outbound', 'inbound')),
    depart     TEXT NOT NULL,
    PRIMARY KEY (route_id, direction, depart)
);

-- 规划历史（运行期写入）
CREATE TABLE plans (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    text          TEXT NOT NULL,
    mode          TEXT NOT NULL,
    city          TEXT,
    title         TEXT NOT NULL,
    request_json  TEXT NOT NULL,
    plan_json     TEXT NOT NULL,
    answer        TEXT NOT NULL,
    audit_json    TEXT NOT NULL
);

CREATE INDEX idx_pois_city ON pois(city_id);
CREATE INDEX idx_restaurants_city ON restaurants(city_id);
CREATE INDEX idx_hotels_city ON hotels(city_id);
