"""查詢新北市政府的門牌位置索引，缺少索引時由一般地點搜尋接手。"""
from contextlib import closing
import re
import sqlite3
import unicodedata
from pathlib import Path

ADDRESS_INDEX = Path(__file__).resolve().parents[2] / "data" / "ntpc-addresses.sqlite3"
CITY = "新北市"
DISTRICTS = (
    "板橋 三重 中和 永和 新莊 新店 樹林 鶯歌 三峽 淡水 汐止 瑞芳 土城 蘆洲 五股 "
    "泰山 林口 深坑 石碇 坪林 三芝 石門 八里 平溪 雙溪 貢寮 金山 萬里 烏來"
).split()


def clean_address(text: str) -> str:
    return "".join(unicodedata.normalize("NFKC", text).split()).replace("台", "臺")


def parse_door_number(text: str) -> tuple[str, str, bool] | None:
    cleaned = clean_address(text)
    match = re.fullmatch(r"(.+[路街道段巷弄])([0-9]+)(?:[-之]([0-9]+))?(號)?(?:之([0-9]+))?", cleaned)
    if not match:
        return None
    road, number, suffix, complete, after = match.groups()
    if suffix or after:
        number += "-" + (suffix or after)
    return road, number, bool(complete)


def find_addresses(query: str, lat: float | None, lon: float | None) -> list[dict]:
    parsed = parse_door_number(query)
    if not parsed or not ADDRESS_INDEX.is_file():
        return []

    road, number, complete = parsed
    road = road.removeprefix(CITY)
    district = next((name + "區" for name in DISTRICTS if road.startswith(name + "區")), "")
    road = road.removeprefix(district)
    if lat is None or lon is None:
        lat, lon = 25.033, 121.465

    pattern = number if complete else number + "*"
    try:
        with closing(sqlite3.connect(ADDRESS_INDEX.resolve().as_uri() + "?mode=ro", uri=True)) as conn:
            rows = conn.execute(
                """SELECT district, number, lat, lon FROM address
                   WHERE road = ? AND number GLOB ? AND (? = '' OR district = ?)
                   ORDER BY number <> ?, length(number), (lat - ?) * (lat - ?) + (lon - ?) * (lon - ?)
                   LIMIT 8""",
                (road, pattern, district, district, number, lat, lat, lon, lon),
            ).fetchall()
    except sqlite3.Error:
        return []

    places = []
    for district, house, lat, lon in rows:
        base, _, suffix = house.partition("-")
        name = f"{road}{base}號" + (f"之{suffix}" if suffix else "")
        area = CITY + district
        places.append(dict(name=name, area=area, address=area + name, lat=lat, lon=lon,
                           kind="address", source="ntpc"))
    return places
