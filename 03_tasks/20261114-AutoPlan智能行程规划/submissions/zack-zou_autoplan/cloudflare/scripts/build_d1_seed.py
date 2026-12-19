"""用 Python 版的 db.py 建库，导出为 D1 迁移文件 migrations/0001_schema_and_seed.sql。

表结构（含外键强制来源）与种子数据都直接来自 Python 版，保证两边数据库一致。
种子数据（code/data/seed/*.json）或表结构有改动时，新建一个迁移文件，而不是改已应用过的迁移：

    cd ../code && uv run python ../cloudflare/scripts/build_d1_seed.py
"""
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

CODE_DIR = Path(__file__).resolve().parents[2] / "code"
sys.path.insert(0, str(CODE_DIR))

import db  # noqa: E402

OUT = Path(__file__).resolve().parents[1] / "migrations" / "0001_schema_and_seed.sql"


def main() -> None:
    with closing(sqlite3.connect(":memory:")) as conn:
        conn.executescript(db.SCHEMA.read_text(encoding="utf-8"))
        conn.execute("PRAGMA foreign_keys = ON")
        db._import_seed(conn)
        conn.commit()
        lines = []
        for line in conn.iterdump():
            # D1 自行管理事务；sqlite_sequence 由 AUTOINCREMENT 自动维护
            if line in ("BEGIN TRANSACTION;", "COMMIT;") or "sqlite_sequence" in line:
                continue
            lines.append(line)
        counts = {t: conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] for t in db.TABLES}

    # iterdump 按表名字母序输出 INSERT，会先插入引用方再插入 sources；D1 默认强制外键，
    # 这里把建表语句放最前，INSERT 按外键依赖顺序排列，索引放最后
    order = ["sources", "cities", "hubs", "pois", "poi_queue", "restaurants", "hotels", "weather",
             "intercity_routes", "intercity_departures"]
    creates = [ln for ln in lines if ln.startswith("CREATE TABLE")]
    indexes = [ln for ln in lines if ln.startswith("CREATE INDEX")]
    inserts = {t: [ln for ln in lines if ln.startswith(f'INSERT INTO "{t}"')] for t in order}
    other = [ln for ln in lines if ln not in creates and ln not in indexes
             and not any(ln in v for v in inserts.values())]
    if other:
        raise SystemExit(f"未处理的 SQL 语句：{other[:3]}")
    body = [*creates, *(ln for t in order for ln in inserts[t]), *indexes]

    OUT.parent.mkdir(parents=True, exist_ok=True)
    header = ("-- 由 scripts/build_d1_seed.py 根据 code/data/schema.sql 与 code/data/seed/*.json 生成，请勿手改。\n"
              "-- 所有业务数据行都通过外键指向 sources 表（D1 默认强制外键）。\n")
    OUT.write_text(header + "\n".join(body) + "\n", encoding="utf-8")
    summary = "、".join(f"{t} {n}" for t, n in counts.items() if t != "plans")
    print(f"wrote {OUT.name}：{summary}")


if __name__ == "__main__":
    main()
