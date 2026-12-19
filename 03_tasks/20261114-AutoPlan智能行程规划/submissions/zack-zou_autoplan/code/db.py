"""SQLite 临时数据库：建库、导入种子数据、查询。

- 种子数据：data/seed/*.json（可审查、可追溯的原始数据）
- 表结构：data/schema.sql（所有业务行通过外键指向 sources，没有来源的数据无法入库）
- 数据库文件：默认 code/autoplan.db（环境变量 AUTOPLAN_DB 可改），种子或表结构更新后自动重建

用法：
    uv run db.py init            # 重建数据库
    uv run db.py stats           # 各表行数
    uv run db.py sql "SELECT name, aed FROM pois WHERE city_id='beijing'"
"""
import json
import os
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SEED_DIR = ROOT / "data" / "seed"
SCHEMA = ROOT / "data" / "schema.sql"
DEFAULT_DB = ROOT / "autoplan.db"
PERIODS = ("morning", "midday", "afternoon")

# 只读查询接口允许访问的表（plans 为运行期写入的历史）
TABLES = ("sources", "cities", "hubs", "pois", "poi_queue", "restaurants", "hotels",
          "weather", "intercity_routes", "intercity_departures", "plans")


def db_path() -> Path:
    return Path(os.environ.get("AUTOPLAN_DB") or DEFAULT_DB)


def _load(name: str):
    return json.loads((SEED_DIR / f"{name}.json").read_text(encoding="utf-8"))


def _needs_rebuild(path: Path) -> bool:
    if not path.exists():
        return True
    built = path.stat().st_mtime
    inputs = [SCHEMA, *SEED_DIR.glob("*.json")]
    return any(p.stat().st_mtime > built for p in inputs)


def init_db(path: Path | None = None, force: bool = False) -> Path:
    """按需重建数据库；保留旧库中的规划历史。"""
    path = Path(path or db_path())
    if not force and not _needs_rebuild(path):
        return path
    history = _read_history(path)
    tmp = path.with_suffix(".tmp")
    tmp.unlink(missing_ok=True)
    with closing(sqlite3.connect(tmp)) as conn:
        conn.executescript(SCHEMA.read_text(encoding="utf-8"))
        conn.execute("PRAGMA foreign_keys = ON")
        _import_seed(conn)
        if history:
            conn.executemany(
                "INSERT INTO plans (created_at, text, mode, city, title, request_json, plan_json, answer, audit_json)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", history)
        conn.commit()
    tmp.replace(path)
    return path


def _read_history(path: Path) -> list[tuple]:
    if not path.exists():
        return []
    try:
        with closing(sqlite3.connect(path)) as conn:
            return conn.execute("SELECT created_at, text, mode, city, title, request_json, plan_json, answer, audit_json"
                                " FROM plans ORDER BY id").fetchall()
    except sqlite3.Error:
        return []


def _import_seed(conn: sqlite3.Connection) -> None:
    for s in _load("sources"):
        conn.execute("INSERT INTO sources VALUES (?, ?, ?, ?, ?, ?)",
                     (s["id"], s["kind"], s["title"], s["url"], s["covers"], s["note"]))

    for c in _load("cities"):
        taxi, metro = c["taxi"], c["metro"]
        conn.execute("INSERT INTO cities VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", (
            c["id"], c["name"], c["country"], c["currency"], c["lat"], c["lng"], int(c.get("origin_only", False)),
            json.dumps(c.get("local_cuisines", []), ensure_ascii=False),
            taxi["base_fare"], taxi["base_km"], taxi["per_km"], taxi["source"],
            json.dumps(metro["tiers"]), metro["extra_per_20km"], metro["source"]))
        for h in c["hubs"]:
            conn.execute("INSERT INTO hubs VALUES (?, ?, ?, ?, ?, ?)",
                         (h["id"], c["id"], h["name"], h["kind"], h["lat"], h["lng"]))

    for p in _load("pois"):
        hrs, tk, wk, ac = p["hours"], p["ticket"], p["walking"], p["access"]
        conn.execute("INSERT INTO pois VALUES (" + ",".join("?" * 35) + ")", (
            p["id"], p["city"], p["name"], json.dumps(p["aliases"], ensure_ascii=False), p["area"], p["lat"], p["lng"],
            json.dumps(p["tags"], ensure_ascii=False), int(p["indoor"]), p["rating"], p["visit_min"],
            hrs["open"], hrs["close"], hrs["last_entry"], json.dumps(hrs["closed_weekdays"]), hrs["note"], hrs["source"],
            tk["adult"], tk["senior"], tk["child"], tk["note"], tk["source"],
            wk["intensity"], wk["walk_m"], int(wk["stairs"]), wk["note"], wk["source"],
            int(ac["wheelchair"]), int(ac["accessible_toilet"]), int(ac["aed"]), int(ac["parking"]),
            int(ac["elevator"]), int(ac["rest_seats"]), ac["note"], ac["source"]))
        for day_type in ("weekday", "weekend"):
            for period, minutes in zip(PERIODS, p["queue"][day_type], strict=True):
                conn.execute("INSERT INTO poi_queue VALUES (?, ?, ?, ?, ?)",
                             (p["id"], day_type, period, minutes, p["queue"]["source"]))

    for r in _load("restaurants"):
        a = r["access"]
        conn.execute("INSERT INTO restaurants VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", (
            r["id"], r["city"], r["name"], r["cuisine"], r["lat"], r["lng"], r["open"], r["close"], r["avg_price"],
            int(a["wheelchair"]), int(a["accessible_toilet"]), int(a["aed"]), int(a["parking"]), r["source"]))

    for h in _load("hotels"):
        a = h["access"]
        conn.execute("INSERT INTO hotels VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", (
            h["id"], h["city"], h["name"], h["area"], h["lat"], h["lng"], h["tier"], h["rating"], h["price_per_night"],
            int(a["accessible_room"]), int(a["parking"]), int(a["aed"]), int(a["elevator"]), h["source"]))

    for w in _load("weather"):
        conn.execute("INSERT INTO weather VALUES (?, ?, ?, ?, ?, ?, ?, ?)", (
            w["city"], w["date"], w["condition"], w["temp_min"], w["temp_max"], w["precip_prob"], w["wind_level"],
            w["source"]))

    for r in _load("intercity"):
        conn.execute("INSERT INTO intercity_routes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", (
            r["id"], r["from"], r["to"], r["mode"], r["from_hub"], r["to_hub"], r["duration_min"], r["tz_shift_min"],
            r["price"]["adult"], r["price"]["senior"], r["price"]["child"], r["currency"], r["code_prefix"],
            r["source"]))
        for direction in ("outbound", "inbound"):
            conn.executemany("INSERT INTO intercity_departures VALUES (?, ?, ?)",
                             [(r["id"], direction, t) for t in r[direction]])


def connect(path: Path | None = None) -> sqlite3.Connection:
    conn = sqlite3.connect(path or db_path())
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


class Repo:
    """面向规划器的查询接口。每个方法都只读数据库，返回普通 dict，不做任何估算。"""

    def __init__(self, path: Path | None = None):
        self.path = init_db(path)

    def _all(self, sql: str, args: tuple = ()) -> list[dict]:
        with closing(connect(self.path)) as conn:
            return [dict(r) for r in conn.execute(sql, args).fetchall()]

    def _one(self, sql: str, args: tuple = ()) -> dict | None:
        rows = self._all(sql, args)
        return rows[0] if rows else None

    # ---------------------------------------------------------------- 城市
    def cities(self) -> list[dict]:
        rows = self._all("SELECT * FROM cities ORDER BY origin_only, id")
        for r in rows:
            r["metro_tiers"] = json.loads(r["metro_tiers"])
            r["local_cuisines"] = json.loads(r["local_cuisines"])
        return rows

    def city(self, key: str) -> dict | None:
        row = self._one("SELECT * FROM cities WHERE id = ? OR name = ?", (key, key))
        if row:
            row["metro_tiers"] = json.loads(row["metro_tiers"])
            row["local_cuisines"] = json.loads(row["local_cuisines"])
        return row

    def hubs(self, city_id: str) -> list[dict]:
        return self._all("SELECT * FROM hubs WHERE city_id = ? ORDER BY id", (city_id,))

    def hub(self, hub_id: str) -> dict | None:
        return self._one("SELECT * FROM hubs WHERE id = ?", (hub_id,))

    # ---------------------------------------------------------------- 景点
    def pois(self, city_id: str) -> list[dict]:
        rows = self._all("SELECT * FROM pois WHERE city_id = ? ORDER BY rating DESC, id", (city_id,))
        queues = self._all("SELECT q.* FROM poi_queue q JOIN pois p ON p.id = q.poi_id WHERE p.city_id = ?",
                           (city_id,))
        by_poi: dict[str, dict] = {}
        for q in queues:
            by_poi.setdefault(q["poi_id"], {}).setdefault(q["day_type"], {})[q["period"]] = q["minutes"]
        return [_decode_poi(r, by_poi.get(r["id"], {})) for r in rows]

    def poi(self, poi_id: str) -> dict | None:
        row = self._one("SELECT * FROM pois WHERE id = ?", (poi_id,))
        if not row:
            return None
        queues = self._all("SELECT * FROM poi_queue WHERE poi_id = ?", (poi_id,))
        q: dict = {}
        for r in queues:
            q.setdefault(r["day_type"], {})[r["period"]] = r["minutes"]
        return _decode_poi(row, q)

    def restaurants(self, city_id: str) -> list[dict]:
        return self._all("SELECT * FROM restaurants WHERE city_id = ? ORDER BY id", (city_id,))

    def hotels(self, city_id: str) -> list[dict]:
        return self._all("SELECT * FROM hotels WHERE city_id = ? ORDER BY rating DESC", (city_id,))

    def hotel(self, hotel_id: str) -> dict | None:
        return self._one("SELECT * FROM hotels WHERE id = ?", (hotel_id,))

    def weather(self, city_id: str, date: str) -> dict | None:
        return self._one("SELECT * FROM weather WHERE city_id = ? AND date = ?", (city_id, date))

    def weather_range(self) -> tuple[str, str]:
        row = self._one("SELECT MIN(date) AS lo, MAX(date) AS hi FROM weather")
        return row["lo"], row["hi"]

    # ---------------------------------------------------------------- 城际交通
    def routes(self, a: str, b: str) -> list[dict]:
        """a→b 的城际线路（双向存储：库中 b→a 的线路以 inbound/outbound 互换的方式返回）。"""
        rows = self._all("SELECT * FROM intercity_routes WHERE (from_city = ? AND to_city = ?)"
                         " OR (from_city = ? AND to_city = ?) ORDER BY duration_min", (a, b, b, a))
        out = []
        for r in rows:
            forward = r["from_city"] == a
            deps = self._all("SELECT direction, depart FROM intercity_departures WHERE route_id = ? ORDER BY depart",
                             (r["id"],))
            go = [d["depart"] for d in deps if d["direction"] == ("outbound" if forward else "inbound")]
            back = [d["depart"] for d in deps if d["direction"] == ("inbound" if forward else "outbound")]
            out.append({
                "id": r["id"], "mode": r["mode"], "duration_min": r["duration_min"],
                "tz_shift_min": r["tz_shift_min"] if forward else -r["tz_shift_min"],
                "from_hub": self.hub(r["from_hub"] if forward else r["to_hub"]),
                "to_hub": self.hub(r["to_hub"] if forward else r["from_hub"]),
                "price": {"adult": r["price_adult"], "senior": r["price_senior"], "child": r["price_child"]},
                "currency": r["currency"], "code_prefix": r["code_prefix"], "source": r["source"],
                "go_departures": go, "back_departures": back,
            })
        return out

    # ---------------------------------------------------------------- 来源
    def sources(self, ids: list[str] | None = None) -> list[dict]:
        if ids is None:
            return self._all("SELECT * FROM sources ORDER BY kind, id")
        ids = sorted(set(ids))
        marks = ",".join("?" * len(ids))
        return self._all(f"SELECT * FROM sources WHERE id IN ({marks}) ORDER BY kind, id", tuple(ids)) if ids else []

    def stats(self) -> dict[str, int]:
        with closing(connect(self.path)) as conn:
            return {t: conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] for t in TABLES}

    def table(self, name: str, limit: int = 500) -> list[dict]:
        if name not in TABLES:
            raise ValueError(f"未知表：{name}")
        return self._all(f"SELECT * FROM {name} LIMIT ?", (limit,))

    # ---------------------------------------------------------------- 规划历史
    def save_plan(self, text: str, mode: str, city: str | None, title: str, request: dict, plan: dict,
                  answer: str, audit: dict) -> int:
        with closing(connect(self.path)) as conn:
            cur = conn.execute(
                "INSERT INTO plans (text, mode, city, title, request_json, plan_json, answer, audit_json)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (text, mode, city, title, json.dumps(request, ensure_ascii=False),
                 json.dumps(plan, ensure_ascii=False), answer, json.dumps(audit, ensure_ascii=False)))
            conn.commit()
            return cur.lastrowid

    def list_plans(self, limit: int = 30) -> list[dict]:
        return self._all("SELECT id, created_at, text, mode, city, title FROM plans ORDER BY id DESC LIMIT ?", (limit,))

    def get_plan(self, plan_id: int) -> dict | None:
        row = self._one("SELECT * FROM plans WHERE id = ?", (plan_id,))
        if not row:
            return None
        for k in ("request_json", "plan_json", "audit_json"):
            row[k.removesuffix("_json")] = json.loads(row.pop(k))
        return row


def _decode_poi(r: dict, queue: dict) -> dict:
    r = dict(r)
    for k in ("aliases", "tags", "closed_weekdays"):
        r[k] = json.loads(r[k])
    for k in ("indoor", "stairs", "wheelchair", "accessible_toilet", "aed", "parking", "elevator", "rest_seats"):
        r[k] = bool(r[k])
    r["queue"] = queue
    r["queue_source"] = "src_sample_queue"
    return r


def main(argv: list[str]) -> None:
    cmd = argv[1] if len(argv) > 1 else "stats"
    if cmd == "init":
        path = init_db(force=True)
        print(f"已重建数据库：{path}")
        for t, n in Repo(path).stats().items():
            print(f"  {t:<22}{n:>5}")
    elif cmd == "stats":
        for t, n in Repo().stats().items():
            print(f"{t:<22}{n:>5}")
    elif cmd == "sql" and len(argv) > 2:
        with closing(connect(init_db())) as conn:
            conn.execute("PRAGMA query_only = ON")
            for row in conn.execute(argv[2]):
                print(dict(row))
    else:
        print(__doc__)


if __name__ == "__main__":
    main(sys.argv)
