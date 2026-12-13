"""Normalize Trackio media for both sample cells and trace messages."""

import math
from pathlib import Path
from typing import Any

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
