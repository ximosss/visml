"""Normalize Trackio media for both sample cells and trace messages."""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import stat
import tempfile
import zlib
from collections.abc import Iterator
from pathlib import Path
from typing import Any

EPISODE_BLOB_ZLIB_PREFIX = b"Z1"
EPISODE_BLOB_CAS_PREFIX = b"C1:"
EPISODE_BLOB_CAS_THRESHOLD = 65_536
EPISODE_BLOB_DIRNAME = ".visml-blobs"
_EPISODE_BLOB_COMPRESS_MIN_BYTES = 512
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_CAS_PTR_RE = re.compile(rb"^C1:([0-9a-f]{64}):([1-9][0-9]*)$")


# Factual JSON columns containing file references. Episode cold payloads need
# decode_episode_blob before the same traversal (inline, zlib or CAS).
MEDIA_COLUMNS = (
    ("metrics", ("metrics",)),
    ("system_metrics", ("metrics",)),
    ("traces", ("messages", "metadata", "spans")),
    ("vis_episodes", ("metadata", "summary", "media_json", "payload")),
)


def media_reference(item: dict) -> str | None:
    """Return this object's path relative to media/, ignoring resource-only parts."""
    tag = item.get("_type")
    if isinstance(tag, str) and tag.startswith("trackio."):
        path = item.get("file_path")
    elif tag == "vis.media" or item.get("type") == "media":
        path = item.get("path")
    else:
        return None
    if path is not None and not isinstance(path, str):
        raise ValueError("Invalid native media path")
    return path


def media_paths(raw: bytes | memoryview | str | None) -> Iterator[str]:
    """Enumerate nested media in one decoded JSON record, including message parts."""
    if raw is None:
        return
    text = raw if isinstance(raw, str) else bytes(raw).decode("utf-8")
    if "file_path" not in text and "media" not in text and r"\u" not in text:
        return
    stack = [json.loads(text)]
    while stack:
        node = stack.pop()
        if isinstance(node, dict):
            path = media_reference(node)
            if path is not None:
                yield path
            stack.extend(node.values())
        elif isinstance(node, list):
            stack.extend(node)


def episode_blob_relpath(digest: str) -> str:
    """Return canonical managed relative path for an externalized episode blob."""
    if not _SHA256_RE.fullmatch(digest):
        raise ValueError("Invalid episode blob SHA-256 digest")
    return f"{EPISODE_BLOB_DIRNAME}/sha256/{digest[:2]}/{digest}.epz"


def parse_episode_blob_ref(raw: bytes | memoryview | str) -> tuple[str, int] | None:
    """Return `(sha256_hex, size_bytes)` if `raw` is a `C1:<sha256>:<size>` CAS pointer."""
    if isinstance(raw, str):
        data = raw.encode("utf-8")
    else:
        data = bytes(raw)
    if not data.startswith(EPISODE_BLOB_CAS_PREFIX):
        return None
    match = _CAS_PTR_RE.fullmatch(data)
    if not match:
        raise ValueError("Corrupt episode CAS blob pointer")
    return match.group(1).decode("ascii"), int(match.group(2))


def _fsync_dir(path: Path) -> None:
    dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)
    try:
        dir_fd = os.open(path, dir_flags)
    except OSError:
        return
    try:
        os.fsync(dir_fd)
    except OSError:
        pass
    finally:
        os.close(dir_fd)


def _ensure_no_symlink_dir(
    root: Path, parts: tuple[str, ...]
) -> tuple[Path, list[Path]]:
    """Create nested directories under `root` without ever traversing symlinks."""
    current = root.resolve()
    created: list[Path] = []
    for part in parts:
        nxt = current / part
        try:
            info = nxt.lstat()
        except FileNotFoundError:
            nxt.mkdir(mode=0o755, exist_ok=True)
            info = nxt.lstat()
            if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
                raise ValueError(f"Unsafe episode blob directory: {part}")
            created.append(current)
            created.append(nxt)
        else:
            if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
                raise ValueError(f"Unsafe episode blob directory: {part}")
        current = nxt
    return current, created


def _write_cas_blob(root: Path, digest: str, blob: bytes) -> None:
    rel = episode_blob_relpath(digest)
    parent_dir, created_dirs = _ensure_no_symlink_dir(
        root, (EPISODE_BLOB_DIRNAME, "sha256", digest[:2])
    )
    target = parent_dir / f"{digest}.epz"
    try:
        info = target.lstat()
    except FileNotFoundError:
        info = None
    if info is not None:
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
            raise ValueError(f"Unsafe episode blob path: {rel}")
        if info.st_size == len(blob):
            return
    fd, tmp_name = tempfile.mkstemp(prefix=".epz-", dir=parent_dir)
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(blob)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, target)
        _fsync_dir(parent_dir)
        seen: set[Path] = {parent_dir}
        for directory in created_dirs:
            if directory not in seen:
                seen.add(directory)
                _fsync_dir(directory)
    finally:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)


def _read_cas_blob(root: Path, digest: str, expected_size: int) -> bytes:
    rel = episode_blob_relpath(digest)
    parts = rel.split("/")
    dir_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    try:
        fd = os.open(root.resolve(), os.O_RDONLY | os.O_DIRECTORY)
    except OSError as exc:
        raise FileNotFoundError(f"Episode blob not found: {rel}") from exc
    try:
        for seg in parts[:-1]:
            try:
                nxt = os.open(seg, dir_flags, dir_fd=fd)
            except OSError as exc:
                raise FileNotFoundError(f"Episode blob not found: {rel}") from exc
            os.close(fd)
            fd = nxt
        try:
            file_fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW, dir_fd=fd)
        except OSError as exc:
            raise FileNotFoundError(f"Episode blob not found: {rel}") from exc
    finally:
        os.close(fd)
    try:
        info = os.fstat(file_fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size != expected_size:
            raise ValueError(f"Episode blob size mismatch: {rel}")
        with os.fdopen(file_fd, "rb") as handle:
            file_fd = -1
            data = handle.read(expected_size + 1)
    finally:
        if file_fd >= 0:
            os.close(file_fd)
    if len(data) != expected_size or hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"Episode blob integrity mismatch: {rel}")
    return data


def encode_episode_blob(
    encoded: str,
    *,
    root: Path | None = None,
    cas_threshold: int = EPISODE_BLOB_CAS_THRESHOLD,
) -> bytes:
    """Encode a cold payload JSON string; spill compressed blobs >64 KiB to CAS when `root` is set."""
    raw = encoded.encode("utf-8")
    blob = (
        EPISODE_BLOB_ZLIB_PREFIX + zlib.compress(raw, 1)
        if len(raw) >= _EPISODE_BLOB_COMPRESS_MIN_BYTES
        else raw
    )
    if root is not None and len(blob) > cas_threshold:
        digest = hashlib.sha256(blob).hexdigest()
        _write_cas_blob(Path(root), digest, blob)
        return f"C1:{digest}:{len(blob)}".encode("ascii")
    return blob


def decode_episode_blob(
    raw: bytes | memoryview | str, *, root: Path | None = None
) -> str:
    """Decode a cold payload blob (inline raw/zlib or CAS `C1:<sha256>:<size>`) back to JSON text."""
    if isinstance(raw, str):
        data = raw.encode("utf-8")
    else:
        data = bytes(raw)
    ref = parse_episode_blob_ref(data)
    if ref is not None:
        if root is None:
            raise ValueError(
                "Episode CAS data_root is required to resolve external blob"
            )
        digest, expected_size = ref
        data = _read_cas_blob(Path(root), digest, expected_size)
    if data.startswith(EPISODE_BLOB_ZLIB_PREFIX):
        return zlib.decompress(data[len(EPISODE_BLOB_ZLIB_PREFIX) :]).decode("utf-8")
    return data.decode("utf-8")


_IMAGE_MIME = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
    ".avif": "image/avif",
}
_AUDIO_MIME = {
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".flac": "audio/flac",
    ".m4a": "audio/mp4",
}
_VIDEO_MIME = {
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".m4v": "video/mp4",
}
ALL_MEDIA_MIME = {**_IMAGE_MIME, **_AUDIO_MIME, **_VIDEO_MIME}
_TRACKIO_MEDIA_TYPES = {
    "trackio.image": "image",
    "trackio.audio": "audio",
    "trackio.video": "video",
}


def clean_json(value: Any) -> Any:
    if isinstance(value, float) and not math.isfinite(value):
        return {"nonfinite": str(value)}
    if isinstance(value, dict):
        return {str(k): clean_json(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [clean_json(v) for v in value]
    return value


def _infer_kind_and_mime(raw_kind: str, rel_path: str) -> tuple[str, str]:
    ext = Path(rel_path).suffix.lower()
    if ext == ".gif":
        return "image", "image/gif"
    if ext in _IMAGE_MIME:
        return "image", _IMAGE_MIME[ext]
    if ext in _AUDIO_MIME:
        return "audio", _AUDIO_MIME[ext]
    if ext in _VIDEO_MIME:
        if raw_kind == "audio" and ext == ".webm":
            return "audio", "audio/webm"
        return "video", _VIDEO_MIME[ext]
    fallback_mime = {
        "image": "image/png",
        "audio": "audio/wav",
        "video": "video/mp4",
    }.get(raw_kind, "application/octet-stream")
    return raw_kind, fallback_mime


def is_media_dict(value: Any) -> bool:
    if not isinstance(value, dict):
        return False
    tag = value.get("_type")
    if (
        isinstance(tag, str)
        and tag in _TRACKIO_MEDIA_TYPES
        and isinstance(value.get("file_path"), str)
    ):
        return True
    if (
        tag == "vis.media"
        and value.get("kind") in ("image", "audio", "video")
        and isinstance(value.get("path"), str)
    ):
        return True
    return False


def normalize_media(value: dict[str, Any]) -> dict[str, Any]:
    tag = value.get("_type")
    if tag == "vis.media":
        rel_path = str(value["path"]).replace("\\", "/")
        raw_kind = str(value["kind"])
    else:
        rel_path = str(value["file_path"]).replace("\\", "/")
        raw_kind = _TRACKIO_MEDIA_TYPES[str(tag)]
    kind, mime = _infer_kind_and_mime(raw_kind, rel_path)
    out: dict[str, Any] = {
        "_type": "vis.media",
        "kind": kind,
        "path": rel_path,
        "mime": value.get("mime") or mime,
    }
    if value.get("caption") is not None:
        out["caption"] = str(value["caption"])
    if isinstance(value.get("meta"), dict):
        out["meta"] = clean_json(value["meta"])
    return out
