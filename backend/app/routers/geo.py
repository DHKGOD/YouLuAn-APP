"""地名搜尋使用新北市門牌索引與 Photon，路線規劃使用 OSRM。"""
from __future__ import annotations

import math
import threading
import time
import unicodedata
from functools import lru_cache
from typing import Any, Literal

import httpx
import truststore
from fastapi import APIRouter, HTTPException, Query

from ..address_search import clean_address, find_addresses, parse_door_number

truststore.inject_into_ssl()  # 使用作業系統憑證庫（部分防毒軟體會攔截 TLS）

router = APIRouter(prefix="/api/geo", tags=["地名與路線"])

UA = "YouLuAn/0.2.3 (+https://github.com/DHKGOD/YouLuAn-APP)"
PHOTON = "https://photon.komoot.io/api/"
OSRM = {"foot": "https://routing.openstreetmap.de/routed-foot/route/v1/foot",
        "bike": "https://routing.openstreetmap.de/routed-bike/route/v1/bike",
        "car": "https://routing.openstreetmap.de/routed-car/route/v1/driving"}
MAX_POINTS = 1800

_lock = threading.Lock()
_last_call = 0.0


def _throttle() -> None:
    """共用外部搜尋每秒最多送一個請求，常用關鍵字直接回快取。"""
    global _last_call
    with _lock:
        wait = 1.0 - (time.monotonic() - _last_call)
        if wait > 0:
            time.sleep(wait)
        _last_call = time.monotonic()


@lru_cache(maxsize=512)
def _photon(q: str, lat: float | None, lon: float | None) -> tuple[dict[str, Any], ...]:
    params: dict[str, Any] = {"q": q, "countrycode": "TW", "limit": 16}
    if lat is not None and lon is not None:
        params.update(lat=lat, lon=lon)
    _throttle()
    response = httpx.get(PHOTON, params=params, headers={"User-Agent": UA, "Accept-Language": "zh-TW"}, timeout=5)
    response.raise_for_status()
    places = []
    for feature in response.json().get("features", []):
        place = feature["properties"]
        if place.get("countrycode") != "TW":
            continue
        lon2, lat2 = feature["geometry"]["coordinates"]
        street = place.get("street") or ""
        house = place.get("housenumber") or ""
        name = place.get("name") or street
        if not name:
            continue
        area = "".join(dict.fromkeys(place.get(key) for key in ("city", "district") if place.get(key)))
        places.append(dict(name=name, area=area, address=area + name, lat=lat2, lon=lon2,
                           kind=place.get("type"), street=street, house=house))
    return tuple(places)


def _matches_road(road: str, name: str, area: str) -> bool:
    street = clean_address(name)
    if not street or not road.endswith(street):
        return False
    prefix = road[:-len(street)]
    return not prefix or prefix in clean_address(area)


def _unique(places: list[dict] | tuple[dict, ...]) -> list[dict]:
    seen = set()
    results = []
    for place in places:
        key = place["name"], place["area"]
        if key in seen:
            continue
        seen.add(key)
        results.append(place)
        if len(results) == 8:
            break
    return results


@router.get("/search", summary="搜尋地名和門牌（台灣）")
def search(q: str = Query(..., min_length=1, max_length=100),
           lat: float | None = Query(None, ge=-90, le=90),
           lon: float | None = Query(None, ge=-180, le=180)) -> list[dict[str, Any]]:
    keyword = unicodedata.normalize("NFKC", q).strip().replace("台", "臺")
    if not keyword:
        return []
    local = find_addresses(keyword, lat, lon)
    if local:
        return local
    near = (round(lat, 2), round(lon, 2)) if lat is not None and lon is not None else (None, None)
    try:
        door = parse_door_number(keyword)
        if not door:
            return _unique(_photon(keyword, *near))
        road, number, complete = door
        exact = []
        for place in _photon(keyword, *near):
            house = clean_address(place["house"]).replace("號", "").replace("之", "-")
            if not _matches_road(road, place["street"], place["area"]):
                continue
            if house == number or (not complete and house.startswith(number)):
                base, _, suffix = house.partition("-")
                name = f"{place['street']}{base}號" + (f"之{suffix}" if suffix else "")
                exact.append(dict(place, name=name, address=place["area"] + name, kind="address"))
        if exact:
            return _unique(exact)
        # OSM 缺少這個門牌時，只提供路名吻合的道路位置。
        return _unique([
            dict(place, approximate=True) for place in _photon(road, *near)
            if place["kind"] == "street" and _matches_road(road, place["name"], place["area"])
        ])
    except (httpx.HTTPError, ValueError, KeyError, TypeError) as e:
        raise HTTPException(502, "地名搜尋暫時無法連線，請稍後重試") from e


def _simplify(pts: list[tuple[float, float]], tol_m: float) -> list[tuple[float, float]]:
    """Douglas–Peucker 簡化折線（公尺），長路線點數太多時使用。"""
    if len(pts) < 3:
        return pts
    lat0 = math.radians(pts[0][0])
    projected_points = []
    for latitude, longitude in pts:
        x = math.radians(longitude) * 6371000 * math.cos(lat0)
        y = math.radians(latitude) * 6371000
        projected_points.append((x, y))
    keep_point = [False] * len(pts)
    keep_point[0] = keep_point[-1] = True
    segments_to_check = [(0, len(pts) - 1)]
    while segments_to_check:
        start_index, end_index = segments_to_check.pop()
        (x1, y1), (x2, y2) = projected_points[start_index], projected_points[end_index]
        dx, dy = x2 - x1, y2 - y1
        segment_length = math.hypot(dx, dy) or 1e-9
        furthest_distance, furthest_index = 0.0, -1
        for point_index in range(start_index + 1, end_index):
            point_x, point_y = projected_points[point_index]
            distance = abs(dy * (point_x - x1) - dx * (point_y - y1)) / segment_length
            if distance > furthest_distance:
                furthest_distance, furthest_index = distance, point_index
        if furthest_distance > tol_m and furthest_index > 0:
            keep_point[furthest_index] = True
            segments_to_check += [(start_index, furthest_index), (furthest_index, end_index)]
    return [point for point, should_keep in zip(pts, keep_point) if should_keep]


@lru_cache(maxsize=256)
def _route(a: tuple[float, float], b: tuple[float, float], mode: str) -> dict[str, Any]:
    url = f"{OSRM[mode]}/{a[1]},{a[0]};{b[1]},{b[0]}"
    response = httpx.get(url, params={"overview": "full", "geometries": "geojson"}, headers={"User-Agent": UA}, timeout=30)
    response.raise_for_status()
    data = response.json()
    if data.get("code") != "Ok" or not data.get("routes"):
        raise HTTPException(404, "找不到路線")
    route_data = data["routes"][0]
    route_points = [(round(latitude, 6), round(longitude, 6)) for longitude, latitude in route_data["geometry"]["coordinates"]]
    tolerance = 2.0
    while len(route_points) > MAX_POINTS:
        route_points = _simplify(route_points, tolerance)
        tolerance *= 2
    return {"distance_m": round(route_data["distance"]), "duration_s": round(route_data["duration"]), "points": route_points}


@router.get("/route", summary="計算路線（步行／自行車／汽車）")
def route(from_: str = Query(..., alias="from", description="起點 lat,lon"),
          to: str = Query(..., description="終點 lat,lon"),
          mode: Literal["foot", "bike", "car"] = "foot") -> dict[str, Any]:
    try:
        start_point = tuple(round(float(coordinate), 5) for coordinate in from_.split(","))
        end_point = tuple(round(float(coordinate), 5) for coordinate in to.split(","))
        assert len(start_point) == 2 and len(end_point) == 2
    except (ValueError, AssertionError) as e:
        raise HTTPException(422, "座標格式應為 lat,lon") from e
    try:
        result = _route(start_point, end_point, mode)  # type: ignore[arg-type]
    except httpx.HTTPError as e:
        raise HTTPException(502, f"路線服務暫時無法使用：{e.__class__.__name__}") from e
    return {**result, "mode": mode, "points": [list(point) for point in result["points"]]}
