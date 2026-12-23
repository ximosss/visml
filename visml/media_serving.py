"""Symlink-safe project media serving, RFC 9110 byte ranges, and cached previews."""

from __future__ import annotations

import io
import os
import shutil
import sqlite3
import stat
import subprocess
import tempfile
import threading
import time
import zlib
from collections import OrderedDict
from pathlib import Path

from trackio.utils import canonical_project_name
from visml import facts, read_guard
from visml.admission import validate_project_id
from visml.media_refs import MEDIA_FIELDS, media_paths
from visml.rollout_media import ALL_MEDIA_MIME, decode_episode_blob
from visml.sidecar import sidecar_dir
from visml.storage import data_root, db, digest, project_path

MAX_MEDIA_BYTES = 64 * 1024 * 1024
MAX_STREAM_MEDIA_BYTES = 2 * 1024 * 1024 * 1024
MEDIA_STREAM_CHUNK_BYTES = 256 * 1024
_PREVIEW_CACHE_MAX_FILES = 512

_BORROWED_MEDIA_LOCK = threading.Lock()
# Cache a row locator, never an authorization decision. SQLite WAL commits
# need not change the main DB file, and a second run may share the same file.
_BORROWED_MEDIA_CACHE: OrderedDict[tuple[str, str], tuple[str, str, int | str]] = (
    OrderedDict()
)
_BORROWED_MEDIA_CACHE_MAX = 512

_MEDIA_PREVIEW_GATE = read_guard.KeyedGate()
_PREVIEW_PRUNE_LOCK = threading.Lock()
_PREVIEW_PRUNE_WRITES = 0
_PREVIEW_PRUNE_LAST_TS = 0.0
_PREVIEW_PRUNE_INTERVAL_S = 30.0
_PREVIEW_PRUNE_BATCH = 64


class RangeNotSatisfiable(ValueError):
    """HTTP Range header cannot be satisfied for the target file size."""

    def __init__(self, total_size: int) -> None:
        super().__init__("Requested range not satisfiable")
        self.total_size = total_size


def project_references_borrowed_media(project: str, relative_path: str) -> bool:
    """Verify a cross-project media reference inside the current SQLite read snapshot."""
    try:
        validate_project_id(project)
        key = (str(project_path(project)), relative_path)
        with _BORROWED_MEDIA_LOCK:
            cached = _BORROWED_MEDIA_CACHE.get(key)
            if cached is not None:
                _BORROWED_MEDIA_CACHE.move_to_end(key)
        root = data_root()

        def matches(table, field, raw):
            read_guard.check_cancelled()
            try:
                if table == "vis_episode_payloads":
                    raw = decode_episode_blob(raw, root=root)
                return relative_path in media_paths(table, field, raw)
            except (OSError, ValueError, RecursionError, zlib.error):
                return False

        with db(project, readonly=True, streaming_scan=True) as conn:
            conn.execute("BEGIN")
            tables = {
                row[0]
                for row in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'"
                )
            }
            if cached and cached[0] in tables:
                table, field, row_id = cached
                pk = "episode_id" if table == "vis_episode_payloads" else "rowid"
                row = conn.execute(
                    f'SELECT "{field}" FROM "{table}" WHERE {pk}=?', (row_id,)
                ).fetchone()
                if row is not None and matches(table, field, row[0]):
                    return True
            for table, fields in MEDIA_FIELDS.items():
                if table not in tables:
                    continue
                cols = {row[1] for row in conn.execute(f'PRAGMA table_info("{table}")')}
                pk = "episode_id" if table == "vis_episode_payloads" else "rowid"
                for field in fields:
                    if field not in cols:
                        continue
                    sql = f'SELECT {pk}, "{field}" FROM "{table}"'
                    args: tuple[str, ...] = ()
                    if table != "vis_episode_payloads":
                        sql += f' WHERE instr(CAST("{field}" AS TEXT), ?) > 0 OR instr(CAST("{field}" AS TEXT), ?) > 0'
                        args = (relative_path, "\\")
                    for row_id, raw in conn.execute(sql, args):
                        if matches(table, field, raw):
                            with _BORROWED_MEDIA_LOCK:
                                _BORROWED_MEDIA_CACHE[key] = (table, field, row_id)
                                _BORROWED_MEDIA_CACHE.move_to_end(key)
                                while (
                                    len(_BORROWED_MEDIA_CACHE)
                                    > _BORROWED_MEDIA_CACHE_MAX
                                ):
                                    _BORROWED_MEDIA_CACHE.popitem(last=False)
                            return True
    except (FileNotFoundError, ValueError, sqlite3.Error, OSError):
        return False
    return False


def _safe_media_parts(project: str, relative_path: str) -> list[str]:
    if (
        not isinstance(relative_path, str)
        or not relative_path
        or len(relative_path) > 2048
        or "\x00" in relative_path
        or "\\" in relative_path
    ):
        raise ValueError("Invalid media path")
    parts = relative_path.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise ValueError("Unsafe media path")
    expected_prefix = canonical_project_name(project)
    if len(parts) < 2:
        raise ValueError("Media path must belong to the requested project")
    if parts[0] != expected_prefix and not project_references_borrowed_media(
        project, relative_path
    ):
        raise ValueError("Media path must belong to the requested project")
    ext = Path(parts[-1]).suffix.lower()
    if ext not in ALL_MEDIA_MIME:
        raise ValueError(f"Unsupported media file type: {ext or 'none'}")
    return parts


def parse_byte_range(header: str | None, total_size: int) -> tuple[int, int] | None:
    """Parse a single RFC 9110 ``bytes=...`` Range header into inclusive ``(start, end)``."""
    if not header:
        return None
    raw = header.strip()
    if not raw.lower().startswith("bytes="):
        return None
    spec = raw[6:].strip()
    if not spec or "," in spec or "-" not in spec:
        return None
    start_s, end_s = spec.split("-", 1)
    start_s, end_s = start_s.strip(), end_s.strip()
    if not start_s and not end_s:
        return None
    try:
        if not start_s:
            suffix = int(end_s)
            if suffix <= 0 or total_size <= 0:
                raise RangeNotSatisfiable(total_size)
            start = max(0, total_size - suffix)
            end = total_size - 1
            return start, end
        start = int(start_s)
        if start < 0:
            return None
        if total_size <= 0 or start >= total_size:
            raise RangeNotSatisfiable(total_size)
        if not end_s:
            return start, total_size - 1
        end = int(end_s)
        if end < start:
            raise RangeNotSatisfiable(total_size)
        return start, min(end, total_size - 1)
    except ValueError as exc:
        if isinstance(exc, RangeNotSatisfiable):
            raise
        return None


def open_media_file(
    project: str, relative_path: str, *, max_bytes: int | None = None
) -> tuple[int, int, str, int, Path]:
    """Open a project-scoped Trackio media file with strict O_NOFOLLOW containment.

    Returns ``(file_fd, file_size, mime, mtime_ns, safe_path)``. Caller owns ``file_fd``.
    """
    facts.project_info(project)
    parts = _safe_media_parts(project, relative_path)
    media_root = (data_root() / "media").resolve()
    if not media_root.is_dir():
        raise FileNotFoundError("Media file not found")

    ext = Path(parts[-1]).suffix.lower()
    mime = ALL_MEDIA_MIME[ext]
    limit = (
        max_bytes
        if max_bytes is not None
        else (
            MAX_STREAM_MEDIA_BYTES
            if mime.startswith(("video/", "audio/"))
            else MAX_MEDIA_BYTES
        )
    )

    dir_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    try:
        fd = os.open(media_root, os.O_RDONLY | os.O_DIRECTORY)
    except OSError as exc:
        raise FileNotFoundError("Media file not found") from exc

    try:
        for segment in parts[:-1]:
            try:
                child = os.open(segment, dir_flags, dir_fd=fd)
            except OSError as exc:
                raise FileNotFoundError("Media file not found") from exc
            os.close(fd)
            fd = child

        try:
            file_fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW, dir_fd=fd)
        except OSError as exc:
            raise FileNotFoundError("Media file not found") from exc
    finally:
        os.close(fd)

    try:
        info = os.fstat(file_fd)
        if not stat.S_ISREG(info.st_mode):
            raise FileNotFoundError("Media path is not a regular file")
        if info.st_size > limit:
            raise ValueError("Media file exceeds maximum allowed size")
        safe_path = media_root.joinpath(*parts)
        return file_fd, int(info.st_size), mime, int(info.st_mtime_ns), safe_path
    except BaseException:
        os.close(file_fd)
        raise


def read_media(project: str, relative_path: str) -> tuple[bytes, str]:
    """Read a project-scoped Trackio media file without following symlinks outside media root."""
    file_fd, _size, mime, _mtime_ns, _path = open_media_file(
        project, relative_path, max_bytes=MAX_MEDIA_BYTES
    )
    try:
        with os.fdopen(file_fd, "rb") as handle:
            file_fd = -1
            data = handle.read(MAX_MEDIA_BYTES + 1)
    finally:
        if file_fd >= 0:
            os.close(file_fd)

    if len(data) > MAX_MEDIA_BYTES:
        raise ValueError("Media file exceeds maximum allowed size")
    return data, mime


def _prune_preview_cache(cache_dir: Path) -> None:
    global _PREVIEW_PRUNE_WRITES, _PREVIEW_PRUNE_LAST_TS
    now = time.monotonic()
    with _PREVIEW_PRUNE_LOCK:
        _PREVIEW_PRUNE_WRITES += 1
        if (
            _PREVIEW_PRUNE_WRITES < _PREVIEW_PRUNE_BATCH
            and now - _PREVIEW_PRUNE_LAST_TS < _PREVIEW_PRUNE_INTERVAL_S
        ):
            return
        _PREVIEW_PRUNE_WRITES = 0
        _PREVIEW_PRUNE_LAST_TS = now
    try:
        entries = list(cache_dir.iterdir())
        if len(entries) <= _PREVIEW_CACHE_MAX_FILES:
            return
        entries.sort(key=lambda p: p.stat().st_mtime)
        for victim in entries[: len(entries) - (_PREVIEW_CACHE_MAX_FILES // 2)]:
            try:
                victim.unlink()
            except OSError:
                pass
    except OSError:
        pass


def read_media_preview(
    project: str,
    relative_path: str,
    *,
    preview: str | None = None,
    max_width: int | None = None,
) -> tuple[bytes, str] | None:
    """Return a cached low-bandwidth thumbnail (image) or poster frame (video), or None."""
    file_fd, size, mime, mtime_ns, safe_path = open_media_file(project, relative_path)
    try:
        width = max(64, min(int(max_width or 480), 2048))
        try:
            cache_dir = sidecar_dir(data_root(), "media-previews", create=False)
        except OSError:
            return None
        key = digest([project, relative_path, size, mtime_ns, preview or "", width])

        if preview == "poster":
            if not mime.startswith("video/"):
                return None
            cached = cache_dir / f"{key}.jpg"
            if cached.is_file() and not cached.is_symlink():
                return cached.read_bytes(), "image/jpeg"
            ffmpeg = shutil.which("ffmpeg")
            if not ffmpeg:
                return None
            # Re-verify path identity matches the O_NOFOLLOW fd before invoking ffmpeg.
            fd_info = os.fstat(file_fd)
            path_info = os.lstat(safe_path)
            if (
                stat.S_ISLNK(path_info.st_mode)
                or path_info.st_ino != fd_info.st_ino
                or path_info.st_dev != fd_info.st_dev
            ):
                return None
            with _MEDIA_PREVIEW_GATE.acquire(("poster", key)):
                if cached.is_file() and not cached.is_symlink():
                    return cached.read_bytes(), "image/jpeg"
                try:
                    cache_dir = sidecar_dir(data_root(), "media-previews", create=True)
                except OSError:
                    return None
                cached = cache_dir / f"{key}.jpg"
                with read_guard.MEDIA_TRANSCODE_BULKHEAD.acquire():
                    if cached.is_file() and not cached.is_symlink():
                        return cached.read_bytes(), "image/jpeg"
                    tmp_fd, tmp_name = tempfile.mkstemp(
                        prefix=".poster-", suffix=".jpg", dir=cache_dir
                    )
                    os.close(tmp_fd)
                    tmp_path = Path(tmp_name)
                    try:
                        rc = read_guard.run_cancellable_subprocess(
                            [
                                ffmpeg,
                                "-hide_banner",
                                "-loglevel",
                                "error",
                                "-y",
                                "-i",
                                str(safe_path),
                                "-frames:v",
                                "1",
                                "-vf",
                                f"scale='min({width},iw)':-2",
                                "-q:v",
                                "5",
                                str(tmp_path),
                            ],
                            timeout=6.0,
                        )
                        if (
                            rc != 0
                            or not tmp_path.is_file()
                            or tmp_path.stat().st_size == 0
                        ):
                            tmp_path.unlink(missing_ok=True)
                            return None
                        data = tmp_path.read_bytes()
                        os.replace(tmp_path, cached)
                        _prune_preview_cache(cache_dir)
                        return data, "image/jpeg"
                    except (OSError, subprocess.SubprocessError):
                        tmp_path.unlink(missing_ok=True)
                        return None
                    except BaseException:
                        tmp_path.unlink(missing_ok=True)
                        raise

        if max_width is not None and mime.startswith("image/") and mime != "image/gif":
            cached = cache_dir / f"{key}.webp"
            if cached.is_file() and not cached.is_symlink():
                return cached.read_bytes(), "image/webp"
            try:
                from PIL import Image
            except ImportError:
                return None
            with _MEDIA_PREVIEW_GATE.acquire(("thumb", key)):
                if cached.is_file() and not cached.is_symlink():
                    return cached.read_bytes(), "image/webp"
                with read_guard.MEDIA_TRANSCODE_BULKHEAD.acquire():
                    if cached.is_file() and not cached.is_symlink():
                        return cached.read_bytes(), "image/webp"
                    with os.fdopen(file_fd, "rb") as handle:
                        file_fd = -1
                        try:
                            with Image.open(handle) as img:
                                if img.width <= width:
                                    return None
                                img.thumbnail((width, width * 4))
                                buf = io.BytesIO()
                                img.save(buf, format="WEBP", quality=80)
                                data = buf.getvalue()
                        except Exception:
                            return None
                    read_guard.check_cancelled()
                    try:
                        cache_dir = sidecar_dir(
                            data_root(), "media-previews", create=True
                        )
                        cached = cache_dir / f"{key}.webp"
                        tmp_fd, tmp_name = tempfile.mkstemp(
                            prefix=".thumb-", suffix=".webp", dir=cache_dir
                        )
                        try:
                            with os.fdopen(tmp_fd, "wb") as out:
                                out.write(data)
                            os.replace(tmp_name, cached)
                            _prune_preview_cache(cache_dir)
                        except OSError:
                            Path(tmp_name).unlink(missing_ok=True)
                    except OSError:
                        pass
                    return data, "image/webp"

        return None
    finally:
        if file_fd >= 0:
            os.close(file_fd)
