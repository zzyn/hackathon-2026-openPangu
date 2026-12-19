"""把广州的核对结果生成为 D1 迁移 migrations/0005_guangzhou_destination.sql（仅 Cloudflare 版）。

- 坐标、行政区、餐厅（名称、营业时间、人均）取自高德草稿 drafts/guangzhou.json（已换算为 WGS-84）
- 开放时间、闭馆日、门票、运价取自核对清单 drafts/guangzhou-review.md（每项附来源与置信度，已人工确认）
- 评分、排队、步行强度为作者估值（样例）；无障碍 / AED / 停车未核对，一律记为「无记录」
- 酒店：高德结果不可用（见核对清单），按其他城市的做法使用虚构的样例酒店
- 石室圣心大教堂暂不上线（分时段开放、临时关闭频繁，见核对清单）

核对结果有更新时（如广州塔票价），修改下面的数据后重新生成：

    python3 cloudflare/scripts/build_guangzhou_migration.py
"""
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DRAFT = ROOT / "drafts" / "guangzhou.json"
OUT = ROOT / "migrations" / "0005_guangzhou_destination.sql"

SOURCES = [
    # id, kind, title, url, covers, note
    ("src_gz_taxi", "official", "广州市发展和改革委员会 广州市交通运输局关于优化调整巡游出租汽车运价的通知（穗发改规字〔2024〕9号）",
     "https://fgw.gz.gov.cn/gkmlpt/content/9/9952/post_9952018.html", "广州巡游出租车起步价与续程单价",
     "2024-11-30 起施行；按基准价估算，未计分时段浮动（2026 年下半年早晚高峰 +10%、午间 -10%）、夜间服务费、返空费与春节附加费"),
    ("src_gz_metro", "official", "广州地铁计程票价（广州市政府门户转载广州地铁说明）",
     "https://www.gz.gov.cn/ysgz/xwdt/ysdt/content/post_10395574.html", "广州地铁单程票分段计价与封顶",
     "0–4 km 2 元；4–12 km 每 4 km 加 1 元；12–24 km 每 6 km 加 1 元；24 km 以上每 8 km 加 1 元；最高 20 元（2025-08-11）。"
     "与《广州地铁乘坐守则》（2010）分段一致；老人优待需广州优待卡，规划中不计"),
    ("src_gz_gdmuseum", "official", "广东省博物馆官网 · 参观须知", "https://www.gdmuseum.org.cn/col666/list",
     "开放时间、闭馆日、预约规则", "2026-12-20 核对"),
    ("src_gz_nanyue", "official", "南越王博物院官网 · 2026 年王墓展区参观指南",
     "https://www.nywmuseum.org.cn/News/Details/tzgg?nid=12532", "王墓展区开放时间、闭馆日、门票与优惠",
     "2025-12-25 发布；高德写「16:45 停止入场」，以官网 17:00 为准"),
    ("src_gz_chenclan", "official", "广州市备案博物馆参观信息表（2024 年 6 月）及 2026 年报道",
     "https://www.gz.gov.cn/zwgk/zdly/shgysyjs/ggwhty/ggwh/content/post_9864493.html", "陈家祠（广东民间工艺博物馆）开放时间、闭馆日、门票",
     "开放时间与高德一致；按淡季时间（10/16–4/14）取值，旺季闭馆延后半小时；票价来源为 2024 年政府表"),
    ("src_gz_zhongshan", "official", "越秀区人民政府 · 广州中山纪念堂介绍",
     "https://www.yuexiu.gov.cn/zjyx/yxjd/gzjdgms/content/post_8659223.html", "中山纪念堂开放时间与大堂门票",
     "2026-01-29；停止售票时间与优惠对象来自本地宝、携程（较可信）"),
    ("src_gz_haizhu", "official", "海珠区人民政府 · 海珠国家湿地公园开放信息",
     "https://www.haizhu.gov.cn/zwgk/wgk/fwgk/content/post_8799689.html", "湿地一期 / 二期开放时间、闭园日",
     "2025-12-24 景区信息表与高德一致（09:00–17:00），另一份区政府稿写 18:00，取保守值；票价来自第三方（较可信）"),
    ("src_gz_zoo", "official", "广州市文化广电旅游局 · 广州动物园门票信息",
     "https://www.gz.gov.cn/zt/jrshts/2025n/2025nydj/ydly/content/post_10616384.html", "广州动物园成人门票",
     "成人票已确认；开放与停止入园时间、优惠对象来自第三方（较可信），儿童免票身高线有 1.2 / 1.3 米两种说法"),
    ("src_gz_third_party", "sample", "第三方平台交叉核对（携程、本地宝、大河票务等）与高德 POI",
     "", "广州塔、越秀公园、沙面岛、北京路、白云山、永庆坊、花城广场的开放时间与门票",
     "多个第三方来源一致但未见官方原文（广州塔官网有反爬未能访问）；广州塔 150 元与携程「120 元起」、白云山 5 元与 4 元存在出入，取较高值。"
     "2026-12-20 核对，出行前请以景区官方渠道为准"),
    ("src_amap_poi", "api", "高德地图 Web 服务 · 关键字搜索 API", "https://lbs.amap.com/api/webservice/guide/api/search",
     "广州景点坐标与所在区，以及餐厅名称、位置、营业时间、人均消费",
     "2026-12-20 抓取，坐标由 GCJ-02 换算为 WGS-84；餐厅营业时间按开门到打烊记录，部分餐厅下午有休息时段（如广州酒家 14:30–17:00）"),
]

# 24 km 以上每 8 km 加 1 元，展开到 136 km 封顶 20 元；之后不再加价（metro_extra = 0）
METRO_TIERS = [[4, 2], [8, 3], [12, 4], [18, 5], [24, 6], [32, 7], [40, 8], [48, 9], [56, 10], [64, 11], [72, 12],
               [80, 13], [88, 14], [96, 15], [104, 16], [112, 17], [120, 18], [128, 19], [136, 20]]

ALL_DAY = ("00:00", "23:59", "23:00")

# id: 名称, 别名, 室内, 评分, 游览分钟, (开, 闭, 最晚入场), 闭馆日, 开放说明, 时间来源,
#     (成人, 老人, 儿童), 票价说明, 票价来源, 步行强度, 园内步行 m, 有台阶, 步行说明, 排队(工作日, 周末)
POIS = {
    "gz_cantontower": ("广州塔", ["小蛮腰", "广州新电视塔"], True, 5, 120, ("09:30", "22:30", "22:00"), [],
                       "全年开放，22:00 停止入园", "src_gz_third_party", (150, 75, 75),
                       "433 米白云星空室内观光票；老人按 60–74 岁优待票，儿童按 6–18 岁优待票（75 岁以上、6 岁以下或 1.2 米以下免费）",
                       "src_gz_third_party", 1, 800, False, "坐电梯上塔，地面平坦", ([15, 20, 25], [30, 40, 45])),
    "gz_chenclan": ("陈家祠", ["陈氏书院", "广东民间工艺博物馆"], True, 5, 75, ("09:00", "17:30", "17:00"), [1],
                    "每周二闭馆（法定节假日除外）；淡季 10/16–4/14 时间，旺季延至 18:00", "src_gz_chenclan", (10, 5, 0),
                    "老人按 60–64 岁半价（65 岁以上免费）；1.2 米以下儿童免费，未成年人可预约 0 元票；需在公众号预约",
                    "src_gz_chenclan", 1, 600, False, "岭南祠堂建筑群，平地，有门槛", ([5, 10, 10], [15, 20, 20])),
    "gz_yuexiu": ("越秀公园", ["五羊石像", "镇海楼"], False, 4, 100, ("06:00", "22:00", "21:30"), [],
                  "全年开放", "src_gz_third_party", (0, 0, 0), "免费（园内广州博物馆镇海楼另计开放时间）",
                  "src_gz_third_party", 2, 2500, True, "七座山岗与三个人工湖，上镇海楼需爬坡", ([0, 0, 0], [0, 0, 0])),
    "gz_shamian": ("沙面岛", ["沙面"], False, 4, 90, ALL_DAY, [], "开放式街区，全天开放", "src_gz_third_party",
                   (0, 0, 0), "免费", "src_gz_third_party", 1, 1500, False, "欧陆风情建筑街区，平地", ([0, 0, 0], [0, 0, 0])),
    "gz_beijinglu": ("北京路步行街", ["千年古道"], False, 4, 90, ALL_DAY, [], "开放式街区，商铺营业时间各异",
                     "src_gz_third_party", (0, 0, 0), "免费；千年古道遗址在路面玻璃罩下", "src_gz_third_party", 1, 1200,
                     False, "平地步行街", ([0, 0, 0], [0, 0, 0])),
    "gz_baiyunshan": ("白云山", ["白云山风景名胜区", "摩星岭"], False, 4, 210, ("06:00", "22:00", "21:00"), [],
                      "按多数门岗时间（南门、西门 24 小时开放）", "src_gz_third_party", (5, 2.5, 2.5),
                      "大门票；老人与儿童优惠未见官方原文，按半票计；乘索道另收费", "src_gz_third_party", 3, 4000, True,
                      "山地，坡道与台阶多，可乘索道或观光车", ([0, 5, 5], [5, 10, 10])),
    "gz_gdmuseum": ("广东省博物馆", ["省博", "广东博物馆"], True, 5, 150, ("09:00", "17:00", "16:00"), [0],
                    "周一闭馆（法定节假日除外），暑期延时另行公告；需实名分时预约", "src_gz_gdmuseum", (0, 0, 0),
                    "免费，需实名分时预约（每晚 22:00 放票，可约 7 天内）", "src_gz_gdmuseum", 1, 1500, False, "馆内平地，有电梯",
                    ([5, 10, 10], [15, 20, 20])),
    "gz_nanyue": ("南越王博物院（王墓展区）", ["南越王墓", "西汉南越王博物馆"], True, 4, 90, ("09:00", "17:30", "17:00"),
                  [0], "周一闭馆（法定假期除外）；实名购票", "src_gz_nanyue", (10, 5, 0),
                  "老人按 60–64 岁半价（65 岁以上免费）；18 岁以下免费；墓室下层需另行预约", "src_gz_nanyue", 2, 800, True,
                  "建在象岗山上，有台阶和坡道，进墓室需下台阶", ([0, 5, 5], [10, 10, 10])),
    "gz_yongqingfang": ("永庆坊", ["西关永庆坊", "恩宁路"], False, 4, 90, ALL_DAY, [], "开放式街区，全天开放",
                        "src_gz_third_party", (0, 0, 0), "街区免费（园内粤剧艺术博物馆另有开放时间）", "src_gz_third_party",
                        1, 1200, False, "骑楼街巷，平地", ([0, 0, 0], [0, 0, 0])),
    "gz_sunyatsen": ("中山纪念堂", ["孙中山纪念堂"], True, 4, 60, ("09:00", "17:30", "16:45"), [],
                     "大堂开放时间（公园 06:00–22:00），遇演出或会议调整", "src_gz_zhongshan", (10, 5, 0),
                     "大堂门票；老人按 60–64 岁半票（65 岁以上免票），18 岁以下免票；公园免费", "src_gz_zhongshan", 1, 600,
                     True, "园区平坦，大堂入口有少量台阶", ([0, 5, 5], [5, 10, 10])),
    "gz_zoo": ("广州动物园", [], False, 4, 210, ("08:00", "18:00", "16:30"), [], "全年开放；实名分时段预约",
               "src_gz_zoo", (20, 10, 10), "老人按 60–64 岁半票（65 岁以上免票），儿童按 6–18 岁半票；海洋馆等另收费",
               "src_gz_zoo", 2, 3000, False, "主线平缓，灵长区在山坡上需爬坡", ([5, 10, 5], [15, 20, 15])),
    "gz_huacheng": ("花城广场", [], False, 4, 60, ALL_DAY, [], "户外城市广场，全天开放", "src_gz_third_party",
                    (0, 0, 0), "免费", "src_gz_third_party", 1, 1500, False, "平地，夜景佳", ([0, 0, 0], [0, 0, 0])),
    "gz_haizhu_wetland": ("海珠国家湿地公园", ["海珠湿地", "海珠湖"], False, 4, 150, ("09:00", "17:00", "16:30"), [0],
                          "一期、二期周一闭园（遇节假日顺延）；海珠湖 07:30–21:00 免费", "src_gz_haizhu", (20, 10, 10),
                          "一期、二期门票；老人按 60–64 岁半价（65 岁以上免票），儿童按 6–18 岁半价；需实名购票",
                          "src_gz_third_party", 1, 3000, False, "平地加栈道，二期有代步车", ([0, 5, 5], [10, 15, 15])),
}

# 餐厅：高德草稿中的真实餐厅（菜系按当地特色归类，营业时间按开门到打烊）。
# 下面 5 家已人工核对；草稿中追加的其他餐厅（--add-restaurants）按高德营业时间自动取值，
# 营业时间或人均缺失的不收录（不填默认值）
RESTAURANTS = {
    "r_gz_01": ("粤菜", "08:00", "21:30"),
    "r_gz_02": ("粤菜", "11:00", "21:30"),
    "r_gz_03": ("粤菜", "09:00", "21:00"),
    "r_gz_04": ("早茶", "08:00", "21:00"),
    "r_gz_05": ("早茶", "08:30", "21:00"),
}

# 酒店：虚构样例（与北京、杭州、上海一致），价格为演示估值
HOTELS = [
    ("h_gz_01", "越秀·北京路商旅酒店（样例）", "越秀·北京路", 23.1252, 113.2683, "经济型", 4.4, 260, (0, 0, 0, 1)),
    ("h_gz_02", "天河·体育中心智选酒店（样例）", "天河·体育中心", 23.1372, 113.3221, "舒适型", 4.6, 420, (1, 1, 0, 1)),
    ("h_gz_03", "珠江新城·江景国际酒店（样例）", "天河·珠江新城", 23.1183, 113.3251, "高档型", 4.8, 980, (1, 1, 1, 1)),
]

PERIODS = ("morning", "midday", "afternoon")
TEA_HOUSES = ("点都德", "陶陶居", "早茶", "茶楼", "茶居", "酒家")


def auto_restaurant(r: dict) -> "tuple[str, str, str] | None":
    """从高德营业时间取保守的开门/打烊时间；没有营业时间或人均的返回 None。

    分时段写法（如「周一至周五 11:00-…；周六至周日 10:00-…」）取各时段里最晚的开门、
    最早的打烊；跨午夜营业的记为 23:59。只有店名像茶楼且 10 点前开门的才归为早茶。
    """
    opentime = str(r["amap"].get("opentime") or "")
    if not opentime or not r.get("avg_price"):
        return None
    opens, closes = [], []
    for clause in re.split(r"[；;]", opentime):
        spans = re.findall(r"(\d{2}:\d{2})-(\d{2}:\d{2})", clause)
        if not spans:
            continue
        opens.append(min(a for a, _ in spans))
        closes.append(max("23:59" if b <= a or b == "24:00" else b for a, b in spans))
    if not opens:
        return None
    open_t, close_t = max(opens), min(closes)
    teahouse = any(k in r["name"] for k in TEA_HOUSES) and open_t <= "10:00"
    return ("早茶" if teahouse else "粤菜"), open_t, close_t


def q(value: object) -> str:
    if isinstance(value, bool):
        return "1" if value else "0"
    if isinstance(value, (int, float)):
        return repr(value)
    return "'" + str(value).replace("'", "''") + "'"


def row(table: str, values: list) -> str:
    return f"INSERT INTO {table} VALUES ({', '.join(q(v) for v in values)});"


def main() -> None:
    draft = json.loads(DRAFT.read_text(encoding="utf-8"))
    by_id = {p["id"]: p for p in draft["pois"]}
    rest_by_id = {r["id"]: r for r in draft["restaurants"]}
    lines = [
        "-- 由 scripts/build_guangzhou_migration.py 生成，请勿手改（数据依据见 drafts/guangzhou-review.md）。",
        "-- 广州升级为目的地（仅 Cloudflare 版）：官方运价、13 个景点、5 家真实餐厅（高德）、3 家样例酒店。",
        "",
    ]
    for s in SOURCES:
        lines.append(row("sources", list(s)))
    lines += [
        "",
        "UPDATE cities SET origin_only = 0, local_cuisines = " + q(json.dumps(["粤菜", "早茶"], ensure_ascii=False))
        + ", taxi_base_fare = 12, taxi_base_km = 3, taxi_per_km = 2.6, taxi_source = 'src_gz_taxi', metro_tiers = "
        + q(json.dumps(METRO_TIERS)) + ", metro_extra = 0, metro_source = 'src_gz_metro' WHERE id = 'guangzhou';",
        "UPDATE sources SET covers = '南京的出租车与地铁运价' WHERE id = 'src_origin_fares';",
        "",
    ]
    for poi_id, spec in POIS.items():
        (name, aliases, indoor, rating, visit, (open_t, close_t, last), closed, hours_note, hours_src, (adult, senior, child),
         ticket_note, ticket_src, intensity, walk_m, stairs, walk_note, (q_week, q_end)) = spec
        d = by_id[poi_id]
        lines.append(row("pois", [
            poi_id, "guangzhou", name, json.dumps(aliases, ensure_ascii=False), d["amap"].get("district", ""),
            d["lat"], d["lng"], json.dumps(d["tags"], ensure_ascii=False), indoor, rating, visit,
            open_t, close_t, last, json.dumps(closed), hours_note, hours_src,
            float(adult), float(senior), float(child), ticket_note, ticket_src,
            intensity, walk_m, stairs, walk_note, "src_sample_walking",
            False, False, False, False, False, False, "无记录：未核对无障碍、AED、停车等设施，出行前请向景区确认", "src_sample_access",
        ]))
        for day_type, minutes in (("weekday", q_week), ("weekend", q_end)):
            for period, m in zip(PERIODS, minutes):
                lines.append(row("poi_queue", [poi_id, day_type, period, m, "src_sample_queue"]))
    lines.append("")
    restaurants = dict(RESTAURANTS)
    for r in draft["restaurants"]:
        if r["id"] not in restaurants and (auto := auto_restaurant(r)):
            restaurants[r["id"]] = auto
    for rid, (cuisine, open_t, close_t) in restaurants.items():
        r = rest_by_id[rid]
        lines.append(row("restaurants", [
            rid, "guangzhou", r["name"], cuisine, r["lat"], r["lng"], open_t, close_t, float(r["avg_price"]),
            False, False, False, False, "src_amap_poi",
        ]))
    lines.append("")
    for hid, name, area, lat, lng, tier, rating, price, (room, parking, aed, elevator) in HOTELS:
        lines.append(row("hotels", [hid, "guangzhou", name, area, lat, lng, tier, rating, float(price),
                                    room, parking, aed, elevator, "src_sample_hotel"]))
    OUT.write_text("\n".join(lines) + "\n", encoding="utf-8")
    skipped = len(draft["restaurants"]) - len(restaurants)
    print(f"wrote {OUT.name}: {len(SOURCES)} sources, {len(POIS)} pois, {len(restaurants)} restaurants"
          f"（跳过 {skipped} 家缺营业时间或人均的）, {len(HOTELS)} hotels")


if __name__ == "__main__":
    main()
