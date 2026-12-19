-- 由 scripts/build_d1_seed.py 根据 code/data/schema.sql 与 code/data/seed/*.json 生成，请勿手改。
-- 所有业务数据行都通过外键指向 sources 表（D1 默认强制外键）。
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
CREATE TABLE hubs (
    id       TEXT PRIMARY KEY,
    city_id  TEXT NOT NULL REFERENCES cities(id),
    name     TEXT NOT NULL,
    kind     TEXT NOT NULL CHECK (kind IN ('rail', 'air')),
    lat      REAL NOT NULL,
    lng      REAL NOT NULL
);
CREATE TABLE intercity_departures (
    route_id   TEXT NOT NULL REFERENCES intercity_routes(id),
    direction  TEXT NOT NULL CHECK (direction IN ('outbound', 'inbound')),
    depart     TEXT NOT NULL,
    PRIMARY KEY (route_id, direction, depart)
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
CREATE TABLE poi_queue (
    poi_id    TEXT NOT NULL REFERENCES pois(id),
    day_type  TEXT NOT NULL CHECK (day_type IN ('weekday', 'weekend')),
    period    TEXT NOT NULL CHECK (period IN ('morning', 'midday', 'afternoon')),
    minutes   INTEGER NOT NULL,
    source    TEXT NOT NULL REFERENCES sources(id),
    PRIMARY KEY (poi_id, day_type, period)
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
CREATE TABLE sources (
    id      TEXT PRIMARY KEY,
    kind    TEXT NOT NULL CHECK (kind IN ('official', 'sample', 'constant')),
    title   TEXT NOT NULL,
    url     TEXT NOT NULL DEFAULT '',
    covers  TEXT NOT NULL,
    note    TEXT NOT NULL DEFAULT ''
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
INSERT INTO "sources" VALUES('src_dpm','official','故宫博物院官网 · 参观须知','https://www.dpm.org.cn/','开放时间、周一闭馆、淡季票价、实名预约','淡季（11/1–3/31）规则，按官网公开信息整理');
INSERT INTO "sources" VALUES('src_chnmuseum','official','中国国家博物馆官网 · 参观指南','https://www.chnmuseum.cn/','开放时间、周一闭馆、免费预约','按官网公开信息整理');
INSERT INTO "sources" VALUES('src_bjparks','official','北京市公园管理中心 · 市属公园开放时间与票价','https://gygl.beijing.gov.cn/','天坛、颐和园、景山、北海淡季开放时间与门票','淡季规则，按公开信息整理');
INSERT INTO "sources" VALUES('src_capmuseum','official','首都博物馆官网','https://www.capitalmuseum.org.cn/','开放时间、周一闭馆、免费预约','按官网公开信息整理');
INSERT INTO "sources" VALUES('src_bj_district','official','北京市文化和旅游局 · 街区与景区介绍','https://whlyj.beijing.gov.cn/','什刹海、南锣鼓巷、798 艺术区等开放街区','开放街区无门票，营业时间指主要商户');
INSERT INTO "sources" VALUES('src_hz_westlake','official','杭州西湖风景名胜区管委会官网','https://westlake.hangzhou.gov.cn/','西湖免费开放区域、雷峰塔、灵隐飞来峰、苏堤开放时间与票价','按公开信息整理');
INSERT INTO "sources" VALUES('src_zjmuseum','official','浙江省博物馆官网','https://www.zhejiangmuseum.com/','孤山馆区开放时间、周一闭馆、免费','按官网公开信息整理');
INSERT INTO "sources" VALUES('src_teamuseum','official','中国茶叶博物馆官网','https://www.teamuseum.cn/','龙井馆区开放时间、周一闭馆、免费','按官网公开信息整理');
INSERT INTO "sources" VALUES('src_xixi','official','杭州西溪国家湿地公园官网','https://www.xixiwetland.com.cn/','开放时间、门票','按公开信息整理');
INSERT INTO "sources" VALUES('src_sensoji','official','浅草寺官网','https://www.senso-ji.jp/','本堂开放时间（10–3 月）、免费参拜','按官网公开信息整理');
INSERT INTO "sources" VALUES('src_skytree','official','东京晴空塔官网','https://www.tokyo-skytree.jp/','营业时间、天望甲板门票','票价随日期浮动，此处取工作日当日票样例');
INSERT INTO "sources" VALUES('src_meiji','official','明治神宫官网','https://www.meijijingu.or.jp/','开门时间随日出日落调整（取 11 月样例）、免费参拜','按官网公开信息整理');
INSERT INTO "sources" VALUES('src_tnm','official','东京国立博物馆官网','https://www.tnm.jp/','开放时间、周一闭馆、综合文化展票价与免费对象','按官网公开信息整理');
INSERT INTO "sources" VALUES('src_tokyo_parks','official','东京都公园协会 · 上野恩赐公园','https://www.tokyo-park.or.jp/','开放时间、免费入园','按公开信息整理');
INSERT INTO "sources" VALUES('src_teamlab','official','teamLab Planets TOKYO 官网','https://www.teamlab.art/e/planets/','营业时间、门票','票价随日期浮动，此处取样例价');
INSERT INTO "sources" VALUES('src_shibuya_sky','official','SHIBUYA SKY 官网','https://www.shibuya-scramble-square.com/sky/','营业时间、门票','票价随时段浮动，此处取样例价');
INSERT INTO "sources" VALUES('src_tsukiji','official','筑地场外市场官网','https://www.tsukiji.or.jp/','营业时间、周日及部分周三休市','按官网公开信息整理');
INSERT INTO "sources" VALUES('src_lamatemple','official','雍和宫官网','https://www.yonghegong.cn/','开放时间、门票','按公开信息整理，未逐条核对官网，见 docs/data-verification.md');
INSERT INTO "sources" VALUES('src_yuanmingyuan','official','圆明园遗址公园官网','http://www.yuanmingyuanpark.cn/','淡季开放时间、门票','按公开信息整理，未逐条核对官网，见 docs/data-verification.md');
INSERT INTO "sources" VALUES('src_cstm','official','中国科学技术馆官网','https://www.cstm.org.cn/','开放时间、周一闭馆、门票','按公开信息整理，未逐条核对官网，见 docs/data-verification.md');
INSERT INTO "sources" VALUES('src_hzbg','official','杭州植物园官网','http://www.hzbg.cn/','开放时间、门票','按公开信息整理，未逐条核对官网，见 docs/data-verification.md');
INSERT INTO "sources" VALUES('src_silkmuseum','official','中国丝绸博物馆官网','https://www.chinasilkmuseum.com/','开放时间、周一闭馆、免费','按公开信息整理，未逐条核对官网，见 docs/data-verification.md');
INSERT INTO "sources" VALUES('src_songcheng','official','宋城景区官网','https://www.songcn.com/','营业时间、门票（含演出）','按公开信息整理，未逐条核对官网，见 docs/data-verification.md');
INSERT INTO "sources" VALUES('src_tokyotower','official','东京塔官网','https://www.tokyotower.co.jp/','营业时间、主展望台门票','按公开信息整理，未逐条核对官网，见 docs/data-verification.md');
INSERT INTO "sources" VALUES('src_miraikan','official','日本科学未来馆官网','https://www.miraikan.jst.go.jp/','开放时间、周二闭馆、门票','按公开信息整理，未逐条核对官网，见 docs/data-verification.md');
INSERT INTO "sources" VALUES('src_shinjukugyoen','official','新宿御苑（日本环境省）','https://www.env.go.jp/garden/shinjukugyoen/','10 月–3 月开放时间、周一闭园、门票','按公开信息整理，未逐条核对官网，见 docs/data-verification.md');
INSERT INTO "sources" VALUES('src_tokyo_district','sample','东京开放街区（样例）','','银座等开放街区','开放街区无门票，营业时间指主要商户');
INSERT INTO "sources" VALUES('src_sh_district','official','上海市文化和旅游局 · 景区与街区','https://whlyj.sh.gov.cn/','外滩、南京路、田子坊、武康路等开放街区','按公开信息整理，未逐条核对官网，见 docs/data-verification.md');
INSERT INTO "sources" VALUES('src_yuyuan','official','豫园官网','https://www.yugarden.com.cn/','开放时间、门票','按公开信息整理，未逐条核对官网，见 docs/data-verification.md');
INSERT INTO "sources" VALUES('src_shmuseum','official','上海博物馆官网','https://www.shanghaimuseum.net/','人民广场馆开放时间、免费预约','按公开信息整理，未逐条核对官网，见 docs/data-verification.md');
INSERT INTO "sources" VALUES('src_orientalpearl','official','东方明珠官网','https://www.orientalpearltower.com/','营业时间、观光门票','按公开信息整理，未逐条核对官网，见 docs/data-verification.md');
INSERT INTO "sources" VALUES('src_shanghaitower','official','上海中心大厦观光厅官网','https://www.shanghaitower.com/','营业时间、观光厅门票','按公开信息整理，未逐条核对官网，见 docs/data-verification.md');
INSERT INTO "sources" VALUES('src_sstm','official','上海科技馆官网','https://www.sstm.org.cn/','开放时间、周一闭馆、门票','按公开信息整理，未逐条核对官网，见 docs/data-verification.md');
INSERT INTO "sources" VALUES('src_12306','official','中国铁路 12306 · 车次与票价查询','https://www.12306.cn/','城际高铁二等座票价区间、运行时长','班次编号为样例（非真实车次），票价取公开票价区间中的样例值');
INSERT INTO "sources" VALUES('src_flight_sample','sample','航班样例（演示数据）','','上海—东京、上海—北京航班时刻与票价','航班号为样例，价格为演示估值，非实时报价');
INSERT INTO "sources" VALUES('src_bj_taxi','official','北京市交通委员会 · 出租汽车运价','https://jtw.beijing.gov.cn/','起步价 13 元/3 km，续程 2.3 元/km','未计夜间与低速等候费');
INSERT INTO "sources" VALUES('src_bj_subway','official','北京地铁 · 计程票价规则','https://www.bjsubway.com/','6 km 内 3 元，6–12 km 4 元，12–22 km 5 元，22–32 km 6 元','按公开规则整理');
INSERT INTO "sources" VALUES('src_hz_taxi','sample','杭州出租车运价（样例）','','起步价与续程单价','取公开报道中的运价样例，以实际计价器为准');
INSERT INTO "sources" VALUES('src_hz_metro','sample','杭州地铁计程票价（样例）','https://www.hzmetro.com/','分段票价','按分段计价规则整理的样例');
INSERT INTO "sources" VALUES('src_sh_taxi','sample','上海出租车运价（样例）','','起步价与续程单价','上海仅作为出发地，规划中未使用；取公开报道中的运价样例，以实际计价器为准');
INSERT INTO "sources" VALUES('src_sh_metro','sample','上海地铁计程票价（样例）','','分段票价','上海仅作为出发地，规划中未使用；按分段计价规则整理的样例');
INSERT INTO "sources" VALUES('src_origin_fares','sample','出发城市市内运价（样例）','','广州、南京的出租车与地铁运价','这些城市仅作为出发地，规划中未使用；为满足表结构填写的样例值');
INSERT INTO "sources" VALUES('src_tokyo_taxi','official','东京出租车协会 · 运价','https://www.taxi-tokyo.or.jp/','起步约 1.096 km 500 日元，之后每 255 m 100 日元','未计时间距离并用费');
INSERT INTO "sources" VALUES('src_tokyo_metro','official','东京地铁 · 票价','https://www.tokyometro.jp/','IC 卡分段票价','取分段票价样例');
INSERT INTO "sources" VALUES('src_sample_queue','sample','排队时长样例','','工作日/周末 × 上午/午间/下午 的入场排队估值（分钟）','作者依据公开游记与平台热度整理的演示估值，非实时数据');
INSERT INTO "sources" VALUES('src_sample_walking','sample','步行强度样例','','园区内步行距离、强度等级（1 低 / 2 中 / 3 高）、是否有台阶','依据景区平面图与公开介绍估算，未实地测量');
INSERT INTO "sources" VALUES('src_sample_access','sample','无障碍 / AED / 停车标注样例','','轮椅通行、无障碍厕所、AED、停车场、电梯、休息座椅','依据场馆公开服务介绍整理，未实地核验；出行前请致电场馆确认');
INSERT INTO "sources" VALUES('src_sample_weather','sample','天气样例（演示数据）','','2026-11-14 至 2026-12-13 逐日天气','演示用模拟天气，非真实预报；接入真实天气接口时替换 weather 表即可');
INSERT INTO "sources" VALUES('src_sample_hotel','sample','酒店样例（虚构）','','酒店名称、位置、价格、无障碍客房、停车、AED','酒店为虚构样例，价格为演示估值');
INSERT INTO "sources" VALUES('src_sample_restaurant','sample','餐厅样例（虚构）','','餐厅名称、位置、营业时间、人均、无障碍设施','餐厅为虚构样例，人均为演示估值');
INSERT INTO "sources" VALUES('src_model_constants','constant','交通与体力模型常量（planner.py）','','步行/打车/地铁/自驾速度、绕行系数、行动不便者步速、休息时长','写在代码常量中，可审查、可调整');
INSERT INTO "cities" VALUES('beijing','北京','中国','CNY',39.9087,116.3975,0,'["京菜", "烤鸭", "炸酱面"]',13.0,3.0,2.3,'src_bj_taxi','[[6, 3], [12, 4], [22, 5], [32, 6]]',1.0,'src_bj_subway');
INSERT INTO "cities" VALUES('hangzhou','杭州','中国','CNY',30.2741,120.1551,0,'["杭帮菜", "片儿川"]',13.0,3.0,2.5,'src_hz_taxi','[[4, 2], [8, 3], [12, 4], [18, 5], [24, 6]]',1.0,'src_hz_metro');
INSERT INTO "cities" VALUES('tokyo','东京','日本','JPY',35.6812,139.7671,0,'["天妇罗", "寿司", "荞麦面", "拉面", "海鲜"]',500.0,1.096,392.0,'src_tokyo_taxi','[[6, 180], [11, 210], [19, 260], [27, 300], [40, 330]]',0.0,'src_tokyo_metro');
INSERT INTO "cities" VALUES('shanghai','上海','中国','CNY',31.2304,121.4737,0,'["本帮菜"]',16.0,3.0,2.7,'src_sh_taxi','[[6, 3], [16, 4], [26, 5]]',1.0,'src_sh_metro');
INSERT INTO "cities" VALUES('guangzhou','广州','中国','CNY',23.1291,113.2644,1,'["粤菜", "早茶"]',12.0,3.0,2.6,'src_origin_fares','[[4, 2], [12, 4], [24, 6]]',1.0,'src_origin_fares');
INSERT INTO "cities" VALUES('nanjing','南京','中国','CNY',32.0603,118.7969,1,'["金陵菜", "鸭血粉丝汤"]',11.0,3.0,2.4,'src_origin_fares','[[10, 2], [16, 3], [22, 4]]',1.0,'src_origin_fares');
INSERT INTO "hubs" VALUES('bj_south','beijing','北京南站','rail',39.8652,116.3786);
INSERT INTO "hubs" VALUES('bj_pek','beijing','北京首都国际机场','air',40.0799,116.6031);
INSERT INTO "hubs" VALUES('hz_east','hangzhou','杭州东站','rail',30.2905,120.2125);
INSERT INTO "hubs" VALUES('hz_hgh','hangzhou','杭州萧山国际机场','air',30.2295,120.4344);
INSERT INTO "hubs" VALUES('tyo_hnd','tokyo','羽田机场','air',35.5494,139.7798);
INSERT INTO "hubs" VALUES('sh_hongqiao','shanghai','上海虹桥站','rail',31.1945,121.3203);
INSERT INTO "hubs" VALUES('sh_pvg','shanghai','上海浦东国际机场','air',31.1443,121.8083);
INSERT INTO "hubs" VALUES('gz_south','guangzhou','广州南站','rail',22.9902,113.2683);
INSERT INTO "hubs" VALUES('gz_can','guangzhou','广州白云国际机场','air',23.3924,113.2988);
INSERT INTO "hubs" VALUES('nj_south','nanjing','南京南站','rail',31.9692,118.7976);
INSERT INTO "hubs" VALUES('nj_nkg','nanjing','南京禄口国际机场','air',31.742,118.862);
INSERT INTO "pois" VALUES('bj_gugong','beijing','故宫博物院','["故宫", "紫禁城"]','东城·中轴线',39.9163,116.3972,'["历史", "古建", "博物馆"]',0,5,180,'08:30','16:30','15:30','[0]','淡季时间；周一闭馆（法定节假日除外）；需提前实名预约','src_dpm',40.0,20.0,20.0,'淡季票价；未成年人/学生半价示意','src_dpm',3,3500,1,'中轴线南北约 1 km，常规游览步行 3 km 以上，砖石地面','src_sample_walking',1,1,1,0,0,1,'中轴线设无障碍坡道，可免费借用轮椅；周边无社会停车场','src_sample_access');
INSERT INTO "pois" VALUES('bj_chnmuseum','beijing','中国国家博物馆','["国博", "国家博物馆"]','东城·天安门广场东侧',39.905,116.401,'["历史", "博物馆", "亲子"]',1,5,150,'09:00','17:00','16:00','[0]','周一闭馆；需提前预约','src_chnmuseum',0.0,0.0,0.0,'免费预约参观','src_chnmuseum',2,1800,0,'馆内平地，展厅间有电梯','src_sample_walking',1,1,1,0,1,1,'提供轮椅借用与无障碍电梯；无对外停车场','src_sample_access');
INSERT INTO "pois" VALUES('bj_tiantan','beijing','天坛公园','["天坛", "祈年殿"]','东城·天坛',39.8822,116.4066,'["历史", "古建", "公园"]',0,5,120,'08:00','17:00','16:30','[]','淡季景点开放时间（公园更早开门）','src_bjparks',28.0,14.0,14.0,'淡季联票','src_bjparks',2,2500,1,'丹陛桥平缓，祈年殿、圜丘有台阶','src_sample_walking',1,1,1,1,0,1,'东门、南门附近有停车场；园内有电瓶车','src_sample_access');
INSERT INTO "pois" VALUES('bj_summerpalace','beijing','颐和园','["颐和园", "昆明湖"]','海淀·西北郊',39.9999,116.2755,'["历史", "自然", "园林", "公园"]',0,5,180,'06:30','18:00','17:00','[]','淡季开放时间','src_bjparks',20.0,10.0,10.0,'淡季大门票','src_bjparks',3,4000,1,'园区大，万寿山登高台阶多；长廊段平缓','src_sample_walking',1,1,1,1,0,1,'北宫门、新建宫门有停车场；长廊、湖岸可轮椅通行','src_sample_access');
INSERT INTO "pois" VALUES('bj_jingshan','beijing','景山公园','["景山", "万春亭"]','西城·故宫北侧',39.9255,116.397,'["历史", "观景", "公园"]',0,4,60,'06:30','20:00','19:30','[]','淡季开放时间','src_bjparks',2.0,1.0,1.0,'门票','src_bjparks',3,1200,1,'登万春亭需爬坡台阶约 45 m 高差','src_sample_walking',0,1,0,0,0,1,'登顶段无法轮椅通行','src_sample_access');
INSERT INTO "pois" VALUES('bj_beihai','beijing','北海公园','["北海", "白塔"]','西城·北海',39.9254,116.3893,'["历史", "园林", "自然", "公园"]',0,4,90,'06:30','20:00','19:30','[]','淡季开放时间','src_bjparks',5.0,3.0,3.0,'淡季门票','src_bjparks',2,2000,0,'环湖平路为主，琼华岛白塔有台阶','src_sample_walking',1,1,1,1,0,1,'环湖路段平缓；东门附近有停车场','src_sample_access');
INSERT INTO "pois" VALUES('bj_shichahai','beijing','什刹海','["什刹海", "后海", "烟袋斜街"]','西城·什刹海',39.9405,116.3864,'["街区", "美食", "夜景", "胡同"]',0,4,90,'00:00','23:59','23:00','[]','开放街区，商户约 10:00–22:00','src_bj_district',0.0,0.0,0.0,'免费开放街区','src_bj_district',2,2000,0,'环湖平路，胡同路面略不平','src_sample_walking',1,1,0,1,0,1,'沿湖有公共厕所与座椅；周边停车位紧张','src_sample_access');
INSERT INTO "pois" VALUES('bj_nanluogu','beijing','南锣鼓巷','["南锣鼓巷", "南锣"]','东城·交道口',39.937,116.403,'["街区", "美食", "胡同", "购物"]',0,3,60,'00:00','23:59','22:00','[]','开放街区，商户约 10:00–22:00','src_bj_district',0.0,0.0,0.0,'免费开放街区','src_bj_district',1,800,0,'全长约 800 m 平路','src_sample_walking',1,1,0,0,0,0,'巷内人多时轮椅通行较慢；无停车场','src_sample_access');
INSERT INTO "pois" VALUES('bj_capmuseum','beijing','首都博物馆','["首博", "首都博物馆"]','西城·复兴门外',39.9056,116.342,'["历史", "博物馆", "亲子"]',1,4,120,'09:00','17:00','16:00','[0]','周一闭馆；需预约','src_capmuseum',0.0,0.0,0.0,'免费预约参观','src_capmuseum',1,1200,0,'馆内平地，展层间有电梯','src_sample_walking',1,1,1,1,1,1,'地下停车场；提供轮椅借用','src_sample_access');
INSERT INTO "pois" VALUES('bj_798','beijing','798 艺术区','["798", "798艺术区"]','朝阳·酒仙桥',39.984,116.495,'["艺术", "展览", "购物"]',0,4,120,'10:00','18:00','17:30','[0]','园区全天开放，多数画廊周一休息','src_bj_district',0.0,0.0,0.0,'园区免费，个别展览另收费','src_bj_district',2,2000,0,'园区平路','src_sample_walking',1,1,0,1,0,1,'园区设收费停车场','src_sample_access');
INSERT INTO "pois" VALUES('hz_duanqiao','hangzhou','西湖·断桥白堤','["西湖", "断桥", "白堤"]','西湖·北山街',30.2588,120.1511,'["自然", "湖景", "公园"]',0,5,75,'00:00','23:59','23:00','[]','免费开放区域','src_hz_westlake',0.0,0.0,0.0,'免费','src_hz_westlake',2,1500,0,'白堤全长约 1 km，平路','src_sample_walking',1,1,1,0,0,1,'沿湖设公共厕所与 AED 点位；北山街限行，停车难','src_sample_access');
INSERT INTO "pois" VALUES('hz_leifeng','hangzhou','雷峰塔','["雷峰塔"]','西湖·南山路',30.2311,120.1485,'["历史", "观景", "古建"]',1,4,60,'08:00','17:30','17:00','[]','11 月–次年 3 月开放时间','src_hz_westlake',40.0,20.0,20.0,'门票','src_hz_westlake',1,500,0,'有扶梯和观光电梯上塔','src_sample_walking',1,1,1,1,1,1,'塔内电梯；南山路附近有停车场','src_sample_access');
INSERT INTO "pois" VALUES('hz_lingyin','hangzhou','灵隐寺·飞来峰','["灵隐寺", "灵隐", "飞来峰"]','西湖·灵隐',30.2408,120.101,'["历史", "宗教", "自然"]',0,5,150,'07:00','18:00','17:15','[]','开放时间','src_hz_westlake',75.0,30.0,38.0,'飞来峰 45 元 + 灵隐寺香花券 30 元','src_hz_westlake',3,3000,1,'寺内殿宇依山而建，台阶较多','src_sample_walking',0,1,1,1,0,1,'殿宇间台阶多，轮椅难以通行；景区停车场','src_sample_access');
INSERT INTO "pois" VALUES('hz_zjmuseum','hangzhou','浙江省博物馆（孤山馆区）','["浙江省博物馆", "浙博", "孤山"]','西湖·孤山',30.2537,120.1458,'["历史", "博物馆", "亲子"]',1,4,90,'09:00','17:00','16:30','[0]','周一闭馆','src_zjmuseum',0.0,0.0,0.0,'免费','src_zjmuseum',1,800,0,'展馆平地','src_sample_walking',1,1,1,0,1,1,'孤山路无停车场','src_sample_access');
INSERT INTO "pois" VALUES('hz_teamuseum','hangzhou','中国茶叶博物馆（龙井馆区）','["茶叶博物馆", "茶博", "龙井"]','西湖·龙井',30.2367,120.1286,'["博物馆", "自然", "茶文化", "亲子"]',1,4,90,'09:00','16:30','16:00','[0]','周一闭馆','src_teamuseum',0.0,0.0,0.0,'免费','src_teamuseum',2,1200,1,'馆区在茶园坡地，局部台阶','src_sample_walking',1,1,0,1,0,1,'馆区停车场','src_sample_access');
INSERT INTO "pois" VALUES('hz_xixi','hangzhou','西溪国家湿地公园','["西溪", "西溪湿地"]','西湖区·西溪',30.272,120.064,'["自然", "公园", "亲子"]',0,4,150,'08:00','17:30','17:00','[]','11 月–次年 3 月开放时间','src_xixi',80.0,40.0,40.0,'门票（不含摇橹船）','src_xixi',2,2500,0,'木栈道为主，可乘电瓶船减少步行','src_sample_walking',1,1,1,1,0,1,'周家村入口停车场；主干栈道可轮椅通行','src_sample_access');
INSERT INTO "pois" VALUES('hz_hefang','hangzhou','河坊街','["河坊街", "清河坊"]','上城·吴山',30.242,120.17,'["街区", "美食", "购物", "历史"]',0,3,75,'09:00','22:00','21:30','[]','商户营业时间','src_hz_westlake',0.0,0.0,0.0,'免费开放街区','src_hz_westlake',1,1000,0,'步行街平路','src_sample_walking',1,1,0,1,0,1,'吴山广场地下停车场','src_sample_access');
INSERT INTO "pois" VALUES('hz_sudi','hangzhou','苏堤春晓','["苏堤"]','西湖·苏堤',30.245,120.142,'["自然", "湖景", "公园"]',0,4,75,'00:00','23:59','23:00','[]','免费开放区域','src_hz_westlake',0.0,0.0,0.0,'免费','src_hz_westlake',3,2800,1,'全长约 2.8 km，六座拱桥有坡度','src_sample_walking',0,1,0,0,0,1,'拱桥坡陡，轮椅不便','src_sample_access');
INSERT INTO "pois" VALUES('tyo_sensoji','tokyo','浅草寺','["浅草寺", "浅草", "雷门"]','台东区·浅草',35.7148,139.7967,'["历史", "宗教", "街区", "美食"]',0,5,75,'06:30','17:00','16:45','[]','本堂 10 月–次年 3 月开放时间，境内全天开放','src_sensoji',0.0,0.0,0.0,'免费参拜','src_sensoji',1,800,0,'仲见世商店街到本堂约 250 m 平路','src_sample_walking',1,1,1,0,1,1,'本堂侧设电梯；周边为收费停车场','src_sample_access');
INSERT INTO "pois" VALUES('tyo_skytree','tokyo','东京晴空塔','["晴空塔", "天空树", "Skytree"]','墨田区·押上',35.7101,139.8107,'["观景", "夜景", "购物", "亲子"]',1,5,90,'10:00','22:00','21:00','[]','天望甲板营业时间','src_skytree',2400.0,2400.0,950.0,'天望甲板工作日当日票样例','src_skytree',1,600,0,'全程电梯','src_sample_walking',1,1,1,1,1,1,'东京晴空街道停车场；无障碍专用通道','src_sample_access');
INSERT INTO "pois" VALUES('tyo_meiji','tokyo','明治神宫','["明治神宫", "明治神宮"]','涩谷区·原宿',35.6764,139.6993,'["历史", "宗教", "自然", "公园"]',0,4,75,'06:20','16:20','16:00','[]','随日出日落调整，取 11 月样例','src_meiji',0.0,0.0,0.0,'免费参拜','src_meiji',2,2000,0,'鸟居至本殿约 1 km 砂石路','src_sample_walking',1,1,1,1,0,1,'砂石路面轮椅较费力；设参拜者停车场','src_sample_access');
INSERT INTO "pois" VALUES('tyo_ueno','tokyo','上野恩赐公园','["上野公园", "上野"]','台东区·上野',35.7156,139.7745,'["自然", "公园", "亲子"]',0,4,60,'05:00','23:00','22:30','[]','开放时间','src_tokyo_parks',0.0,0.0,0.0,'免费入园','src_tokyo_parks',2,1500,0,'园内平路','src_sample_walking',1,1,1,0,0,1,'园内多处无障碍厕所','src_sample_access');
INSERT INTO "pois" VALUES('tyo_tnm','tokyo','东京国立博物馆','["东京国立博物馆", "东博"]','台东区·上野',35.7188,139.7765,'["历史", "博物馆", "艺术"]',1,5,120,'09:30','17:00','16:30','[0]','周一闭馆','src_tnm',1000.0,0.0,0.0,'综合文化展；未满 18 岁及 70 岁以上免费','src_tnm',2,1500,0,'多栋展馆之间需步行','src_sample_walking',1,1,1,0,1,1,'提供轮椅借用；无一般停车场','src_sample_access');
INSERT INTO "pois" VALUES('tyo_teamlab','tokyo','teamLab Planets TOKYO','["teamLab", "teamlab", "丰洲"]','江东区·丰洲',35.6491,139.7898,'["艺术", "展览", "亲子"]',1,5,90,'09:00','22:00','21:00','[]','营业时间（偶有临时休馆）','src_teamlab',3800.0,3800.0,1500.0,'当日票样例','src_teamlab',2,800,0,'需赤足，部分区域涉水','src_sample_walking',1,1,1,1,0,0,'涉水区轮椅需走专用路线','src_sample_access');
INSERT INTO "pois" VALUES('tyo_shibuyasky','tokyo','SHIBUYA SKY','["涩谷SKY", "SHIBUYA SKY", "涩谷"]','涩谷区·涩谷站',35.6585,139.7022,'["观景", "夜景", "购物"]',1,4,60,'10:00','22:30','21:20','[]','营业时间','src_shibuya_sky',2500.0,2500.0,1200.0,'当日票样例','src_shibuya_sky',1,400,0,'电梯直达','src_sample_walking',1,1,1,1,1,1,'屋顶强风时关闭露天区域','src_sample_access');
INSERT INTO "pois" VALUES('tyo_tsukiji','tokyo','筑地场外市场','["筑地", "筑地市场"]','中央区·筑地',35.6655,139.7707,'["美食", "街区", "购物"]',0,4,75,'07:00','14:00','13:30','[6, 2]','周日及部分周三休市（按休市处理）','src_tsukiji',0.0,0.0,0.0,'免费','src_tsukiji',2,1000,0,'巷道狭窄拥挤','src_sample_walking',0,1,0,0,0,0,'巷道狭窄，轮椅不便','src_sample_access');
INSERT INTO "pois" VALUES('bj_lamatemple','beijing','雍和宫','["雍和宫"]','东城·雍和宫',39.947,116.417,'["历史", "宗教", "古建"]',0,4,90,'09:00','16:30','16:00','[]','11 月–次年 3 月开放时间','src_lamatemple',25.0,13.0,13.0,'门票','src_lamatemple',2,1200,1,'殿宇间有门槛和台阶','src_sample_walking',0,1,1,0,0,1,'门槛较多，轮椅通行不便；周边停车困难','src_sample_access');
INSERT INTO "pois" VALUES('bj_yuanmingyuan','beijing','圆明园遗址公园','["圆明园"]','海淀·圆明园',40.008,116.298,'["历史", "自然", "公园"]',0,4,150,'07:00','17:30','16:30','[]','淡季开放时间','src_yuanmingyuan',10.0,5.0,5.0,'大门票（西洋楼遗址另收费）','src_yuanmingyuan',3,4000,0,'园区面积大，步行距离长；可乘电瓶车','src_sample_walking',1,1,1,1,0,1,'主干道可轮椅通行；南门、东门有停车场','src_sample_access');
INSERT INTO "pois" VALUES('bj_cstm','beijing','中国科学技术馆','["科技馆", "中国科技馆"]','朝阳·奥林匹克公园',40.004,116.392,'["博物馆", "亲子", "科学"]',1,4,150,'09:30','17:00','16:00','[0]','周一闭馆；需预约','src_cstm',30.0,15.0,15.0,'主展厅门票','src_cstm',2,1500,0,'馆内平地，楼层间有电梯','src_sample_walking',1,1,1,1,1,1,'提供轮椅借用；地下停车场','src_sample_access');
INSERT INTO "pois" VALUES('bj_qianmen','beijing','前门大街','["前门", "大栅栏"]','东城·前门',39.896,116.398,'["街区", "美食", "购物", "历史"]',0,3,60,'00:00','23:59','22:00','[]','开放街区，商户约 10:00–22:00','src_bj_district',0.0,0.0,0.0,'免费开放街区','src_bj_district',1,900,0,'步行街平路','src_sample_walking',1,1,0,0,0,1,'步行街平整；周边停车紧张','src_sample_access');
INSERT INTO "pois" VALUES('hz_botanical','hangzhou','杭州植物园','["植物园"]','西湖·玉泉',30.256,120.126,'["自然", "公园", "亲子"]',0,4,90,'07:00','17:30','17:00','[]','开放时间','src_hzbg',10.0,5.0,5.0,'门票','src_hzbg',2,2000,0,'园内道路平缓，局部坡道','src_sample_walking',1,1,0,1,0,1,'桃源岭、玉泉门口有停车场','src_sample_access');
INSERT INTO "pois" VALUES('hz_silkmuseum','hangzhou','中国丝绸博物馆','["丝绸博物馆", "丝博"]','西湖·玉皇山',30.226,120.155,'["博物馆", "历史", "艺术"]',1,4,90,'09:00','17:00','16:30','[0]','周一闭馆','src_silkmuseum',0.0,0.0,0.0,'免费','src_silkmuseum',1,900,0,'展馆平地','src_sample_walking',1,1,1,1,1,1,'馆区停车场；提供轮椅借用','src_sample_access');
INSERT INTO "pois" VALUES('hz_songcheng','hangzhou','宋城','["宋城", "宋城千古情"]','西湖区·之江',30.174,120.105,'["历史", "演出", "亲子"]',0,4,180,'10:00','21:00','19:30','[]','营业时间（演出场次以当日为准）','src_songcheng',320.0,320.0,220.0,'含《宋城千古情》演出的样例价','src_songcheng',2,2000,1,'仿古街区，部分台阶','src_sample_walking',1,1,1,1,0,1,'景区大型停车场','src_sample_access');
INSERT INTO "pois" VALUES('hz_hubin','hangzhou','湖滨步行街','["湖滨", "湖滨步行街"]','上城·湖滨',30.258,120.165,'["街区", "购物", "美食", "湖景"]',0,3,60,'00:00','23:59','22:00','[]','开放街区，商户约 10:00–22:00','src_hz_westlake',0.0,0.0,0.0,'免费开放街区','src_hz_westlake',1,800,0,'步行街平路，紧邻西湖','src_sample_walking',1,1,1,1,0,1,'湖滨银泰地下停车场','src_sample_access');
INSERT INTO "pois" VALUES('tyo_tokyotower','tokyo','东京塔','["东京塔", "東京タワー"]','港区·芝公园',35.6586,139.7454,'["观景", "夜景", "亲子"]',1,4,60,'09:00','23:00','22:30','[]','主展望台营业时间','src_tokyotower',1200.0,1200.0,700.0,'主展望台当日票样例','src_tokyotower',1,400,0,'电梯直达','src_sample_walking',1,1,1,1,1,1,'塔下有收费停车场','src_sample_access');
INSERT INTO "pois" VALUES('tyo_ginza','tokyo','银座','["银座", "銀座"]','中央区·银座',35.6717,139.765,'["购物", "美食", "街区"]',0,4,90,'00:00','23:59','21:00','[]','开放街区，商户约 11:00–20:00；周末中央通步行者天国','src_tokyo_district',0.0,0.0,0.0,'免费开放街区','src_tokyo_district',1,1500,0,'平整人行道','src_sample_walking',1,1,1,1,1,1,'百货商场内有无障碍厕所与停车场','src_sample_access');
INSERT INTO "pois" VALUES('tyo_miraikan','tokyo','日本科学未来馆','["未来馆", "Miraikan"]','江东区·台场',35.6192,139.7764,'["博物馆", "科学", "亲子"]',1,4,120,'10:00','17:00','16:30','[1]','周二闭馆','src_miraikan',630.0,630.0,210.0,'常设展门票','src_miraikan',1,1000,0,'馆内平地，电梯连通','src_sample_walking',1,1,1,1,1,1,'提供轮椅借用；台场周边有停车场','src_sample_access');
INSERT INTO "pois" VALUES('tyo_shinjukugyoen','tokyo','新宿御苑','["新宿御苑"]','新宿区·新宿',35.6852,139.7101,'["自然", "公园", "园林"]',0,4,90,'09:00','16:00','15:30','[0]','10 月–次年 3 月开放时间；周一闭园','src_shinjukugyoen',500.0,250.0,0.0,'门票（儿童与长者优惠为样例）','src_shinjukugyoen',2,2500,0,'园内道路平坦，面积较大','src_sample_walking',1,1,1,1,0,1,'大木户门旁有收费停车场','src_sample_access');
INSERT INTO "pois" VALUES('sh_bund','shanghai','外滩','["外滩"]','黄浦·中山东一路',31.24,121.49,'["历史", "夜景", "观景", "街区"]',0,5,75,'00:00','23:59','23:00','[]','开放区域','src_sh_district',0.0,0.0,0.0,'免费','src_sh_district',2,1500,1,'观景平台需上台阶，平台上为平路','src_sample_walking',1,1,1,0,0,1,'观景平台有坡道；周边停车困难','src_sample_access');
INSERT INTO "pois" VALUES('sh_yuyuan','shanghai','豫园','["豫园", "城隍庙"]','黄浦·老城厢',31.2272,121.4921,'["历史", "园林", "古建"]',0,4,90,'09:00','16:30','16:00','[]','淡季开放时间','src_yuyuan',30.0,15.0,15.0,'淡季门票','src_yuyuan',2,1200,1,'园林内假山、台阶、门槛较多','src_sample_walking',0,1,0,0,0,1,'园林内轮椅不便；周边为老城厢，停车困难','src_sample_access');
INSERT INTO "pois" VALUES('sh_museum','shanghai','上海博物馆（人民广场馆）','["上海博物馆", "上博"]','黄浦·人民广场',31.2286,121.4752,'["博物馆", "历史", "艺术"]',1,5,120,'09:00','17:00','16:00','[]','需预约；节假日安排以官网为准','src_shmuseum',0.0,0.0,0.0,'免费预约参观','src_shmuseum',1,1200,0,'馆内平地，楼层间有电梯','src_sample_walking',1,1,1,0,1,1,'提供轮椅借用；人民广场地下停车场需步行','src_sample_access');
INSERT INTO "pois" VALUES('sh_pearl','shanghai','东方明珠','["东方明珠", "明珠塔"]','浦东·陆家嘴',31.2397,121.4998,'["观景", "夜景", "亲子"]',1,4,90,'09:00','21:00','20:30','[]','营业时间','src_orientalpearl',199.0,199.0,100.0,'观光层门票样例','src_orientalpearl',1,600,0,'电梯直达','src_sample_walking',1,1,1,1,1,1,'塔下有收费停车场','src_sample_access');
INSERT INTO "pois" VALUES('sh_tower','shanghai','上海中心大厦观光厅','["上海中心", "上海之巅"]','浦东·陆家嘴',31.2335,121.5055,'["观景", "夜景"]',1,4,75,'09:00','21:00','20:00','[]','营业时间','src_shanghaitower',180.0,180.0,90.0,'观光厅门票样例','src_shanghaitower',1,500,0,'超高速电梯直达','src_sample_walking',1,1,1,1,1,1,'大厦地下停车场','src_sample_access');
INSERT INTO "pois" VALUES('sh_sstm','shanghai','上海科技馆','["科技馆", "上海科技馆"]','浦东·世纪广场',31.2195,121.5434,'["博物馆", "科学", "亲子"]',1,4,150,'09:00','17:15','15:30','[0]','周一闭馆','src_sstm',45.0,22.0,22.0,'门票','src_sstm',2,1800,0,'馆内平地，展区较大','src_sample_walking',1,1,1,1,1,1,'提供轮椅借用；地下停车场','src_sample_access');
INSERT INTO "pois" VALUES('sh_tianzifang','shanghai','田子坊','["田子坊"]','黄浦·泰康路',31.2084,121.469,'["街区", "艺术", "美食", "购物"]',0,3,60,'10:00','22:00','21:30','[]','商户营业时间','src_sh_district',0.0,0.0,0.0,'免费开放街区','src_sh_district',1,700,0,'石库门弄堂，路面略窄','src_sample_walking',0,1,0,0,0,0,'弄堂狭窄，轮椅不便','src_sample_access');
INSERT INTO "pois" VALUES('sh_wukang','shanghai','武康路','["武康路", "武康大楼"]','徐汇·衡复风貌区',31.2069,121.4392,'["历史", "街区", "建筑"]',0,4,75,'00:00','23:59','22:00','[]','开放街区','src_sh_district',0.0,0.0,0.0,'免费开放街区','src_sh_district',2,1800,0,'梧桐小路平缓，适合慢走','src_sample_walking',1,0,0,0,0,1,'沿街缺少公共无障碍厕所；停车困难','src_sample_access');
INSERT INTO "poi_queue" VALUES('bj_gugong','weekday','morning',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_gugong','weekday','midday',15,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_gugong','weekday','afternoon',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_gugong','weekend','morning',40,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_gugong','weekend','midday',25,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_gugong','weekend','afternoon',15,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_chnmuseum','weekday','morning',25,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_chnmuseum','weekday','midday',15,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_chnmuseum','weekday','afternoon',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_chnmuseum','weekend','morning',45,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_chnmuseum','weekend','midday',30,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_chnmuseum','weekend','afternoon',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_tiantan','weekday','morning',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_tiantan','weekday','midday',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_tiantan','weekday','afternoon',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_tiantan','weekend','morning',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_tiantan','weekend','midday',15,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_tiantan','weekend','afternoon',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_summerpalace','weekday','morning',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_summerpalace','weekday','midday',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_summerpalace','weekday','afternoon',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_summerpalace','weekend','morning',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_summerpalace','weekend','midday',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_summerpalace','weekend','afternoon',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_jingshan','weekday','morning',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_jingshan','weekday','midday',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_jingshan','weekday','afternoon',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_jingshan','weekend','morning',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_jingshan','weekend','midday',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_jingshan','weekend','afternoon',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_beihai','weekday','morning',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_beihai','weekday','midday',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_beihai','weekday','afternoon',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_beihai','weekend','morning',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_beihai','weekend','midday',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_beihai','weekend','afternoon',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_shichahai','weekday','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_shichahai','weekday','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_shichahai','weekday','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_shichahai','weekend','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_shichahai','weekend','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_shichahai','weekend','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_nanluogu','weekday','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_nanluogu','weekday','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_nanluogu','weekday','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_nanluogu','weekend','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_nanluogu','weekend','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_nanluogu','weekend','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_capmuseum','weekday','morning',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_capmuseum','weekday','midday',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_capmuseum','weekday','afternoon',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_capmuseum','weekend','morning',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_capmuseum','weekend','midday',15,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_capmuseum','weekend','afternoon',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_798','weekday','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_798','weekday','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_798','weekday','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_798','weekend','morning',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_798','weekend','midday',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_798','weekend','afternoon',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_duanqiao','weekday','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_duanqiao','weekday','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_duanqiao','weekday','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_duanqiao','weekend','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_duanqiao','weekend','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_duanqiao','weekend','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_leifeng','weekday','morning',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_leifeng','weekday','midday',15,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_leifeng','weekday','afternoon',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_leifeng','weekend','morning',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_leifeng','weekend','midday',30,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_leifeng','weekend','afternoon',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_lingyin','weekday','morning',15,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_lingyin','weekday','midday',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_lingyin','weekday','afternoon',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_lingyin','weekend','morning',30,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_lingyin','weekend','midday',40,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_lingyin','weekend','afternoon',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_zjmuseum','weekday','morning',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_zjmuseum','weekday','midday',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_zjmuseum','weekday','afternoon',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_zjmuseum','weekend','morning',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_zjmuseum','weekend','midday',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_zjmuseum','weekend','afternoon',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_teamuseum','weekday','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_teamuseum','weekday','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_teamuseum','weekday','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_teamuseum','weekend','morning',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_teamuseum','weekend','midday',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_teamuseum','weekend','afternoon',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_xixi','weekday','morning',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_xixi','weekday','midday',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_xixi','weekday','afternoon',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_xixi','weekend','morning',15,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_xixi','weekend','midday',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_xixi','weekend','afternoon',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_hefang','weekday','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_hefang','weekday','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_hefang','weekday','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_hefang','weekend','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_hefang','weekend','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_hefang','weekend','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_sudi','weekday','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_sudi','weekday','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_sudi','weekday','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_sudi','weekend','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_sudi','weekend','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_sudi','weekend','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_sensoji','weekday','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_sensoji','weekday','midday',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_sensoji','weekday','afternoon',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_sensoji','weekend','morning',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_sensoji','weekend','midday',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_sensoji','weekend','afternoon',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_skytree','weekday','morning',15,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_skytree','weekday','midday',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_skytree','weekday','afternoon',25,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_skytree','weekend','morning',30,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_skytree','weekend','midday',40,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_skytree','weekend','afternoon',45,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_meiji','weekday','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_meiji','weekday','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_meiji','weekday','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_meiji','weekend','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_meiji','weekend','midday',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_meiji','weekend','afternoon',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_ueno','weekday','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_ueno','weekday','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_ueno','weekday','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_ueno','weekend','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_ueno','weekend','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_ueno','weekend','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_tnm','weekday','morning',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_tnm','weekday','midday',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_tnm','weekday','afternoon',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_tnm','weekend','morning',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_tnm','weekend','midday',15,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_tnm','weekend','afternoon',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_teamlab','weekday','morning',15,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_teamlab','weekday','midday',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_teamlab','weekday','afternoon',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_teamlab','weekend','morning',30,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_teamlab','weekend','midday',40,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_teamlab','weekend','afternoon',40,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_shibuyasky','weekday','morning',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_shibuyasky','weekday','midday',15,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_shibuyasky','weekday','afternoon',30,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_shibuyasky','weekend','morning',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_shibuyasky','weekend','midday',30,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_shibuyasky','weekend','afternoon',45,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_tsukiji','weekday','morning',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_tsukiji','weekday','midday',15,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_tsukiji','weekday','afternoon',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_tsukiji','weekend','morning',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_tsukiji','weekend','midday',25,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_tsukiji','weekend','afternoon',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_lamatemple','weekday','morning',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_lamatemple','weekday','midday',15,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_lamatemple','weekday','afternoon',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_lamatemple','weekend','morning',25,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_lamatemple','weekend','midday',30,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_lamatemple','weekend','afternoon',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_yuanmingyuan','weekday','morning',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_yuanmingyuan','weekday','midday',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_yuanmingyuan','weekday','afternoon',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_yuanmingyuan','weekend','morning',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_yuanmingyuan','weekend','midday',15,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_yuanmingyuan','weekend','afternoon',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_cstm','weekday','morning',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_cstm','weekday','midday',15,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_cstm','weekday','afternoon',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_cstm','weekend','morning',40,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_cstm','weekend','midday',30,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_cstm','weekend','afternoon',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_qianmen','weekday','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_qianmen','weekday','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_qianmen','weekday','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_qianmen','weekend','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_qianmen','weekend','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('bj_qianmen','weekend','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_botanical','weekday','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_botanical','weekday','midday',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_botanical','weekday','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_botanical','weekend','morning',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_botanical','weekend','midday',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_botanical','weekend','afternoon',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_silkmuseum','weekday','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_silkmuseum','weekday','midday',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_silkmuseum','weekday','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_silkmuseum','weekend','morning',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_silkmuseum','weekend','midday',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_silkmuseum','weekend','afternoon',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_songcheng','weekday','morning',15,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_songcheng','weekday','midday',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_songcheng','weekday','afternoon',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_songcheng','weekend','morning',30,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_songcheng','weekend','midday',40,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_songcheng','weekend','afternoon',40,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_hubin','weekday','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_hubin','weekday','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_hubin','weekday','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_hubin','weekend','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_hubin','weekend','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('hz_hubin','weekend','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_tokyotower','weekday','morning',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_tokyotower','weekday','midday',15,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_tokyotower','weekday','afternoon',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_tokyotower','weekend','morning',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_tokyotower','weekend','midday',30,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_tokyotower','weekend','afternoon',40,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_ginza','weekday','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_ginza','weekday','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_ginza','weekday','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_ginza','weekend','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_ginza','weekend','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_ginza','weekend','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_miraikan','weekday','morning',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_miraikan','weekday','midday',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_miraikan','weekday','afternoon',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_miraikan','weekend','morning',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_miraikan','weekend','midday',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_miraikan','weekend','afternoon',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_shinjukugyoen','weekday','morning',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_shinjukugyoen','weekday','midday',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_shinjukugyoen','weekday','afternoon',5,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_shinjukugyoen','weekend','morning',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_shinjukugyoen','weekend','midday',15,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('tyo_shinjukugyoen','weekend','afternoon',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_bund','weekday','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_bund','weekday','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_bund','weekday','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_bund','weekend','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_bund','weekend','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_bund','weekend','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_yuyuan','weekday','morning',15,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_yuyuan','weekday','midday',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_yuyuan','weekday','afternoon',15,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_yuyuan','weekend','morning',30,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_yuyuan','weekend','midday',40,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_yuyuan','weekend','afternoon',30,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_museum','weekday','morning',15,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_museum','weekday','midday',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_museum','weekday','afternoon',15,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_museum','weekend','morning',30,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_museum','weekend','midday',40,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_museum','weekend','afternoon',30,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_pearl','weekday','morning',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_pearl','weekday','midday',30,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_pearl','weekday','afternoon',30,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_pearl','weekend','morning',40,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_pearl','weekend','midday',50,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_pearl','weekend','afternoon',50,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_tower','weekday','morning',15,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_tower','weekday','midday',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_tower','weekday','afternoon',25,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_tower','weekend','morning',30,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_tower','weekend','midday',40,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_tower','weekend','afternoon',45,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_sstm','weekday','morning',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_sstm','weekday','midday',15,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_sstm','weekday','afternoon',10,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_sstm','weekend','morning',40,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_sstm','weekend','midday',30,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_sstm','weekend','afternoon',20,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_tianzifang','weekday','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_tianzifang','weekday','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_tianzifang','weekday','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_tianzifang','weekend','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_tianzifang','weekend','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_tianzifang','weekend','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_wukang','weekday','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_wukang','weekday','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_wukang','weekday','afternoon',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_wukang','weekend','morning',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_wukang','weekend','midday',0,'src_sample_queue');
INSERT INTO "poi_queue" VALUES('sh_wukang','weekend','afternoon',0,'src_sample_queue');
INSERT INTO "restaurants" VALUES('r_bj_wfj','beijing','王府井·京味小馆（样例）','京菜/烤鸭',39.914,116.411,'10:30','21:30',120.0,1,1,0,1,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_bj_qm','beijing','前门·老字号面馆（样例）','炸酱面/小吃',39.899,116.398,'10:00','21:00',45.0,1,0,0,0,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_bj_sch','beijing','什刹海·湖畔饭庄（样例）','京菜',39.938,116.39,'11:00','22:00',110.0,1,1,1,0,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_bj_jingshan','beijing','景山·宫廷点心铺（样例）','点心/小吃',39.924,116.399,'09:30','20:00',60.0,1,1,0,0,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_bj_tiantan','beijing','天坛东门·家常菜馆（样例）','家常菜',39.883,116.418,'10:30','21:00',70.0,1,1,0,1,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_bj_yhy','beijing','颐和园北宫门·农家菜（样例）','农家菜',40.003,116.276,'10:30','20:30',80.0,1,1,0,1,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_bj_798','beijing','798·工厂咖啡简餐（样例）','西式简餐',39.9835,116.494,'10:00','20:00',90.0,1,1,0,1,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_bj_fxm','beijing','复兴门·素食餐厅（样例）','素食',39.907,116.346,'11:00','21:00',85.0,1,1,1,1,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_hz_gushan','hangzhou','孤山·湖畔杭帮菜（样例）','杭帮菜',30.253,120.145,'11:00','20:30',150.0,1,1,1,0,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_hz_hefang','hangzhou','河坊街·片儿川面馆（样例）','面食/小吃',30.243,120.169,'09:00','21:00',40.0,1,0,0,1,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_hz_lingyin','hangzhou','灵隐·素斋馆（样例）','素斋',30.242,120.106,'10:30','18:00',60.0,1,1,0,1,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_hz_longjing','hangzhou','龙井村·茶农菜（样例）','农家菜',30.234,120.125,'10:30','20:00',90.0,0,1,0,1,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_hz_xixi','hangzhou','西溪·湿地鱼庄（样例）','杭帮菜',30.27,120.068,'10:30','20:30',100.0,1,1,1,1,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_hz_hubin','hangzhou','湖滨·江南小厨（样例）','杭帮菜',30.257,120.163,'10:30','21:30',95.0,1,1,1,1,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_tyo_asakusa','tokyo','浅草·天妇罗食堂（样例）','天妇罗',35.712,139.796,'11:00','20:30',2200.0,1,1,0,0,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_tyo_ueno','tokyo','上野·荞麦面屋（样例）','荞麦面',35.713,139.774,'11:00','21:00',1300.0,1,1,1,0,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_tyo_shibuya','tokyo','涩谷·拉面横丁（样例）','拉面',35.659,139.701,'11:00','23:00',1200.0,1,1,1,1,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_tyo_tsukiji','tokyo','筑地·海鲜丼（样例）','海鲜',35.665,139.771,'07:00','14:00',3000.0,0,0,0,0,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_tyo_toyosu','tokyo','丰洲·寿司餐厅（样例）','寿司',35.651,139.793,'10:30','21:00',2800.0,1,1,1,1,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_tyo_harajuku','tokyo','原宿·家庭洋食（样例）','洋食',35.67,139.703,'11:00','21:30',1600.0,1,1,0,0,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_bj_yonghe','beijing','雍和宫·素斋小馆（样例）','素食',39.946,116.416,'10:30','20:30',75.0,1,1,0,0,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_bj_qmdj','beijing','前门大街·烤鸭老店（样例）','京菜/烤鸭',39.8955,116.3985,'10:30','21:30',150.0,1,1,1,1,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_hz_songcheng','hangzhou','宋城·杭帮小吃街（样例）','杭帮菜',30.1745,120.106,'10:00','20:30',70.0,1,1,1,1,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_hz_yuquan','hangzhou','玉泉·湖畔茶餐厅（样例）','杭帮菜',30.255,120.128,'10:30','20:00',85.0,1,1,0,1,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_tyo_ginza','tokyo','银座·寿司割烹（样例）','寿司',35.671,139.7655,'11:30','21:30',4500.0,1,1,1,1,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_tyo_odaiba','tokyo','台场·拉面广场（样例）','拉面',35.625,139.775,'11:00','21:00',1300.0,1,1,1,1,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_sh_yuyuan','shanghai','豫园·本帮菜馆（样例）','本帮菜',31.2265,121.4915,'10:30','21:00',130.0,1,1,0,0,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_sh_bund','shanghai','外滩·江景餐厅（样例）','本帮菜',31.2385,121.4895,'11:00','22:00',260.0,1,1,1,1,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_sh_peoples','shanghai','人民广场·小笼包店（样例）','小笼包/点心',31.23,121.476,'07:00','20:00',50.0,1,0,0,0,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_sh_lujiazui','shanghai','陆家嘴·粤菜酒家（样例）','粤菜',31.237,121.502,'11:00','21:30',180.0,1,1,1,1,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_sh_xuhui','shanghai','衡复·西式简餐（样例）','西式简餐',31.2075,121.44,'10:00','21:00',110.0,1,1,0,0,'src_sample_restaurant');
INSERT INTO "restaurants" VALUES('r_sh_sstm','shanghai','世纪广场·家常菜馆（样例）','本帮菜',31.22,121.542,'10:30','20:30',90.0,1,1,1,1,'src_sample_restaurant');
INSERT INTO "hotels" VALUES('h_bj_wfj','beijing','王府井·晨光酒店（样例）','东城·王府井',39.915,116.41,'舒适型',4.6,680.0,1,1,1,1,'src_sample_hotel');
INSERT INTO "hotels" VALUES('h_bj_qm','beijing','前门·胡同院落客栈（样例）','东城·前门',39.897,116.399,'经济型',4.4,420.0,0,0,0,0,'src_sample_hotel');
INSERT INTO "hotels" VALUES('h_bj_nz','beijing','南站·畅行酒店（样例）','丰台·北京南站',39.868,116.38,'经济型',4.2,360.0,1,1,0,1,'src_sample_hotel');
INSERT INTO "hotels" VALUES('h_hz_hb','hangzhou','湖滨·望湖酒店（样例）','上城·湖滨',30.258,120.164,'高档型',4.7,880.0,1,1,1,1,'src_sample_hotel');
INSERT INTO "hotels" VALUES('h_hz_east','hangzhou','东站·便捷酒店（样例）','上城·杭州东站',30.289,120.21,'经济型',4.3,320.0,1,1,0,1,'src_sample_hotel');
INSERT INTO "hotels" VALUES('h_tyo_asakusa','tokyo','浅草·河畔酒店（样例）','台东区·浅草',35.711,139.795,'舒适型',4.5,18000.0,1,0,1,1,'src_sample_hotel');
INSERT INTO "hotels" VALUES('h_tyo_ueno','tokyo','上野·商务酒店（样例）','台东区·上野',35.712,139.777,'经济型',4.2,12000.0,0,0,0,1,'src_sample_hotel');
INSERT INTO "hotels" VALUES('h_tyo_station','tokyo','东京站·丸之内酒店（样例）','千代田区·丸之内',35.6812,139.766,'高档型',4.8,32000.0,1,1,1,1,'src_sample_hotel');
INSERT INTO "hotels" VALUES('h_sh_bund','shanghai','外滩·江畔酒店（样例）','黄浦·外滩',31.237,121.488,'高档型',4.7,980.0,1,1,1,1,'src_sample_hotel');
INSERT INTO "hotels" VALUES('h_sh_peoples','shanghai','人民广场·城市酒店（样例）','黄浦·人民广场',31.231,121.473,'舒适型',4.5,620.0,1,0,1,1,'src_sample_hotel');
INSERT INTO "hotels" VALUES('h_sh_hongqiao','shanghai','虹桥·商旅酒店（样例）','闵行·虹桥枢纽',31.196,121.323,'经济型',4.2,380.0,1,1,0,1,'src_sample_hotel');
INSERT INTO "hotels" VALUES('h_hz_xixi','hangzhou','西溪·湿地度假酒店（样例）','西湖区·西溪',30.27,120.07,'舒适型',4.5,560.0,1,1,1,1,'src_sample_hotel');
INSERT INTO "weather" VALUES('beijing','2026-11-14','晴',0,11,8,5,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-11-15','晴',0,12,0,3,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-11-16','多云',-2,10,12,3,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-11-17','阴',-1,11,33,2,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-11-18','晴',0,10,2,2,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-11-19','小雨',-1,8,73,5,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-11-20','中雨',0,10,86,3,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-11-21','晴',0,10,7,4,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-11-22','晴',0,9,1,3,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-11-23','多云',-2,11,20,2,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-11-24','小雨',-2,6,77,4,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-11-25','晴',-3,8,2,3,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-11-26','多云',-2,10,16,5,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-11-27','晴',-3,10,9,5,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-11-28','多云',0,9,13,2,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-11-29','晴',-1,9,1,4,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-11-30','小雨',-1,7,73,3,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-12-01','晴',-3,9,9,2,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-12-02','阴',-3,10,31,4,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-12-03','小雨',-4,8,76,3,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-12-04','多云',-4,9,15,2,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-12-05','晴',-3,8,2,2,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-12-06','阴',-2,8,32,4,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-12-07','晴',-2,8,9,3,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-12-08','小雨',-4,7,74,4,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-12-09','小雨',-5,4,70,3,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-12-10','小雨',-3,4,70,5,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-12-11','晴',-3,9,1,3,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-12-12','多云',-4,5,14,2,'src_sample_weather');
INSERT INTO "weather" VALUES('beijing','2026-12-13','多云',-4,8,15,4,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-11-14','多云',7,18,20,2,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-11-15','多云',8,17,12,2,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-11-16','小雨',10,14,71,1,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-11-17','多云',8,17,13,3,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-11-18','晴',7,16,10,1,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-11-19','多云',8,16,15,3,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-11-20','多云',9,19,19,2,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-11-21','小雨',8,16,77,4,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-11-22','多云',6,17,19,3,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-11-23','晴',10,17,3,3,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-11-24','阴',7,15,32,1,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-11-25','多云',6,15,17,3,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-11-26','晴',5,15,5,3,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-11-27','晴',6,15,8,2,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-11-28','晴',5,16,6,1,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-11-29','晴',6,17,4,3,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-11-30','晴',8,17,6,3,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-12-01','多云',6,14,18,1,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-12-02','小雨',5,14,71,2,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-12-03','多云',7,17,18,1,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-12-04','晴',4,15,5,3,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-12-05','多云',7,16,16,1,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-12-06','晴',5,13,1,1,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-12-07','阴',4,14,31,2,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-12-08','多云',6,16,20,2,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-12-09','中雨',7,12,94,4,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-12-10','晴',5,13,3,4,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-12-11','小雨',6,12,75,4,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-12-12','晴',6,14,10,2,'src_sample_weather');
INSERT INTO "weather" VALUES('hangzhou','2026-12-13','多云',7,13,20,2,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-11-14','晴',10,15,8,3,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-11-15','阴',8,18,31,1,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-11-16','小雨',10,14,70,2,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-11-17','晴',10,17,10,3,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-11-18','晴',7,14,6,3,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-11-19','晴',8,15,5,3,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-11-20','晴',10,18,2,2,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-11-21','中雨',7,12,88,3,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-11-22','多云',9,14,11,1,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-11-23','阴',8,16,33,2,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-11-24','小雨',7,12,80,4,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-11-25','小雨',8,14,74,2,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-11-26','多云',6,16,15,3,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-11-27','阴',8,14,31,2,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-11-28','多云',5,16,17,1,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-11-29','晴',5,13,0,2,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-11-30','小雨',5,11,76,2,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-12-01','多云',7,15,14,1,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-12-02','多云',5,15,11,2,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-12-03','晴',5,12,8,2,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-12-04','多云',5,15,16,3,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-12-05','多云',6,13,15,3,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-12-06','晴',4,15,7,2,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-12-07','晴',6,14,0,2,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-12-08','阴',3,12,35,3,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-12-09','晴',5,12,10,3,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-12-10','小雨',4,12,76,2,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-12-11','晴',4,13,0,3,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-12-12','多云',5,15,14,3,'src_sample_weather');
INSERT INTO "weather" VALUES('tokyo','2026-12-13','多云',5,12,14,3,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-11-14','晴',10,18,7,3,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-11-15','多云',10,18,12,3,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-11-16','多云',10,16,11,4,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-11-17','小雨',9,15,71,3,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-11-18','小雨',8,16,75,2,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-11-19','多云',10,15,15,1,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-11-20','多云',8,16,10,2,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-11-21','小雨',7,16,75,2,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-11-22','晴',9,14,3,3,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-11-23','多云',8,15,17,2,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-11-24','阴',6,14,26,2,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-11-25','小雨',9,13,74,1,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-11-26','晴',6,16,2,4,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-11-27','小雨',8,12,79,2,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-11-28','多云',7,14,18,2,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-11-29','晴',6,16,7,3,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-11-30','多云',8,16,20,4,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-12-01','多云',5,13,19,3,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-12-02','晴',5,16,3,2,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-12-03','阴',8,16,25,2,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-12-04','小雨',4,13,76,1,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-12-05','多云',5,15,18,2,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-12-06','多云',4,13,14,2,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-12-07','多云',4,15,11,3,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-12-08','晴',4,15,3,3,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-12-09','中雨',5,10,92,4,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-12-10','多云',5,14,20,3,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-12-11','晴',6,13,4,1,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-12-12','多云',4,12,20,2,'src_sample_weather');
INSERT INTO "weather" VALUES('shanghai','2026-12-13','阴',4,12,26,2,'src_sample_weather');
INSERT INTO "intercity_routes" VALUES('rail_sh_hz','shanghai','hangzhou','高铁','sh_hongqiao','hz_east',50,0,73.0,73.0,37.0,'CNY','样例G-HZ','src_12306');
INSERT INTO "intercity_routes" VALUES('rail_sh_bj','shanghai','beijing','高铁','sh_hongqiao','bj_south',270,0,604.0,604.0,302.0,'CNY','样例G-BJ','src_12306');
INSERT INTO "intercity_routes" VALUES('air_sh_bj','shanghai','beijing','飞机','sh_pvg','bj_pek',135,0,1100.0,1100.0,550.0,'CNY','样例MU-BJ','src_flight_sample');
INSERT INTO "intercity_routes" VALUES('air_sh_tyo','shanghai','tokyo','飞机','sh_pvg','tyo_hnd',175,60,2600.0,2600.0,2000.0,'CNY','样例NH-TYO','src_flight_sample');
INSERT INTO "intercity_routes" VALUES('rail_hz_bj','hangzhou','beijing','高铁','hz_east','bj_south',300,0,626.0,626.0,313.0,'CNY','样例G-HB','src_12306');
INSERT INTO "intercity_routes" VALUES('air_bj_tyo','beijing','tokyo','飞机','bj_pek','tyo_hnd',200,60,2800.0,2800.0,2200.0,'CNY','样例CA-TYO','src_flight_sample');
INSERT INTO "intercity_routes" VALUES('air_hz_tyo','hangzhou','tokyo','飞机','hz_hgh','tyo_hnd',170,60,2400.0,2400.0,1800.0,'CNY','样例MU-HTY','src_flight_sample');
INSERT INTO "intercity_routes" VALUES('air_hz_bj','hangzhou','beijing','飞机','hz_hgh','bj_pek',140,0,1000.0,1000.0,500.0,'CNY','样例CA-HB','src_flight_sample');
INSERT INTO "intercity_routes" VALUES('rail_gz_bj','guangzhou','beijing','高铁','gz_south','bj_south',480,0,862.0,862.0,431.0,'CNY','样例G-GB','src_12306');
INSERT INTO "intercity_routes" VALUES('air_gz_bj','guangzhou','beijing','飞机','gz_can','bj_pek',195,0,1300.0,1300.0,650.0,'CNY','样例CZ-GB','src_flight_sample');
INSERT INTO "intercity_routes" VALUES('air_gz_hz','guangzhou','hangzhou','飞机','gz_can','hz_hgh',135,0,900.0,900.0,450.0,'CNY','样例CZ-GH','src_flight_sample');
INSERT INTO "intercity_routes" VALUES('air_gz_tyo','guangzhou','tokyo','飞机','gz_can','tyo_hnd',240,60,3000.0,3000.0,2300.0,'CNY','样例CZ-GT','src_flight_sample');
INSERT INTO "intercity_routes" VALUES('rail_nj_hz','nanjing','hangzhou','高铁','nj_south','hz_east',75,0,117.0,117.0,59.0,'CNY','样例G-NH','src_12306');
INSERT INTO "intercity_routes" VALUES('rail_nj_bj','nanjing','beijing','高铁','nj_south','bj_south',225,0,443.0,443.0,222.0,'CNY','样例G-NB','src_12306');
INSERT INTO "intercity_routes" VALUES('air_nj_tyo','nanjing','tokyo','飞机','nj_nkg','tyo_hnd',165,60,2500.0,2500.0,1900.0,'CNY','样例NH-NT','src_flight_sample');
INSERT INTO "intercity_routes" VALUES('rail_nj_sh','nanjing','shanghai','高铁','nj_south','sh_hongqiao',70,0,135.0,135.0,68.0,'CNY','样例G-NS','src_12306');
INSERT INTO "intercity_routes" VALUES('air_gz_sh','guangzhou','shanghai','飞机','gz_can','sh_pvg',140,0,1000.0,1000.0,500.0,'CNY','样例CZ-GS','src_flight_sample');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','outbound','06:50');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','outbound','07:20');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','outbound','07:45');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','outbound','08:15');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','outbound','08:40');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','outbound','09:10');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','outbound','09:40');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','outbound','10:20');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','outbound','15:30');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','outbound','16:10');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','outbound','16:45');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','outbound','17:20');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','outbound','17:55');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','outbound','18:30');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','outbound','19:05');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','outbound','19:40');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','outbound','20:20');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','outbound','21:00');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','inbound','06:50');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','inbound','07:20');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','inbound','07:45');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','inbound','08:15');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','inbound','08:40');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','inbound','09:10');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','inbound','09:40');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','inbound','10:20');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','inbound','15:30');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','inbound','16:10');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','inbound','16:45');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','inbound','17:20');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','inbound','17:55');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','inbound','18:30');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','inbound','19:05');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','inbound','19:40');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','inbound','20:20');
INSERT INTO "intercity_departures" VALUES('rail_sh_hz','inbound','21:00');
INSERT INTO "intercity_departures" VALUES('rail_sh_bj','outbound','07:00');
INSERT INTO "intercity_departures" VALUES('rail_sh_bj','outbound','08:00');
INSERT INTO "intercity_departures" VALUES('rail_sh_bj','outbound','09:00');
INSERT INTO "intercity_departures" VALUES('rail_sh_bj','outbound','10:00');
INSERT INTO "intercity_departures" VALUES('rail_sh_bj','outbound','12:00');
INSERT INTO "intercity_departures" VALUES('rail_sh_bj','outbound','13:00');
INSERT INTO "intercity_departures" VALUES('rail_sh_bj','outbound','14:00');
INSERT INTO "intercity_departures" VALUES('rail_sh_bj','outbound','15:00');
INSERT INTO "intercity_departures" VALUES('rail_sh_bj','outbound','16:00');
INSERT INTO "intercity_departures" VALUES('rail_sh_bj','outbound','17:00');
INSERT INTO "intercity_departures" VALUES('rail_sh_bj','outbound','18:00');
INSERT INTO "intercity_departures" VALUES('rail_sh_bj','outbound','19:00');
INSERT INTO "intercity_departures" VALUES('rail_sh_bj','inbound','07:00');
INSERT INTO "intercity_departures" VALUES('rail_sh_bj','inbound','08:00');
INSERT INTO "intercity_departures" VALUES('rail_sh_bj','inbound','09:00');
INSERT INTO "intercity_departures" VALUES('rail_sh_bj','inbound','10:00');
INSERT INTO "intercity_departures" VALUES('rail_sh_bj','inbound','12:00');
INSERT INTO "intercity_departures" VALUES('rail_sh_bj','inbound','13:00');
INSERT INTO "intercity_departures" VALUES('rail_sh_bj','inbound','14:00');
INSERT INTO "intercity_departures" VALUES('rail_sh_bj','inbound','15:00');
INSERT INTO "intercity_departures" VALUES('rail_sh_bj','inbound','16:00');
INSERT INTO "intercity_departures" VALUES('rail_sh_bj','inbound','17:00');
INSERT INTO "intercity_departures" VALUES('rail_sh_bj','inbound','18:00');
INSERT INTO "intercity_departures" VALUES('rail_sh_bj','inbound','19:00');
INSERT INTO "intercity_departures" VALUES('air_sh_bj','outbound','07:30');
INSERT INTO "intercity_departures" VALUES('air_sh_bj','outbound','09:30');
INSERT INTO "intercity_departures" VALUES('air_sh_bj','outbound','12:30');
INSERT INTO "intercity_departures" VALUES('air_sh_bj','outbound','14:00');
INSERT INTO "intercity_departures" VALUES('air_sh_bj','outbound','15:30');
INSERT INTO "intercity_departures" VALUES('air_sh_bj','outbound','17:00');
INSERT INTO "intercity_departures" VALUES('air_sh_bj','outbound','19:30');
INSERT INTO "intercity_departures" VALUES('air_sh_bj','inbound','07:30');
INSERT INTO "intercity_departures" VALUES('air_sh_bj','inbound','09:30');
INSERT INTO "intercity_departures" VALUES('air_sh_bj','inbound','12:30');
INSERT INTO "intercity_departures" VALUES('air_sh_bj','inbound','14:00');
INSERT INTO "intercity_departures" VALUES('air_sh_bj','inbound','15:30');
INSERT INTO "intercity_departures" VALUES('air_sh_bj','inbound','17:00');
INSERT INTO "intercity_departures" VALUES('air_sh_bj','inbound','19:30');
INSERT INTO "intercity_departures" VALUES('air_sh_tyo','outbound','08:30');
INSERT INTO "intercity_departures" VALUES('air_sh_tyo','outbound','13:00');
INSERT INTO "intercity_departures" VALUES('air_sh_tyo','outbound','14:30');
INSERT INTO "intercity_departures" VALUES('air_sh_tyo','outbound','19:00');
INSERT INTO "intercity_departures" VALUES('air_sh_tyo','inbound','08:30');
INSERT INTO "intercity_departures" VALUES('air_sh_tyo','inbound','13:00');
INSERT INTO "intercity_departures" VALUES('air_sh_tyo','inbound','14:30');
INSERT INTO "intercity_departures" VALUES('air_sh_tyo','inbound','19:00');
INSERT INTO "intercity_departures" VALUES('rail_hz_bj','outbound','07:15');
INSERT INTO "intercity_departures" VALUES('rail_hz_bj','outbound','09:15');
INSERT INTO "intercity_departures" VALUES('rail_hz_bj','outbound','11:15');
INSERT INTO "intercity_departures" VALUES('rail_hz_bj','outbound','12:30');
INSERT INTO "intercity_departures" VALUES('rail_hz_bj','outbound','14:30');
INSERT INTO "intercity_departures" VALUES('rail_hz_bj','outbound','16:30');
INSERT INTO "intercity_departures" VALUES('rail_hz_bj','inbound','07:15');
INSERT INTO "intercity_departures" VALUES('rail_hz_bj','inbound','09:15');
INSERT INTO "intercity_departures" VALUES('rail_hz_bj','inbound','11:15');
INSERT INTO "intercity_departures" VALUES('rail_hz_bj','inbound','12:30');
INSERT INTO "intercity_departures" VALUES('rail_hz_bj','inbound','14:30');
INSERT INTO "intercity_departures" VALUES('rail_hz_bj','inbound','16:30');
INSERT INTO "intercity_departures" VALUES('air_bj_tyo','outbound','08:30');
INSERT INTO "intercity_departures" VALUES('air_bj_tyo','outbound','12:30');
INSERT INTO "intercity_departures" VALUES('air_bj_tyo','outbound','13:30');
INSERT INTO "intercity_departures" VALUES('air_bj_tyo','outbound','17:30');
INSERT INTO "intercity_departures" VALUES('air_bj_tyo','inbound','08:30');
INSERT INTO "intercity_departures" VALUES('air_bj_tyo','inbound','12:30');
INSERT INTO "intercity_departures" VALUES('air_bj_tyo','inbound','13:30');
INSERT INTO "intercity_departures" VALUES('air_bj_tyo','inbound','17:30');
INSERT INTO "intercity_departures" VALUES('air_hz_tyo','outbound','09:00');
INSERT INTO "intercity_departures" VALUES('air_hz_tyo','outbound','13:00');
INSERT INTO "intercity_departures" VALUES('air_hz_tyo','outbound','14:00');
INSERT INTO "intercity_departures" VALUES('air_hz_tyo','outbound','18:30');
INSERT INTO "intercity_departures" VALUES('air_hz_tyo','inbound','09:00');
INSERT INTO "intercity_departures" VALUES('air_hz_tyo','inbound','13:00');
INSERT INTO "intercity_departures" VALUES('air_hz_tyo','inbound','14:00');
INSERT INTO "intercity_departures" VALUES('air_hz_tyo','inbound','18:30');
INSERT INTO "intercity_departures" VALUES('air_hz_bj','outbound','07:40');
INSERT INTO "intercity_departures" VALUES('air_hz_bj','outbound','09:30');
INSERT INTO "intercity_departures" VALUES('air_hz_bj','outbound','11:40');
INSERT INTO "intercity_departures" VALUES('air_hz_bj','outbound','14:30');
INSERT INTO "intercity_departures" VALUES('air_hz_bj','outbound','16:40');
INSERT INTO "intercity_departures" VALUES('air_hz_bj','outbound','19:30');
INSERT INTO "intercity_departures" VALUES('air_hz_bj','inbound','07:40');
INSERT INTO "intercity_departures" VALUES('air_hz_bj','inbound','09:30');
INSERT INTO "intercity_departures" VALUES('air_hz_bj','inbound','11:40');
INSERT INTO "intercity_departures" VALUES('air_hz_bj','inbound','14:30');
INSERT INTO "intercity_departures" VALUES('air_hz_bj','inbound','16:40');
INSERT INTO "intercity_departures" VALUES('air_hz_bj','inbound','19:30');
INSERT INTO "intercity_departures" VALUES('rail_gz_bj','outbound','07:00');
INSERT INTO "intercity_departures" VALUES('rail_gz_bj','outbound','08:00');
INSERT INTO "intercity_departures" VALUES('rail_gz_bj','outbound','10:00');
INSERT INTO "intercity_departures" VALUES('rail_gz_bj','outbound','13:00');
INSERT INTO "intercity_departures" VALUES('rail_gz_bj','inbound','07:00');
INSERT INTO "intercity_departures" VALUES('rail_gz_bj','inbound','08:00');
INSERT INTO "intercity_departures" VALUES('rail_gz_bj','inbound','10:00');
INSERT INTO "intercity_departures" VALUES('rail_gz_bj','inbound','13:00');
INSERT INTO "intercity_departures" VALUES('air_gz_bj','outbound','07:30');
INSERT INTO "intercity_departures" VALUES('air_gz_bj','outbound','10:30');
INSERT INTO "intercity_departures" VALUES('air_gz_bj','outbound','11:00');
INSERT INTO "intercity_departures" VALUES('air_gz_bj','outbound','14:30');
INSERT INTO "intercity_departures" VALUES('air_gz_bj','outbound','15:00');
INSERT INTO "intercity_departures" VALUES('air_gz_bj','outbound','19:00');
INSERT INTO "intercity_departures" VALUES('air_gz_bj','inbound','07:30');
INSERT INTO "intercity_departures" VALUES('air_gz_bj','inbound','10:30');
INSERT INTO "intercity_departures" VALUES('air_gz_bj','inbound','11:00');
INSERT INTO "intercity_departures" VALUES('air_gz_bj','inbound','14:30');
INSERT INTO "intercity_departures" VALUES('air_gz_bj','inbound','15:00');
INSERT INTO "intercity_departures" VALUES('air_gz_bj','inbound','19:00');
INSERT INTO "intercity_departures" VALUES('air_gz_hz','outbound','07:20');
INSERT INTO "intercity_departures" VALUES('air_gz_hz','outbound','10:30');
INSERT INTO "intercity_departures" VALUES('air_gz_hz','outbound','12:20');
INSERT INTO "intercity_departures" VALUES('air_gz_hz','outbound','15:30');
INSERT INTO "intercity_departures" VALUES('air_gz_hz','outbound','17:20');
INSERT INTO "intercity_departures" VALUES('air_gz_hz','outbound','20:00');
INSERT INTO "intercity_departures" VALUES('air_gz_hz','inbound','07:20');
INSERT INTO "intercity_departures" VALUES('air_gz_hz','inbound','10:30');
INSERT INTO "intercity_departures" VALUES('air_gz_hz','inbound','12:20');
INSERT INTO "intercity_departures" VALUES('air_gz_hz','inbound','15:30');
INSERT INTO "intercity_departures" VALUES('air_gz_hz','inbound','17:20');
INSERT INTO "intercity_departures" VALUES('air_gz_hz','inbound','20:00');
INSERT INTO "intercity_departures" VALUES('air_gz_tyo','outbound','08:00');
INSERT INTO "intercity_departures" VALUES('air_gz_tyo','outbound','13:30');
INSERT INTO "intercity_departures" VALUES('air_gz_tyo','outbound','14:00');
INSERT INTO "intercity_departures" VALUES('air_gz_tyo','outbound','18:00');
INSERT INTO "intercity_departures" VALUES('air_gz_tyo','inbound','08:00');
INSERT INTO "intercity_departures" VALUES('air_gz_tyo','inbound','13:30');
INSERT INTO "intercity_departures" VALUES('air_gz_tyo','inbound','14:00');
INSERT INTO "intercity_departures" VALUES('air_gz_tyo','inbound','18:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_hz','outbound','06:45');
INSERT INTO "intercity_departures" VALUES('rail_nj_hz','outbound','07:15');
INSERT INTO "intercity_departures" VALUES('rail_nj_hz','outbound','07:45');
INSERT INTO "intercity_departures" VALUES('rail_nj_hz','outbound','08:20');
INSERT INTO "intercity_departures" VALUES('rail_nj_hz','outbound','09:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_hz','outbound','15:30');
INSERT INTO "intercity_departures" VALUES('rail_nj_hz','outbound','16:30');
INSERT INTO "intercity_departures" VALUES('rail_nj_hz','outbound','17:30');
INSERT INTO "intercity_departures" VALUES('rail_nj_hz','outbound','18:30');
INSERT INTO "intercity_departures" VALUES('rail_nj_hz','outbound','19:30');
INSERT INTO "intercity_departures" VALUES('rail_nj_hz','outbound','20:30');
INSERT INTO "intercity_departures" VALUES('rail_nj_hz','inbound','06:45');
INSERT INTO "intercity_departures" VALUES('rail_nj_hz','inbound','07:15');
INSERT INTO "intercity_departures" VALUES('rail_nj_hz','inbound','07:45');
INSERT INTO "intercity_departures" VALUES('rail_nj_hz','inbound','08:20');
INSERT INTO "intercity_departures" VALUES('rail_nj_hz','inbound','09:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_hz','inbound','15:30');
INSERT INTO "intercity_departures" VALUES('rail_nj_hz','inbound','16:30');
INSERT INTO "intercity_departures" VALUES('rail_nj_hz','inbound','17:30');
INSERT INTO "intercity_departures" VALUES('rail_nj_hz','inbound','18:30');
INSERT INTO "intercity_departures" VALUES('rail_nj_hz','inbound','19:30');
INSERT INTO "intercity_departures" VALUES('rail_nj_hz','inbound','20:30');
INSERT INTO "intercity_departures" VALUES('rail_nj_bj','outbound','07:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_bj','outbound','08:30');
INSERT INTO "intercity_departures" VALUES('rail_nj_bj','outbound','10:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_bj','outbound','12:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_bj','outbound','13:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_bj','outbound','14:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_bj','outbound','16:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_bj','outbound','18:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_bj','inbound','07:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_bj','inbound','08:30');
INSERT INTO "intercity_departures" VALUES('rail_nj_bj','inbound','10:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_bj','inbound','12:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_bj','inbound','13:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_bj','inbound','14:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_bj','inbound','16:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_bj','inbound','18:00');
INSERT INTO "intercity_departures" VALUES('air_nj_tyo','outbound','09:30');
INSERT INTO "intercity_departures" VALUES('air_nj_tyo','outbound','14:30');
INSERT INTO "intercity_departures" VALUES('air_nj_tyo','inbound','09:30');
INSERT INTO "intercity_departures" VALUES('air_nj_tyo','inbound','14:30');
INSERT INTO "intercity_departures" VALUES('rail_nj_sh','outbound','06:40');
INSERT INTO "intercity_departures" VALUES('rail_nj_sh','outbound','07:10');
INSERT INTO "intercity_departures" VALUES('rail_nj_sh','outbound','07:40');
INSERT INTO "intercity_departures" VALUES('rail_nj_sh','outbound','08:10');
INSERT INTO "intercity_departures" VALUES('rail_nj_sh','outbound','08:45');
INSERT INTO "intercity_departures" VALUES('rail_nj_sh','outbound','16:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_sh','outbound','17:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_sh','outbound','18:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_sh','outbound','19:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_sh','outbound','20:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_sh','outbound','21:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_sh','inbound','06:40');
INSERT INTO "intercity_departures" VALUES('rail_nj_sh','inbound','07:10');
INSERT INTO "intercity_departures" VALUES('rail_nj_sh','inbound','07:40');
INSERT INTO "intercity_departures" VALUES('rail_nj_sh','inbound','08:10');
INSERT INTO "intercity_departures" VALUES('rail_nj_sh','inbound','08:45');
INSERT INTO "intercity_departures" VALUES('rail_nj_sh','inbound','16:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_sh','inbound','17:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_sh','inbound','18:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_sh','inbound','19:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_sh','inbound','20:00');
INSERT INTO "intercity_departures" VALUES('rail_nj_sh','inbound','21:00');
INSERT INTO "intercity_departures" VALUES('air_gz_sh','outbound','07:30');
INSERT INTO "intercity_departures" VALUES('air_gz_sh','outbound','10:00');
INSERT INTO "intercity_departures" VALUES('air_gz_sh','outbound','11:30');
INSERT INTO "intercity_departures" VALUES('air_gz_sh','outbound','15:00');
INSERT INTO "intercity_departures" VALUES('air_gz_sh','outbound','16:30');
INSERT INTO "intercity_departures" VALUES('air_gz_sh','outbound','19:30');
INSERT INTO "intercity_departures" VALUES('air_gz_sh','inbound','07:30');
INSERT INTO "intercity_departures" VALUES('air_gz_sh','inbound','10:00');
INSERT INTO "intercity_departures" VALUES('air_gz_sh','inbound','11:30');
INSERT INTO "intercity_departures" VALUES('air_gz_sh','inbound','15:00');
INSERT INTO "intercity_departures" VALUES('air_gz_sh','inbound','16:30');
INSERT INTO "intercity_departures" VALUES('air_gz_sh','inbound','19:30');
CREATE INDEX idx_pois_city ON pois(city_id);
CREATE INDEX idx_restaurants_city ON restaurants(city_id);
CREATE INDEX idx_hotels_city ON hotels(city_id);
