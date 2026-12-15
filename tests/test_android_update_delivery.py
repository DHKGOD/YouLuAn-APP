
from fastapi.testclient import TestClient

from backend.app.remote_gateway import create_gateway


def test_android_update_files_only_through_private_endpoint(tmp_path):
    secret = "A" * 43
    apk = b"test signed apk archive"
    (tmp_path / "YouLuAn-0.2.4.apk").write_bytes(apk)
    (tmp_path / "manifest.json").write_text('{"versionCode":204}', encoding="utf-8")
    (tmp_path / "private.txt").write_text("excluded", encoding="utf-8")

    with TestClient(create_gateway(secret, android_update_root=tmp_path)) as client:
        manifest = client.get(f"/{secret}/android-update/manifest.json")
        assert manifest.json() == {"versionCode": 204}
        assert manifest.headers["Cache-Control"] == "no-store"
        package = client.get(f"/{secret}/android-update/YouLuAn-0.2.4.apk")
        assert package.content == apk
        assert package.headers["Content-Type"] == "application/vnd.android.package-archive"
        for path in ("private.txt", "YouLuAn-0.2.9.apk", "YouLuAn-0x2x4.apk", "nested/manifest.json"):
            assert client.get(f"/{secret}/android-update/{path}").status_code == 404
        assert client.get("/android-update/manifest.json").status_code == 404
        assert client.get("/" + "B" * 43 + "/android-update/manifest.json").status_code == 404
        assert client.get("/updates/stable.json").status_code == 410
