"""將同簽章的 Android APK 和更新清單放到外出入口的更新目錄。"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory


def build_release(apk: Path, tools: Path, output: Path) -> None:
    # Windows aapt may fail to read an APK whose path contains Chinese characters.
    with TemporaryDirectory(prefix="YouLuAn-apk-") as temp:
        temp_apk = Path(temp) / "package.apk"
        shutil.copyfile(apk, temp_apk)
        stage_verified_apk(temp_apk, tools, output)


def stage_verified_apk(apk: Path, tools: Path, output: Path) -> None:
    badging = subprocess.check_output([tools / "aapt.exe", "dump", "badging", apk],
                                      encoding="utf-8", errors="replace")
    package = re.search(r"^package: name='tw\.edu\.fju\.trafficsafety' versionCode='(\d+)' versionName='(\d+\.\d+\.\d+)'",
                        badging, flags=re.M)
    if not package:
        raise SystemExit("APK 不是有路安，或版本格式不符")
    signer = tools / "apksigner.bat"
    subprocess.run([signer, "verify", apk], check=True)

    version_code, version_name = package.groups()
    with apk.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    size = apk.stat().st_size
    if not 0 < size <= 40 * 1024 * 1024:
        raise SystemExit("APK 超出更新功能支援的大小")

    output.mkdir(parents=True, exist_ok=True)
    manifest = output / "manifest.json"
    release = {"versionCode": int(version_code), "versionName": version_name, "sha256": digest, "size": size}
    if manifest.is_file():
        previous = json.loads(manifest.read_text(encoding="utf-8"))
        if previous != release and previous["versionCode"] >= release["versionCode"]:
            raise SystemExit("新的 APK 必須使用比目前更高的 versionCode")

    destination = output / f"YouLuAn-{version_name}.apk"
    if destination.exists():
        with destination.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
                raise SystemExit("發版目錄已有同名但內容不同的 APK，請提高版本號")
    else:
        staging = destination.with_suffix(".pending")
        shutil.copyfile(apk, staging)
        staging.replace(destination)

    staging = manifest.with_suffix(".pending")
    staging.write_text(json.dumps(release), encoding="utf-8")
    staging.replace(manifest)
    print(f"Android {version_name} 更新包已準備完成。")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("apk", type=Path)
    parser.add_argument("--build-tools", required=True, type=Path)
    parser.add_argument("--output", default=Path("dist/android-updates"), type=Path)
    args = parser.parse_args()
    build_release(args.apk.resolve(), args.build_tools.resolve(), args.output.resolve())
