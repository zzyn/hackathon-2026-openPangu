"""用高德 POI 搜索为新目的地城市生成「待核对」草稿（只用 Python 标准库）。

草稿格式与 code/data/seed/*.json 一致，另外每条带：
- review：需要人工核对的字段（高德没有、先填了保守默认值的字段）
- amap：高德原始信息（id、地址、营业时间原文、评分、人均等），便于对照核对

Key 与数字签名私钥从环境变量读取，不写进命令历史与文件：

    read -rs "AMAP_KEY?高德 Key：" && echo && read -rs "AMAP_SECRET?数字签名私钥：" && echo
    AMAP_KEY="$AMAP_KEY" AMAP_SECRET="$AMAP_SECRET" python3 cloudflare/scripts/fetch_city_draft.py guangzhou
    unset AMAP_KEY AMAP_SECRET

只重新拉取部分景点并合并进已有草稿（不重新拉取餐厅与酒店）：

    ... python3 cloudflare/scripts/fetch_city_draft.py guangzhou --only gz_chenclan,gz_nanyue

在指定景点周边 2 km 内补充餐厅（粤菜 / 早茶），追加进已有草稿：

    ... python3 cloudflare/scripts/fetch_city_draft.py guangzhou --add-restaurants

约 30 次搜索调用（基础搜索服务每月 5000 次），相邻调用间隔 0.4 秒（并发上限每秒 3 次）。
"""
import hashlib
import json
import math
import os
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

ENDPOINT = "https://restapi.amap.com/v3/place/text"
AROUND_ENDPOINT = "https://restapi.amap.com/v3/place/around"
# 景点只取「风景名胜 / 科教文化 / 公园广场」类结果，避免匹配到同名的地铁站、公交站
POI_TYPES = "110000|140000|110100"
OUT_DIR = Path(__file__).resolve().parents[1] / "drafts"

# 每个城市：景点精选清单（关键词 → 草稿 id、标签、是否室内），餐厅 / 酒店的搜索关键词
CITIES = {
    "guangzhou": {
        "name": "广州",
        "prefix": "gz",
        "pois": [
            ("广州塔", "gz_cantontower", ["观景", "夜景", "地标"], True),
            ("广东民间工艺博物馆", "gz_chenclan", ["历史", "古建", "艺术"], True),  # 陈家祠；用正式馆名避免匹配到地铁站
            ("越秀公园", "gz_yuexiu", ["自然", "公园", "历史"], False),
            ("沙面岛", "gz_shamian", ["历史", "街区", "古建"], False),
            ("北京路步行街", "gz_beijinglu", ["购物", "街区", "美食"], False),
            ("白云山风景名胜区", "gz_baiyunshan", ["自然", "观景"], False),
            ("广东省博物馆", "gz_gdmuseum", ["博物馆", "历史", "亲子"], True),
            ("西汉南越王博物馆", "gz_nanyue", ["博物馆", "历史"], True),  # 南越王博物院王墓展区（解放北路），不是王宫展区
            ("永庆坊", "gz_yongqingfang", ["街区", "历史", "美食"], False),
            ("中山纪念堂", "gz_sunyatsen", ["历史", "古建"], True),
            ("石室圣心大教堂", "gz_cathedral", ["历史", "古建"], True),
            ("广州动物园", "gz_zoo", ["亲子", "自然"], False),
            ("花城广场", "gz_huacheng", ["夜景", "公园", "地标"], False),
            ("海珠国家湿地公园", "gz_haizhu_wetland", ["自然", "湿地", "公园"], False),
        ],
        "restaurants": ["早茶", "粤菜", "广州酒家", "点都德", "陶陶居"],
        # 老城区以外的景点周边补充餐厅（规划器只在 6 km 内选餐厅）
        "restaurant_anchors": ["gz_cantontower", "gz_gdmuseum", "gz_zoo", "gz_baiyunshan", "gz_haizhu_wetland"],
        "hotels": ["经济型酒店", "四星级酒店", "五星级酒店"],
    },
}


def gcj02_to_wgs84(lat: float, lng: float) -> tuple[float, float]:
    """GCJ-02 → WGS-84（一次迭代近似，误差约 1 米；与 cloudflare/src/origins.ts 一致）。"""
    a, ee = 6378245.0, 0.00669342162296594323
    x, y = lng - 105.0, lat - 35.0
    d_lat = (-100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * math.sqrt(abs(x))
             + (20 * math.sin(6 * x * math.pi) + 20 * math.sin(2 * x * math.pi)) * 2 / 3
             + (20 * math.sin(y * math.pi) + 40 * math.sin(y / 3 * math.pi)) * 2 / 3
             + (160 * math.sin(y / 12 * math.pi) + 320 * math.sin(y * math.pi / 30)) * 2 / 3)
    d_lng = (300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * math.sqrt(abs(x))
             + (20 * math.sin(6 * x * math.pi) + 20 * math.sin(2 * x * math.pi)) * 2 / 3
             + (20 * math.sin(x * math.pi) + 40 * math.sin(x / 3 * math.pi)) * 2 / 3
             + (150 * math.sin(x / 12 * math.pi) + 300 * math.sin(x / 30 * math.pi)) * 2 / 3)
    rad = lat / 180 * math.pi
    magic = 1 - ee * math.sin(rad) ** 2
    d_lat = d_lat * 180 / ((a * (1 - ee)) / (magic * math.sqrt(magic)) * math.pi)
    d_lng = d_lng * 180 / (a / math.sqrt(magic) * math.cos(rad) * math.pi)
    return round(lat * 2 - (lat + d_lat), 5), round(lng * 2 - (lng + d_lng), 5)


def search(key: str, secret: str, endpoint: str = ENDPOINT, **params: str) -> list[dict]:
    """高德关键字 / 周边搜索（带数字签名）；返回 pois 列表。"""
    query = {"key": key, "output": "json", "extensions": "all", "offset": "10", "page": "1", **params}
    if endpoint == ENDPOINT:
        query["citylimit"] = "true"
    raw = "&".join(f"{k}={query[k]}" for k in sorted(query)) + secret
    query["sig"] = hashlib.md5(raw.encode("utf-8")).hexdigest()
    url = endpoint + "?" + urllib.parse.urlencode(query)
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "autoplan-draft/1.0"}),
                                timeout=15) as resp:
        body = json.load(resp)
    time.sleep(0.4)
    if body.get("status") != "1":
        raise SystemExit(f"高德返回错误：{body.get('infocode')} {body.get('info')}")
    return body.get("pois") or []


def amap_info(p: dict) -> dict:
    biz = p.get("biz_ext") or {}
    return {k: v for k, v in {
        "id": p.get("id"), "name": p.get("name"), "type": p.get("type"), "address": p.get("address"),
        "district": p.get("adname"), "business_area": p.get("business_area"), "location_gcj02": p.get("location"),
        "rating": biz.get("rating"), "cost": biz.get("cost"), "opentime": biz.get("opentime2") or biz.get("open_time"),
        "lowest_price": biz.get("lowest_price"), "tel": p.get("tel"),
    }.items() if v not in (None, "", [])}


def location(p: dict) -> tuple[float, float]:
    lng, lat = (float(v) for v in p["location"].split(","))
    return gcj02_to_wgs84(lat, lng)


def number(value: object, default: float) -> float:
    try:
        return float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return default


def restaurant_entry(p: dict, city_id: str, prefix: str, index: int) -> dict:
    lat, lng = location(p)
    biz = p.get("biz_ext") or {}
    return {
        "id": f"r_{prefix}_{index:02d}", "city": city_id, "name": p["name"],
        "cuisine": (p.get("type") or "").split(";")[-1] or "粤菜", "lat": lat, "lng": lng,
        "open": "10:00", "close": "21:00", "avg_price": number(biz.get("cost"), 0),
        "access": {"wheelchair": False, "accessible_toilet": False, "aed": False, "parking": False},
        "source": "src_amap_poi",
        "review": ["cuisine", "open", "close", "avg_price", "access"],
        "amap": amap_info(p),
    }


def add_restaurants(spec: dict, city_id: str, out: Path, key: str, secret: str) -> None:
    """在老城区以外的景点周边 2 km 内各补充 2 家粤菜 / 早茶餐厅（有人均消费的优先），追加进已有草稿。"""
    draft = json.loads(out.read_text(encoding="utf-8"))
    pois = {p["id"]: p for p in draft["pois"]}
    existing = {r["amap"].get("id") for r in draft["restaurants"]}
    added = 0
    for anchor in spec["restaurant_anchors"]:
        center = pois[anchor]["amap"]["location_gcj02"]
        found = search(key, secret, AROUND_ENDPOINT, location=center, radius="2000", keywords="粤菜|早茶",
                       types="050000", sortrule="weight")
        picked = 0
        for p in sorted(found, key=lambda x: (x.get("biz_ext") or {}).get("cost") in (None, "", [])):
            if picked == 2 or p["id"] in existing:
                continue
            existing.add(p["id"])
            draft["restaurants"].append(restaurant_entry(p, city_id, spec["prefix"], len(draft["restaurants"]) + 1))
            picked += 1
            added += 1
            print(f"餐厅（{pois[anchor]['name']} 周边）{p['name']}（{p.get('adname')}）")
    out.write_text(json.dumps(draft, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"已追加 {added} 家餐厅到 {out}")


def main() -> None:
    args = sys.argv[1:]
    city_id = args[0] if args and not args[0].startswith("--") else "guangzhou"
    only = set(args[args.index("--only") + 1].split(",")) if "--only" in args else set()
    spec = CITIES[city_id]
    key, secret = os.environ.get("AMAP_KEY"), os.environ.get("AMAP_SECRET")
    if not key or not secret:
        raise SystemExit("请先在环境变量中提供 AMAP_KEY 与 AMAP_SECRET（见脚本开头的说明）")
    city = spec["name"]

    out = OUT_DIR / f"{city_id}.json"
    if "--add-restaurants" in args:
        add_restaurants(spec, city_id, out, key, secret)
        return
    previous = json.loads(out.read_text(encoding="utf-8")) if only and out.exists() else None
    pois = []
    for keyword, poi_id, tags, indoor in spec["pois"]:
        if only and poi_id not in only:
            kept = next((p for p in (previous or {}).get("pois", []) if p["id"] == poi_id), None)
            if kept:
                pois.append(kept)
            continue
        found = search(key, secret, keywords=keyword, city=city, types=POI_TYPES)
        if not found:
            print(f"未找到景点：{keyword}")
            continue
        p = found[0]
        lat, lng = location(p)
        pois.append({
            "id": poi_id, "city": city_id, "name": keyword, "aliases": [], "area": p.get("adname") or "",
            "lat": lat, "lng": lng, "tags": tags, "indoor": indoor, "rating": 4, "visit_min": 90,
            "hours": {"open": "09:00", "close": "17:00", "last_entry": "16:30", "closed_weekdays": [],
                      "note": "待核对", "source": "src_gz_review"},
            "ticket": {"adult": 0, "senior": 0, "child": 0, "note": "待核对", "source": "src_gz_review"},
            "queue": {"weekday": [0, 0, 0], "weekend": [0, 0, 0], "source": "src_sample_queue"},
            "walking": {"intensity": 2, "walk_m": 1000, "stairs": False, "note": "待核对", "source": "src_sample_walking"},
            "access": {"wheelchair": False, "accessible_toilet": False, "aed": False, "parking": False,
                       "elevator": False, "rest_seats": False, "note": "无记录（待核对）", "source": "src_sample_access"},
            "review": ["aliases", "rating", "visit_min", "hours", "ticket", "queue", "walking", "access"],
            "amap": amap_info(p),
        })
        print(f"景点 {keyword} → {p.get('name')}（{p.get('adname')}）")

    if previous is not None:
        # 只更新了指定景点：餐厅、酒店沿用已有草稿
        previous["pois"] = pois
        out.write_text(json.dumps(previous, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"已更新 {out} 中的景点：{', '.join(sorted(only))}")
        return

    restaurants, seen = [], set()
    for keyword in spec["restaurants"]:
        for p in search(key, secret, keywords=keyword, city=city, types="050000"):
            if p["id"] in seen or len([r for r in restaurants if r["amap"].get("name") == p["name"]]):
                continue
            seen.add(p["id"])
            lat, lng = location(p)
            biz = p.get("biz_ext") or {}
            restaurants.append({
                "id": f"r_{spec['prefix']}_{len(restaurants) + 1:02d}", "city": city_id, "name": p["name"],
                "cuisine": (p.get("type") or "").split(";")[-1] or "粤菜", "lat": lat, "lng": lng,
                "open": "10:00", "close": "21:00", "avg_price": number(biz.get("cost"), 0),
                "access": {"wheelchair": False, "accessible_toilet": False, "aed": False, "parking": False},
                "source": "src_amap_poi",
                "review": ["cuisine", "open", "close", "avg_price", "access"],
                "amap": amap_info(p),
            })
            break
    print(f"餐厅 {len(restaurants)} 家")

    hotels = []
    tiers = {"经济型酒店": "经济型", "四星级酒店": "高档型", "五星级酒店": "豪华型"}
    for keyword in spec["hotels"]:
        found = search(key, secret, keywords=keyword, city=city, types="100100")
        if not found:
            continue
        p = found[0]
        lat, lng = location(p)
        biz = p.get("biz_ext") or {}
        hotels.append({
            "id": f"h_{spec['prefix']}_{len(hotels) + 1:02d}", "city": city_id, "name": p["name"],
            "area": f"{p.get('adname') or ''}·{p.get('business_area') or ''}".strip("·"), "lat": lat, "lng": lng,
            "tier": tiers[keyword], "rating": number(biz.get("rating"), 4.5),
            "price_per_night": number(biz.get("lowest_price"), 0),
            "access": {"accessible_room": False, "parking": False, "aed": False, "elevator": False},
            "source": "src_amap_poi",
            "review": ["price_per_night", "access"],
            "amap": amap_info(p),
        })
    print(f"酒店 {len(hotels)} 家")

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps({"city": city_id, "pois": pois, "restaurants": restaurants, "hotels": hotels},
                              ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"已写入 {out}")


if __name__ == "__main__":
    main()
