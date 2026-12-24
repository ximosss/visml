"""Shared admission locks, redirect lookups, identity reservations, and domain error types.

Layer-0 infrastructure module with zero imports from other ``visml`` modules so
storage, backup, lifecycle, navigation, and producers never form dependency cycles.
"""

from __future__ import annotations

import contextlib
import contextvars
import fcntl
import functools
import os
import re
import sqlite3
import stat
import subprocess
import sys
from pathlib import Path
from urllib.parse import quote

JOURNAL = ".visml-run-move"
LOCK = ".visml-run-move.lock"
internal_bypass_var = contextvars.ContextVar("visml_run_move_internal", default=False)
_bypass = internal_bypass_var

try:
    _BOOT_ID = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
except OSError:
    _BOOT_ID = "unknown"


class Conflict(ValueError):
    """Compare-and-swap conflict on a versioned resource."""


class BackupError(ValueError):
    """Unsafe, inconsistent, unsupported or corrupt backup/restore input."""


class RunMoveError(ValueError):
    pass


class RunIdentityMoved(RunMoveError):
    """Fatal producer admission failure; SDK safety wrappers must propagate."""


class PendingRunMove(RunMoveError):
    """Read/write admission denied; stop service/writers and explicitly recover."""


class RunMoveBusy(PendingRunMove):
    pass


class RunIdentityReserved(RunMoveError):
    """A deleted move destination cannot be reused for an unrelated run."""


def data_root() -> Path:
    from trackio.utils import TRACKIO_DIR

    return Path(TRACKIO_DIR).expanduser().resolve()


def safe_path(value) -> Path:
    """Reject symlinks in every existing component, including the caller's root."""
    path = Path(os.path.abspath(os.fspath(value)))
    for part in [*reversed(path.parents), path]:
        if part.is_symlink():
            raise BackupError(f"Symlink path is not allowed: {part}")
    return path


def _probe_process_identity(pid: int) -> str | None:
    """Return process identity, ``"exited"`` if absent/zombie, or ``None`` on transient probe failure."""
    if sys.platform.startswith("linux"):
        try:
            # Linux start time prevents accepting a recycled PID as the original producer.
            stat_fields = (
                Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
            )
            return (
                "exited"
                if stat_fields[0] == "Z"
                else "linux:" + _BOOT_ID + ":" + stat_fields[19]
            )
        except (OSError, IndexError):
            pass
    if sys.platform == "darwin":
        try:
            proc = subprocess.run(
                ["ps", "-o", "state=,lstart=", "-p", str(pid)],
                capture_output=True,
                text=True,
                timeout=2,
                check=False,
                env={**os.environ, "TZ": "UTC", "LC_ALL": "C"},
            )
            parts = proc.stdout.split()
            if proc.returncode == 0 and len(parts) >= 2:
                if parts[0].startswith("Z"):
                    return "exited"
                return "darwin:" + " ".join(parts[1:])
            return "exited"
        except (OSError, subprocess.SubprocessError):
            return None
    return "pid:" + str(pid)


def process_identity(pid: int) -> str:
    probed = _probe_process_identity(pid)
    return "pid:" + str(pid) if probed is None else probed


def alive(row) -> bool:
    if os.name != "posix":
        return False
    pid = row["pid"]
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    current = _probe_process_identity(pid)
    if current is None:
        return True
    if current == "exited":
        return False
    recorded = row["identity"]
    if recorded == f"pid:{pid}":
        return True
    return current == recorded


def resolve_root(data_dir=None) -> Path:
    if data_dir is None:
        data_dir = data_root()
    return safe_path(data_dir)


def require_regular_file(path: Path) -> Path:
    safe_path(path)
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise RunMoveError(f"Not a private regular file: {path}")
    return path


def validate_project_id(value) -> None:
    from trackio.project_rules import validate_project_name

    if not isinstance(value, str) or not re.fullmatch(
        r"[A-Za-z0-9][A-Za-z0-9_-]{0,119}", value
    ):
        raise RunMoveError("Canonical project ID required")
    validate_project_name(value)


def sqlite_tables(conn) -> set[str]:
    return {
        r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
    }


@contextlib.contextmanager
def admission_lock(root: Path, exclusive: bool = False):
    if not root.exists():
        raise FileNotFoundError(f"Data root not found: {root}")
    if not root.is_dir():
        raise RunMoveError("Data root must be a directory")
    path = root / LOCK
    if path.exists() or path.is_symlink():
        require_regular_file(path)
    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        if os.fstat(fd).st_nlink != 1:
            raise RunMoveError("Hardlinked admission lock")
        try:
            fcntl.flock(
                fd, (fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH) | fcntl.LOCK_NB
            )
        except BlockingIOError as exc:
            raise RunMoveBusy("Run move/admission is busy; retry offline") from exc
        yield
    finally:
        os.close(fd)


_root = resolve_root
_project = validate_project_id
_tables = sqlite_tables
_lock = admission_lock


@contextlib.contextmanager
def admission(*, data_dir=None):
    """Hold for the WHOLE connection/operation, not merely check-then-open."""
    if _bypass.get():
        yield
        return
    root = _root(data_dir)
    with _lock(root):
        marker = root / JOURNAL
        if marker.exists() or marker.is_symlink():
            raise PendingRunMove(
                "Pending run move; stop writers and call recover_run_moves"
            )
        yield


def admitted_connection(function):
    """Internal storage integration decorator for a connection contextmanager."""

    @functools.wraps(function)
    @contextlib.contextmanager
    def wrapper(db_path, *args, **kwargs):
        with admission(data_dir=Path(db_path).parent):
            with function(db_path, *args, **kwargs) as conn:
                yield conn

    return wrapper


def assert_no_pending_run_moves(*, data_dir=None) -> None:
    """Startup probe only; storage uses admission for lifetime protection.

    A first SDK init creates the root after this probe. Never create it here or
    relax admission for existing roots (including the connection lifetime).
    """
    root = _root(data_dir)
    if not root.exists():
        return
    with admission(data_dir=root):
        pass


@contextlib.contextmanager
def open_redirect_reader(path: Path):
    conn = sqlite3.connect(require_regular_file(path).as_uri() + "?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    try:
        yield conn
    finally:
        conn.close()


_redirect_reader = open_redirect_reader


def resolve_object_redirect(
    project, kind, object_id, *, data_dir=None, _tables_fn=_tables
):
    """Resolve one committed project-scoped object hop; never creates a DB."""
    root = _root(data_dir)
    _project(project)
    if not isinstance(kind, str) or not isinstance(object_id, str):
        raise RunMoveError("Object kind and ID must be strings")
    with admission(data_dir=root):
        path = root / (project + ".db")
        if not path.exists():
            return None
        with _redirect_reader(path) as conn:
            if "vis_object_redirects" not in _tables_fn(conn):
                return None
            row = conn.execute(
                "SELECT * FROM vis_object_redirects WHERE kind=? AND object_id=?",
                (kind, object_id),
            ).fetchone()
            if row:
                return {
                    "source_project": project,
                    "kind": kind,
                    "source_id": object_id,
                    "target_project": row["target_project"],
                    "target_id": row["target_id"],
                    "move_id": row["move_id"],
                    "address": f"vis://{row['target_project']}/{kind}/{quote(row['target_id'], safe='')}",
                }
    return None


def check_run_not_redirected(conn, run_id) -> None:
    """SDK guard on its existing connection; never permit reuse of moved IDs."""
    if "vis_run_redirects" in _tables(conn):
        row = conn.execute(
            "SELECT target_project,target_run_id FROM vis_run_redirects WHERE run_id=?",
            (run_id,),
        ).fetchone()
        if row:
            raise RunIdentityMoved(
                f"Run moved to vis://{row[0]}/run/{row[1]}; old ID is reserved"
            )


def resolve_run_redirect(project, run_id, *, data_dir=None, _tables_fn=_tables):
    """Return one committed redirect hop (dict) or None; pending always raises."""
    root = _root(data_dir)
    _project(project)
    with admission(data_dir=root):
        path = root / (project + ".db")
        if not path.exists():
            return None
        with _redirect_reader(path) as conn:
            if "vis_run_redirects" not in _tables_fn(conn):
                return None
            row = conn.execute(
                "SELECT * FROM vis_run_redirects WHERE run_id=?", (run_id,)
            ).fetchone()
            if row:
                return {
                    "source_project": project,
                    "source_run_id": run_id,
                    "target_project": row["target_project"],
                    "target_run_id": row["target_run_id"],
                    "move_id": row["move_id"],
                    "address": f"vis://{row['target_project']}/run/{quote(str(row['target_run_id']), safe='')}",
                }
    return None


def follow_run_redirects(
    project: str,
    run_id: str,
    *,
    data_dir=None,
    max_hops: int = 16,
    _tables_fn=_tables,
) -> tuple[str, str, list[dict]]:
    """Follow committed multi-hop run redirects up to ``max_hops`` with cycle detection."""
    cur_project, cur_run = project, run_id
    visited: set[tuple[str, str]] = set()
    hops: list[dict] = []
    while True:
        hop = resolve_run_redirect(
            cur_project, cur_run, data_dir=data_dir, _tables_fn=_tables_fn
        )
        if not hop:
            return cur_project, cur_run, hops
        identity = (cur_project, cur_run)
        if identity in visited or len(visited) >= max_hops:
            raise ValueError("Run redirect cycle or depth limit")
        visited.add(identity)
        hops.append(hop)
        cur_project = str(hop["target_project"])
        cur_run = str(hop["target_run_id"])


def iter_project_catalogs(root: Path):
    for path in sorted(root.glob("*.db")):
        if path.is_symlink():
            raise RunMoveError(
                "Cannot validate move dependencies through a database symlink"
            )
        try:
            with contextlib.closing(
                sqlite3.connect(
                    path.resolve().as_uri() + "?mode=ro", uri=True, timeout=0.2
                )
            ) as conn:
                conn.row_factory = sqlite3.Row
                tables = {
                    row[0]
                    for row in conn.execute(
                        "SELECT name FROM sqlite_master WHERE type='table'"
                    )
                }
                yield path.stem, conn, tables
        except sqlite3.Error as exc:
            raise RunMoveError(
                "Cannot inspect move dependencies; retry after resolving database locks/integrity"
            ) from exc


_catalogs = iter_project_catalogs


def check_reserved_identity(conn, run_id, *, root=None, project=None) -> None:
    """On an admitted caller connection, reserve deleted destinations of old aliases."""
    if (
        conn.execute(
            "SELECT 1 FROM sqlite_master WHERE name='vis_move_identities'"
        ).fetchone()
        and conn.execute(
            "SELECT 1 FROM vis_move_identities WHERE run_id=? AND deleted=1", (run_id,)
        ).fetchone()
    ):
        raise RunIdentityReserved(
            "Deleted moved run ID is reserved for historical evidence; restore a backup or use a new ID"
        )
    if conn.execute("SELECT 1 FROM configs WHERE run_id=?", (run_id,)).fetchone():
        return
    path = Path(conn.execute("PRAGMA database_list").fetchone()[2])
    root_path = path.parent if root is None else Path(root)
    project_name = path.stem if project is None else project
    for _, other, tables in _catalogs(root_path):
        if (
            "vis_run_redirects" in tables
            and other.execute(
                "SELECT 1 FROM vis_run_redirects WHERE target_project=? AND target_run_id=? LIMIT 1",
                (project_name, run_id),
            ).fetchone()
        ):
            raise RunIdentityReserved(
                "Deleted move destination ID is reserved by historical aliases; restore a backup or use a new ID"
            )
