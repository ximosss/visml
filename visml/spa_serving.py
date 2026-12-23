"""Symlink-safe static hosting for the built Vis-ML Notebook SPA."""

from __future__ import annotations

import mimetypes
import os
import stat
from pathlib import Path

from starlette.concurrency import run_in_threadpool
from starlette.responses import Response
from starlette.routing import BaseRoute, Route

STATIC_MIME: dict[str, str] = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".json": "application/json; charset=utf-8",
    ".map": "application/json; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".ico": "image/x-icon",
    ".webp": "image/webp",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".wasm": "application/wasm",
    ".txt": "text/plain; charset=utf-8",
}


def resolve_web_dist() -> Path | None:
    """Resolve the built SPA root from VISML_WEB_DIST, source checkout, or wheel package."""
    override = os.environ.get("VISML_WEB_DIST")
    if override:
        try:
            resolved = Path(override).expanduser().resolve()
        except OSError:
            return None
        return resolved if (resolved / "index.html").is_file() else None
    pkg_dir = Path(__file__).resolve().parent
    candidates: list[Path] = []
    # Only probe sibling `web/dist` when running from a source checkout.
    if (pkg_dir.parent / "pyproject.toml").is_file():
        candidates.append(pkg_dir.parent / "web" / "dist")
    candidates.append(pkg_dir / "_web_dist")
    for cand in candidates:
        try:
            resolved = cand.resolve()
        except OSError:
            continue
        if (resolved / "index.html").is_file():
            return resolved
    return None


def read_dist_file(
    dist_root: Path, parts: list[str], *, max_bytes: int = 32 * 1024 * 1024
) -> tuple[bytes, str] | None:
    """Read a regular file strictly inside ``dist_root`` without following symlinks."""
    if not parts or any(
        seg in ("", ".", "..") or "/" in seg or "\\" in seg or "\x00" in seg
        for seg in parts
    ):
        return None
    dir_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    leaf_flags = os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(dist_root, os.O_RDONLY | os.O_DIRECTORY)
    except OSError:
        return None
    try:
        for seg in parts[:-1]:
            try:
                nxt = os.open(seg, dir_flags, dir_fd=fd)
            except OSError:
                return None
            os.close(fd)
            fd = nxt
        try:
            file_fd = os.open(parts[-1], leaf_flags, dir_fd=fd)
        except OSError:
            return None
    finally:
        os.close(fd)
    try:
        info = os.fstat(file_fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > max_bytes:
            return None
        with os.fdopen(file_fd, "rb") as handle:
            file_fd = -1
            data = handle.read(max_bytes + 1)
        if len(data) > max_bytes:
            return None
    finally:
        if file_fd >= 0:
            os.close(file_fd)
    ext = Path(parts[-1]).suffix.lower()
    mime = (
        STATIC_MIME.get(ext)
        or mimetypes.guess_type(parts[-1])[0]
        or "application/octet-stream"
    )
    return data, mime


def spa_routes() -> list[BaseRoute]:
    """Return Starlette routes hosting the built Notebook SPA."""

    async def serve_spa_index(request):
        dist = resolve_web_dist()
        if dist is None:
            return Response(
                content=(
                    "Vis-ML Web UI is not built yet. Run `make build-web` "
                    "(or `make dev-web` for hot-reload development)."
                ),
                status_code=503,
                media_type="text/plain; charset=utf-8",
            )
        found = await run_in_threadpool(read_dist_file, dist, ["index.html"])
        if found is None:
            return Response("Not found", status_code=404)
        data, mime = found
        return Response(
            content=data,
            media_type=mime,
            headers={
                "Cache-Control": "no-cache",
                "X-Content-Type-Options": "nosniff",
            },
        )

    async def serve_spa_asset(request):
        dist = resolve_web_dist()
        if dist is None:
            return Response("Not found", status_code=404)
        rel = request.path_params.get("rel_path", "")
        parts = ["assets", *rel.split("/")]
        found = await run_in_threadpool(read_dist_file, dist, parts)
        if found is None:
            return Response("Not found", status_code=404)
        data, mime = found
        return Response(
            content=data,
            media_type=mime,
            headers={
                "Cache-Control": "public, max-age=31536000, immutable",
                "X-Content-Type-Options": "nosniff",
            },
        )

    def _make_root_file_handler(filename: str):
        async def _handler(request):
            dist = resolve_web_dist()
            if dist is None:
                return Response("Not found", status_code=404)
            found = await run_in_threadpool(read_dist_file, dist, [filename])
            if found is None:
                return Response("Not found", status_code=404)
            data, mime = found
            return Response(
                content=data,
                media_type=mime,
                headers={
                    "Cache-Control": "public, max-age=3600",
                    "X-Content-Type-Options": "nosniff",
                },
            )

        return _handler

    return [
        Route("/", serve_spa_index, methods=["GET"]),
        Route("/index.html", serve_spa_index, methods=["GET"]),
        Route("/assets/{rel_path:path}", serve_spa_asset, methods=["GET"]),
        Route("/favicon.svg", _make_root_file_handler("favicon.svg"), methods=["GET"]),
        Route("/favicon.ico", _make_root_file_handler("favicon.ico"), methods=["GET"]),
    ]
