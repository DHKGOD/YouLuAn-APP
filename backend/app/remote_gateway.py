"""外出連線入口：只有持有私密路徑的 App 能呼叫指定 API。"""
from __future__ import annotations

from collections import defaultdict, deque
from contextlib import asynccontextmanager
import hmac
from ipaddress import ip_address
import math
from pathlib import Path
import re
import time
from urllib.parse import urlsplit

from dotenv import dotenv_values
from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, Response
import httpx
from .web_files import website_asset

MAX_BODY = 256 * 1024
MAX_RESPONSE = 4 * 1024 * 1024
ORIGINS = {"http://localhost", "https://localhost", "capacitor://localhost"}
GET_PATHS = re.compile(
    r"api/(?:health|meta|hotspots/(?:near|top|areas|\d+/report)|"
    r"ai/(?:models|hotspots/\d+/causes|predictions/\d+)|geo/(?:search|route)|"
    r"weather/now|routes/[A-Za-z0-9]{6})"
)
POST_PATHS = {"api/routes", "api/hotspots/route"}
EXTERNAL_PATHS = {"api/geo/search", "api/geo/route", "api/weather/now"}
# 留出 FastAPI 同步執行緒給一般請求。外部服務慢時，只占用部分名額。
MAX_IN_FLIGHT = 24
MAX_EXTERNAL_IN_FLIGHT = 8
MAX_SEARCH_IN_FLIGHT = 3


def create_gateway(secret: str, upstream: str = "http://127.0.0.1:8000", *,
                   transport=None, rate_limit: int = 360, web_root: Path | None = None,
                   android_update_root: Path | None = None) -> FastAPI:
    if not re.fullmatch(r"[A-Za-z0-9_-]{40,128}", secret):
        raise ValueError("外出連線通行碼尚未設定")
    target = urlsplit(upstream)
    if (target.scheme != "http" or target.hostname != "127.0.0.1" or
            target.username or target.password or target.path or target.query or target.fragment):
        raise ValueError("外出入口只能連到本機 API")

    @asynccontextmanager
    async def lifespan(app):
        async with httpx.AsyncClient(transport=transport, trust_env=False,
                                     limits=httpx.Limits(max_connections=MAX_IN_FLIGHT,
                                                         max_keepalive_connections=MAX_IN_FLIGHT),
                                     follow_redirects=False, timeout=45) as client:
            app.state.client = client
            yield

    gateway = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
    gateway.router.redirect_slashes = False
    recent = defaultdict(deque)
    in_flight = external_in_flight = search_in_flight = 0

    @gateway.get("/updates/{asset_path:path}")
    async def retired_native_update(asset_path: str):
        if asset_path == 'stable.json':
            return JSONResponse({'detail': 'iPhone版已改由網站操作，請向管理者取得網站位址。'},
                                status_code=410, headers={'Cache-Control': 'no-store'})
        return Response(status_code=404)

    @gateway.get('/{access_code}')
    async def website_entry(access_code: str):
        if web_root is None or not hmac.compare_digest(access_code.encode(), secret.encode()):
            return Response(status_code=404)
        return RedirectResponse('/' + access_code + '/', status_code=307,
                                headers={'Referrer-Policy': 'no-referrer'})

    @gateway.api_route("/{access_code}/{path:path}", methods=["GET", "POST", "OPTIONS"])
    async def forward(access_code: str, path: str, request: Request):
        nonlocal in_flight, external_in_flight, search_in_flight
        if not hmac.compare_digest(access_code.encode(), secret.encode()):
            return Response(status_code=404)
        if path.startswith('android-update/'):
            if android_update_root is None or request.method != 'GET':
                return Response(status_code=404)
            name = path.removeprefix('android-update/')
            root = android_update_root.resolve()
            if name == 'manifest.json':
                media_type = 'application/json'
            elif re.fullmatch(r'YouLuAn-[0-9]+\.[0-9]+\.[0-9]+\.apk', name):
                media_type = 'application/vnd.android.package-archive'
            else:
                return Response(status_code=404)
            update = (root / name).resolve()
            if update.parent != root or not update.is_file():
                return Response(status_code=404)
            return FileResponse(update, media_type=media_type, headers={
                'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff'
            })
        if not path.startswith('api/'):
            if web_root is None or request.method != 'GET':
                return Response(status_code=404)
            try:
                data, content_type = website_asset(web_root, path, secret)
                return Response(data, media_type=content_type, headers={
                    'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
                    'X-Content-Type-Options': 'nosniff'})
            except (OSError, ValueError):
                return Response(status_code=404)
        allowed = bool(GET_PATHS.fullmatch(path)) or path in POST_PATHS
        if not allowed:
            return Response(status_code=404)

        # 不轉送瀏覽器 Cookie、Authorization 或使用者自帶的轉送標頭。
        origin = request.headers.get("origin", "")
        headers = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}
        if origin:
            if origin not in ORIGINS and origin != str(request.base_url).rstrip('/'):
                return Response(status_code=403)
            headers.update({"Access-Control-Allow-Origin": origin, "Vary": "Origin",
                            "Access-Control-Expose-Headers": "Retry-After"})
        if request.method == "OPTIONS":
            headers.update({"Access-Control-Allow-Methods": "GET, POST",
                            "Access-Control-Allow-Headers": "Content-Type"})
            return Response(status_code=204, headers=headers)
        if (request.method == "GET" and not GET_PATHS.fullmatch(path) or
                request.method == "POST" and path not in POST_PATHS):
            return Response(status_code=405, headers=headers)

        # 入口只綁本機，這個 IP 標頭由 Cloudflare 通道提供。同 Wi-Fi 共用額度。
        try:
            visitor = str(ip_address(request.headers.get("cf-connecting-ip", "")))
        except ValueError:
            visitor = "shared"
        now = time.monotonic()
        for old_visitor in list(recent):
            while recent[old_visitor] and now - recent[old_visitor][0] >= 60:
                recent[old_visitor].popleft()
            if not recent[old_visitor]:
                del recent[old_visitor]
        calls = recent.get(visitor)
        if (calls is None and len(recent) >= 256) or (calls is not None and len(calls) >= rate_limit):
            oldest = calls[0] if calls else min(queue[0] for queue in recent.values())
            return JSONResponse({"detail": "同一網路的查詢次數較多，請稍等再試"},
                                status_code=429,
                                headers={**headers, "Retry-After": str(max(1, math.ceil(60 - (now - oldest))))})
        recent[visitor].append(now)

        body = bytearray()
        async for chunk in request.stream():
            body.extend(chunk)
            if len(body) > MAX_BODY:
                return Response(status_code=413, headers=headers)
        if request.method == "POST" and request.headers.get("content-type", "").split(";")[0] != "application/json":
            return Response(status_code=415, headers=headers)

        is_external = path in EXTERNAL_PATHS
        is_search = path == "api/geo/search"
        if (in_flight >= MAX_IN_FLIGHT
                or (is_external and external_in_flight >= MAX_EXTERNAL_IN_FLIGHT)
                or (is_search and search_in_flight >= MAX_SEARCH_IN_FLIGHT)):
            return JSONResponse({"detail": "目前查詢較多，請稍等再試"},
                                status_code=503, headers={**headers, "Retry-After": "2"})
        in_flight += 1
        external_in_flight += int(is_external)
        search_in_flight += int(is_search)

        # 用固定的本機來源建立URL，不接受使用者指定轉送主機。
        url = httpx.URL(upstream).copy_with(path="/" + path, query=request.url.query.encode())
        upstream_headers = {}
        if request.method == "POST":
            upstream_headers["Content-Type"] = "application/json"
        if visitor != "shared" and request.method == "GET" and path.startswith("api/routes/"):
            # 只有分享代碼的防猜測功能需要來源 IP。Uvicorn 僅信任本機入口。
            upstream_headers["X-Forwarded-For"] = visitor
        try:
            async with request.app.state.client.stream(
                request.method, url, content=bytes(body), headers=upstream_headers
            ) as result:
                if result.status_code >= 500 or 300 <= result.status_code < 400:
                    return JSONResponse({"detail": "伺服器暫時無法處理，請稍後重試"},
                                        status_code=503, headers=headers)
                data = bytearray()
                async for chunk in result.aiter_bytes():
                    data.extend(chunk)
                    if len(data) > MAX_RESPONSE:
                        return Response(status_code=502, headers=headers)
                if path == "api/health" and result.status_code == 200:
                    health = httpx.Response(200, content=bytes(data)).json()
                    if not isinstance(health, dict):
                        raise ValueError("Invalid health response")
                    database = health.get("database")
                    database = database if isinstance(database, dict) else {}
                    return JSONResponse({"status": health.get("status", "error"),
                                         "database": {"ok": bool(database.get("ok"))}},
                                        headers=headers)
                if "application/json" not in result.headers.get("content-type", ""):
                    return Response(status_code=502, headers=headers)
                return Response(bytes(data), status_code=result.status_code,
                                media_type="application/json", headers=headers)
        except (httpx.HTTPError, ValueError):
            return JSONResponse({"detail": "電腦上的服務暫時無法連線"}, status_code=503, headers=headers)
        finally:
            in_flight -= 1
            external_in_flight -= int(is_external)
            search_in_flight -= int(is_search)

    return gateway


def gateway_app():
    root = Path(__file__).resolve().parents[2]
    values = dotenv_values(root / ".env")
    api_port = int(values.get("REMOTE_API_PORT") or "8092")
    web_root = Path(values.get("FRONTEND_DIR") or "web/dist")
    if not web_root.is_absolute():
        web_root = root / web_root
    return create_gateway(values.get("REMOTE_ACCESS_KEY", ""),
                          f"http://127.0.0.1:{api_port}", web_root=web_root,
                          android_update_root=root / "dist" / "android-updates")
