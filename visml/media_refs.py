"""File reference grammar shared by maintenance and live WAL reads.

Only declared columns carry managed media. A bare 'type' is meaningful only in
episode message and tool-event content (`vis_episodes` / `vis_episode_payloads`).
User config, scores, trace messages, metadata inside a part and arbitrary
managed_path fields cannot declare a file dependency without a declared `_type`.
"""

from __future__ import annotations

import json
import zlib
from collections.abc import Iterator

MEDIA_COLUMNS = (
    ("metrics", ("metrics",)),
    ("system_metrics", ("metrics",)),
    ("traces", ("messages", "metadata", "spans")),
    ("vis_episodes", ("payload",)),
)
COLD_TABLE = "vis_episode_payloads"
MEDIA_FIELDS = dict((*MEDIA_COLUMNS, (COLD_TABLE, ("payload",))))
NATIVE_TAGS = frozenset(
    {
        "trackio.image",
        "trackio.audio",
        "trackio.video",
        "trackio.html",
        "trackio.object3d",
    }
)
MEDIA_KINDS = ("image", "audio", "video")


def episode_media_path(part: dict) -> str | None:
    """Validate the file-bearing portion on write and again on extraction."""
    if part.get("kind") not in MEDIA_KINDS:
        raise ValueError(f"media kind must be one of {MEDIA_KINDS}")
    path = part.get("path")
    if path is None:
        if not part.get("resource_id"):
            raise ValueError("media part requires path or resource_id")
        return None
    if (
        not isinstance(path, str)
        or len(path.encode()) > 2048
        or "\\" in path
        or "\x00" in path
        or any(seg in ("", ".", "..") for seg in path.split("/"))
    ):
        raise ValueError("Unsafe media.path")
    return path


def _content_paths(messages: list) -> Iterator[str]:
    for message in messages:
        content = message.get("content") if isinstance(message, dict) else None
        if isinstance(content, list):
            for part in content:
                if isinstance(part, dict) and part.get("type") == "media":
                    path = episode_media_path(part)
                    if path is not None:
                        yield path


def media_paths(
    table: str, field: str, raw: bytes | memoryview | str | None
) -> Iterator[str]:
    """Read one factual field, after any CAS/zlib payload decoding by caller."""
    if raw is None or field not in MEDIA_FIELDS.get(table, ()):
        return
    if isinstance(raw, str):
        text = raw
    else:
        raw_bytes = bytes(raw)
        if raw_bytes[:2] == b"Z1":
            raw_bytes = zlib.decompress(raw_bytes[2:])
        text = raw_bytes.decode("utf-8")
    if "file_path" not in text and "media" not in text and r"\u" not in text:
        return
    data = json.loads(text)
    if table in ("vis_episodes", COLD_TABLE):
        if not isinstance(data, dict):
            raise ValueError("Invalid episode payload")
        for key in ("messages", "tool_events"):
            messages = data.get(key, [])
            if not isinstance(messages, list):
                raise ValueError(f"Invalid episode {key}")
            yield from _content_paths(messages)
        return
    # Native media may be embedded in nested tables and trace structures.
    stack = [data]
    while stack:
        node = stack.pop()
        if isinstance(node, dict):
            tag = node.get("_type")
            if isinstance(tag, str) and (tag in NATIVE_TAGS or tag == "vis.media"):
                path = node.get("path" if tag == "vis.media" else "file_path")
                if path is not None:
                    if not isinstance(path, str) or not path:
                        raise ValueError("Invalid native media path")
                    yield path.replace("\\", "/")
            stack.extend(node.values())
        elif isinstance(node, list):
            stack.extend(node)
