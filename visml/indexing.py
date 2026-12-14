"""In-memory per-project indexing & background materialization progress registry.

Layer-0 module (zero imports from other `visml.*` modules). Exposes O(1) version
counters and coalesced progress snapshots for both REST (`GET /projects/{p}/indexing`)
and WebSocket (`indexing.progress`) progressive cold-boot UI feedback.
"""

from __future__ import annotations

import threading
import time
from typing import Any

_LOCK = threading.Lock()
_PHASE_PRIORITY = ("catalog", "materializing")
# project -> phase -> progress dict
_ACTIVE: dict[str, dict[str, dict[str, Any]]] = {}
# project -> monotonic sequence counter for O(1) idle polling
_SEQ: dict[str, int] = {}


def _bump(project: str) -> int:
    seq = _SEQ.get(project, 0) + 1
    _SEQ[project] = seq
    return seq


def update(
    project: str,
    phase: str,
    *,
    runs_done: int,
    runs_total: int,
    rows_scanned: int = 0,
    rows_total: int | None = None,
) -> None:
    """Publish or update an active indexing phase for `project`."""
    now = time.time()
    with _LOCK:
        phases = _ACTIVE.setdefault(project, {})
        existing = phases.get(phase)
        started_at = existing["started_at"] if existing is not None else now
        phases[phase] = {
            "project": project,
            "active": True,
            "phase": phase,
            "runs_done": max(0, int(runs_done)),
            "runs_total": max(0, int(runs_total)),
            "rows_scanned": max(0, int(rows_scanned)),
            "rows_total": int(rows_total) if rows_total is not None else None,
            "started_at": started_at,
            "updated_at": now,
        }
        _bump(project)


def finish(project: str, phase: str) -> None:
    """Mark an indexing phase finished for `project`."""
    with _LOCK:
        phases = _ACTIVE.get(project)
        if not phases or phase not in phases:
            return
        phases.pop(phase, None)
        if not phases:
            _ACTIVE.pop(project, None)
        _bump(project)


def version(project: str) -> int:
    """Return O(1) monotonic change token for `project` indexing state."""
    with _LOCK:
        return _SEQ.get(project, 0)


def snapshot(project: str) -> dict[str, Any]:
    """Return current progress snapshot for `project` (prioritizing `catalog`)."""
    with _LOCK:
        seq = _SEQ.get(project, 0)
        phases = _ACTIVE.get(project)
        if phases:
            for name in _PHASE_PRIORITY:
                if name in phases:
                    return dict(phases[name], seq=seq)
            first = next(iter(phases.values()))
            return dict(first, seq=seq)
        return {
            "project": project,
            "active": False,
            "phase": "idle",
            "runs_done": 0,
            "runs_total": 0,
            "rows_scanned": 0,
            "rows_total": None,
            "started_at": None,
            "updated_at": None,
            "seq": seq,
        }


def reset() -> None:
    """Clear all in-memory indexing progress (test helper)."""
    with _LOCK:
        _ACTIVE.clear()
        _SEQ.clear()
