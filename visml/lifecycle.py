"""Protect committed move aliases and their retained managed resources."""

from __future__ import annotations

import contextlib
import sqlite3
from pathlib import Path

from visml.run_moves import RunMoveError, admission


class RunIdentityReserved(RunMoveError):
    """A deleted move destination cannot be reused for an unrelated run."""


def _catalogs(root):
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


def check_reserved_identity(conn, run_id, *, root=None, project=None):
    """On an admitted caller connection, reserve deleted destinations of old aliases.

    No existing factual run is blocked: legitimate resume remains available.
    Whole-project deletion protects source alias catalogs, so these reservations
    cannot disappear through the public SDK. No private user payload is inspected.
    """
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
    root = path.parent if root is None else Path(root)
    project = path.stem if project is None else project
    for _, other, tables in _catalogs(root):
        if (
            "vis_run_redirects" in tables
            and other.execute(
                "SELECT 1 FROM vis_run_redirects WHERE target_project=? AND target_run_id=? LIMIT 1",
                (project, run_id),
            ).fetchone()
        ):
            raise RunIdentityReserved(
                "Deleted move destination ID is reserved by historical aliases; restore a backup or use a new ID"
            )


def artifact_catalog(project):
    from trackio.sqlite_storage import SQLiteStorage
    from visml.storage import db

    result = SQLiteStorage.get_artifacts(project)
    with db(project) as conn:
        if not conn.execute(
            "SELECT 1 FROM sqlite_master WHERE name='vis_artifact_producer_redirects'"
        ).fetchone():
            return result
        rows = conn.execute(
            "SELECT a.name,v.version,r.* FROM vis_artifact_producer_redirects r "
            "JOIN artifact_versions v ON v.id=r.artifact_version_id JOIN artifacts a ON a.id=v.artifact_id "
            "ORDER BY a.name,v.version"
        ).fetchall()
    for artifact in result:
        artifact["moved_producers"] = [
            {
                **dict(row),
                "address": f"vis://{row['target_project']}/run/{row['target_run_id']}",
            }
            for row in rows
            if row["name"] == artifact["name"]
        ]
    return result


@contextlib.contextmanager
def project_deletion(project):
    """Hold admission over the entire deletion, refusing retained move dependencies."""
    from trackio.sqlite_storage import SQLiteStorage
    from visml.storage import data_root

    root = data_root()
    if not root.is_dir():
        yield
        return
    canonical = SQLiteStorage.get_project_db_path(project).stem
    with admission(data_dir=root):
        for owner, conn, tables in _catalogs(root):
            if "vis_run_redirects" not in tables:
                continue
            if (
                owner == canonical
                and conn.execute("SELECT 1 FROM vis_run_redirects LIMIT 1").fetchone()
            ):
                raise RunMoveError(
                    "Project retains move aliases/media/artifacts for historical evidence; deletion is blocked"
                )
            if conn.execute(
                "SELECT 1 FROM vis_run_redirects WHERE target_project=? LIMIT 1",
                (canonical,),
            ).fetchone():
                raise RunMoveError(
                    "Project is a historical move destination; deletion would invalidate aliases"
                )
        yield
