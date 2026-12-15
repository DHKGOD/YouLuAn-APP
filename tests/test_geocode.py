import sqlite3

from backend.app import address_search
from backend.app.routers import geo


def test_address_suggestions_exact_prefix_and_district(tmp_path, monkeypatch):
    index = tmp_path / "addresses.sqlite3"
    conn = sqlite3.connect(index)
    conn.execute("CREATE TABLE address(road, number, district, lat, lon)")
    conn.executemany("INSERT INTO address VALUES (?, ?, ?, ?, ?)", [
        ("幸福路", "65", "新莊區", 25.049, 121.457),
        ("幸福路", "650", "新莊區", 25.049, 121.45),
        ("幸福路", "65", "泰山區", 25.05, 121.44),
        ("幸福路64巷", "65-1", "新莊區", 25.049, 121.458),
    ])
    conn.commit()
    conn.close()
    monkeypatch.setattr(address_search, "ADDRESS_INDEX", index)

    near = (25.049, 121.457)
    assert geo.search("幸福路６５", *near)[0]["name"] == "幸福路65號"
    exact = geo.search("新北市新莊區 幸福路６５號", *near)
    assert [(place["name"], place["area"]) for place in exact] == [("幸福路65號", "新北市新莊區")]
    assert geo.search("幸福路64巷65號之1", *near)[0]["kind"] == "address"


def test_unknown_number_returns_matching_road_without_fabricating_address(monkeypatch):
    monkeypatch.setattr(geo, "find_addresses", lambda *args: [])
    road = {"name": "幸福路", "area": "新北市新莊區", "street": "", "house": "", "kind": "street"}
    nearby_alley = dict(road, name="幸福路64巷")
    monkeypatch.setattr(geo, "_photon", lambda keyword, *near: (
        (nearby_alley,) if keyword.endswith("號") else (road, road, nearby_alley)
    ))
    assert geo.search("新莊區幸福路999999號", None, None) == [dict(road, approximate=True)]
