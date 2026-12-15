"""Protect committed move aliases and their retained managed resources."""

from __future__ import annotations

import contextlib

from visml.admission import (
    RunIdentityReserved,
    RunMoveError,
    admission,
    check_reserved_identity,
    iter_project_catalogs,
)

_catalogs = iter_project_catalogs

__all__ = [
    "RunIdentityReserved",
    "RunMoveError",
    "admission",
    "artifact_catalog",
    "check_reserved_identity",
    "project_deletion",
]


def artifact_catalog(project):
    from trackio.sqlite_storage import SQLiteStorage
    from visml.storage import db

    result = SQLiteStorage.get_artifacts(project)
    with db(project, readonly=True) as conn:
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
