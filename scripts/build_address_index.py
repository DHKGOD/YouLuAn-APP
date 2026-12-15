"""建立新北市門牌搜尋索引。輸入官方 CSV ZIP，只保留每個門牌的一個位置。"""
import argparse
import csv
from contextlib import closing
import io
from pathlib import Path
import re
import sqlite3
import sys
from zipfile import ZipFile

from pyproj import Transformer

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from backend.app.address_search import ADDRESS_INDEX, DISTRICTS, clean_address  # noqa: E402


def build(zip_path: Path, output: Path) -> None:
    town_names = {str(65000000 + i * 10): name + "區" for i, name in enumerate(DISTRICTS, 1)}
    transform = Transformer.from_crs(3826, 4326, always_xy=True)
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = output.with_suffix(".building")
    if temporary.exists():
        raise SystemExit(f"索引暫存檔已存在，請先確認：{temporary}")
    pattern = re.compile(r"^([0-9]+)(?:[-之]([0-9]+))?號(?:之([0-9]+))?")

    def addresses(csv_file):
        for row in csv.DictReader(csv_file):
            district = town_names.get(row["areacode"])
            road = clean_address("".join(row[key] for key in ("street、road、section", "area", "lane", "alley")))
            number = pattern.match(clean_address(row["number"]))
            if not (district and road and number):
                continue
            base, before, after = number.groups()
            suffix = before or after
            house = base + (f"-{suffix}" if suffix else "")
            try:
                lon, lat = transform.transform(float(row["x_3826"]), float(row["y_3826"]))
            except ValueError:
                continue
            if 24.5 < lat < 25.4 and 121 < lon < 122.1:
                yield road, house, district, round(lat, 6), round(lon, 6)

    try:
        with ZipFile(zip_path) as archive:
            csv_name = next(name for name in archive.namelist() if name.lower().endswith(".csv"))
            with archive.open(csv_name) as compressed, closing(sqlite3.connect(temporary)) as db:
                db.execute("""CREATE TABLE address (
                    road TEXT, number TEXT, district TEXT, lat REAL, lon REAL,
                    PRIMARY KEY (road, number, district)
                ) WITHOUT ROWID""")
                db.executemany("INSERT OR IGNORE INTO address VALUES (?, ?, ?, ?, ?)",
                               addresses(io.TextIOWrapper(compressed, encoding="utf-8-sig")))
                count = db.execute("SELECT count(*) FROM address").fetchone()[0]
                if count == 0:
                    raise ValueError("沒有可用的門牌座標")
                db.commit()
                db.execute("VACUUM")
        temporary.replace(output)
        print(f"{count:,} 筆新北市門牌，索引 {output.stat().st_size / 1024**2:.1f} MiB")
    finally:
        temporary.unlink(missing_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("zip_file", type=Path)
    parser.add_argument("--output", type=Path, default=ADDRESS_INDEX)
    args = parser.parse_args()
    build(args.zip_file, args.output)
