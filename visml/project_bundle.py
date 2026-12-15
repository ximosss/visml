"""Offline, local-CLI-only single-project portability (PRD B9).

Stop the service AND SDK/file writers; keep source/parent paths quiescent until
return. This is not an HTTP arbitrary-path API or an online snapshot protocol.
Only explicitly project-owned Markdown is included (unscoped notes are external).
Registry/other-project links and artifact references remain references: we never
open their targets, fetch URLs, copy repos or external checkpoints. Source paths
in frozen contexts/provenance are historical, not portable executable settings;
reconfigure the repo and agent profiles on the receiving machine.

Uses backup's bounded, hashed, link-free archive and atomic no-replace tools.
Hashes detect corruption, not malicious authors. User-authored project content
may itself contain secrets: this is NOT a general-purpose content secret scrubber.
Local service tokens/config/agent credentials and other projects are not selected.
"""

from __future__ import annotations

import contextlib
import fcntl
import json
import os
import re
import shutil
import sqlite3
import tempfile
from pathlib import Path

from visml import backup, fs_ops
from visml.admission import BackupError

ProjectBundleError = BackupError
FORMAT_VERSION = 1
REPORT = "project-bundle.json"
LEGACY_WORKSPACE = "vis-workspace.db"
WARNINGS = [
    "Source paths in provenance, frozen contexts and artifact references are historical references; external checkpoints and repositories are not copied.",
    "After machine migration, reconfigure the project repo and local agent profiles/credentials before starting agents.",
    "Unscoped/shared notes are not implicitly owned by a project and are not included. Review external_dependencies.",
    "Frozen snapshots and project conversation history are preserved verbatim and may already contain raw data quoted from other projects; review historical content before sharing.",
]


def _project(project):
    from trackio.sqlite_storage import SQLiteStorage

    if not isinstance(project, str) or not re.fullmatch(
        r"[A-Za-z0-9][A-Za-z0-9_-]{0,119}", project
    ):
        raise ProjectBundleError("Expected a canonical project ID")
    SQLiteStorage.validate_project_name(project)
    if project.startswith(("vis-", "registry-")):
        raise ProjectBundleError(
            "Reserved internal namespace is not a portable project"
        )
    return project


def _tables(conn):
    return {
        r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
    }


def _references(text, source, project, dependencies):
    for target in sorted(
        set(re.findall(r"vis://[A-Za-z0-9_-]+/[^\s\"'<>\]\)]+", text))
    ):
        if target.split("/", 3)[2] != project:
            dependencies.add(("project-reference", source, target))
    # Markdown note links are references only, never recursive copy instructions.
    for target in re.findall(r"\]\(([^)]+\.md(?:#[^)]*)?)\)", text):
        dependencies.add(("note-reference", source, target))


def _structured_references(text, source, owned_notes, dependencies):
    """Report frozen note receipts without dereferencing or rewriting history."""
    if not text.startswith(("{", "[")):
        return
    try:
        value = json.loads(text)
    except (ValueError, RecursionError):
        return
    pending = [(value, 0)]
    budget = 100_000
    while pending:
        item, depth = pending.pop()
        budget -= 1
        if budget < 0 or depth > 64:
            raise ProjectBundleError(
                "Structured project data exceeds reference scan limits"
            )
        if isinstance(item, dict):
            path = item.get("path")
            if (
                isinstance(path, str)
                and path.endswith(".md")
                and path not in owned_notes
            ):
                dependencies.add(("external-note-reference", source, path))
            repo = item.get("repo")
            if isinstance(repo, str) and repo:
                dependencies.add(("source-repo", source, repo))
            pending.extend((v, depth + 1) for v in item.values())
        elif isinstance(item, list):
            pending.extend((v, depth + 1) for v in item)


def _notes(root, project, dependencies):
    from visml.notes import parse

    selected: set[str] = set()
    directory = root / "notes"
    if not directory.exists():
        return selected
    for path in sorted(directory.rglob("*.md")):
        relative = path.relative_to(directory).as_posix()
        if ".git" in path.relative_to(directory).parts or ".vis-deleted" in path.parts:
            continue
        if path.stat().st_size > 2_000_000:
            raise ProjectBundleError("Note exceeds 2 MB")
        text = path.read_text()
        try:
            fm, _ = parse(text)
        except (ValueError, RecursionError) as exc:
            raise ProjectBundleError(
                f"Cannot determine note ownership: {relative}"
            ) from exc
        if fm.get("project") == project:
            selected.add(relative)
            _references(text, "notes/" + relative, project, dependencies)
        elif f"vis://{project}/" in text:
            dependencies.add(("external-note", "notes", relative))
    return selected


def _artifact_files(conn, root, project, dependencies):
    tables = _tables(conn)
    selected: set[str] = set()
    if "artifact_versions" in tables:
        from trackio.cas import validate_logical_path

        for row in conn.execute("SELECT id,manifest FROM artifact_versions"):
            try:
                entries = json.loads(row["manifest"])
                if not isinstance(entries, list):
                    raise ValueError("Expected manifest list")
                for entry in entries:
                    validate_logical_path(entry["path"])
                    if "ref" in entry:
                        dependencies.add(
                            ("artifact-reference", str(row["id"]), str(entry["ref"]))
                        )
                        continue
                    digest = entry["digest"]
                    if not isinstance(digest, str) or not re.fullmatch(
                        "[0-9a-f]{64}", digest
                    ):
                        raise ValueError("Invalid blob digest")
                    name = f"artifacts/{project}/blobs/sha256/{digest[:2]}/{digest}"
                    path = root / name
                    if not path.is_file():
                        dependencies.add(
                            ("missing-artifact-blob", str(row["id"]), name)
                        )
                    elif (
                        fs_ops.hash_file(path) != digest
                        or path.stat().st_size != entry["size"]
                    ):
                        raise ProjectBundleError("Artifact blob integrity mismatch")
                    else:
                        selected.add(name)
            except (ValueError, KeyError, TypeError) as exc:
                raise ProjectBundleError("Invalid artifact manifest") from exc
    if "external_run_artifact_links" in tables:
        for row in conn.execute("SELECT * FROM external_run_artifact_links"):
            dependencies.add(
                (
                    "external-artifact",
                    "external_run_artifact_links",
                    f"{row['source_project']}/{row['source_artifact']}:v{row['source_version']}",
                )
            )
    return selected


def _native_media_files(conn, root, project, dependencies):
    """Include exact native references even when an offline move retained old paths."""
    selected: set[str] = set()
    tables = _tables(conn)

    def walk(value, source, depth=0):
        if depth > 40:
            raise ProjectBundleError("Native media nesting exceeds limit")
        if isinstance(value, dict):
            kind, file = value.get("_type"), value.get("file_path")
            if (
                isinstance(kind, str)
                and kind.startswith("trackio.")
                and file is not None
            ):
                if not isinstance(file, str):
                    raise ProjectBundleError("Invalid native media path")
                name = "media/" + file
                fs_ops.validate_member_path(name)
                path = fs_ops.safe_path(root / name)
                if fs_ops.is_excluded_name(name) or not path.is_file():
                    raise ProjectBundleError("Missing or excluded native media")
                selected.add(name)
                if not name.startswith(f"media/{project}/"):
                    dependencies.add(("borrowed-native-media", source, name))
                if len(selected) > 100000:
                    raise ProjectBundleError("Too many referenced media files")
            for child in value.values():
                walk(child, source, depth + 1)
        elif isinstance(value, list):
            for child in value:
                walk(child, source, depth + 1)

    for table, fields in (
        ("metrics", ("metrics",)),
        ("system_metrics", ("metrics",)),
        ("traces", ("messages", "metadata", "spans")),
    ):
        if table not in tables:
            continue
        columns = {row[1] for row in conn.execute(f'PRAGMA table_info("{table}")')}
        for field in fields:
            if field not in columns:
                continue
            for row in conn.execute(f'SELECT "{field}" FROM "{table}"'):
                text = row[0]
                if isinstance(text, bytes):
                    if b'"file_path"' not in text or b"trackio." not in text:
                        continue
                    try:
                        text = text.decode("utf-8")
                    except UnicodeDecodeError as exc:
                        raise ProjectBundleError(
                            "Invalid native media JSON bytes"
                        ) from exc
                if (
                    not isinstance(text, str)
                    or '"file_path"' not in text
                    or "trackio." not in text
                ):
                    continue
                try:
                    walk(json.loads(text), table)
                except (ValueError, TypeError, RecursionError) as exc:
                    raise ProjectBundleError("Invalid native media metadata") from exc
    return selected


def _resource_files(conn, root, dependencies):
    """Select only this catalog's verified CAS bytes; never open local_ref/path."""
    from visml import resources

    selected: set[str] = set()
    if "vis_resources" not in _tables(conn):
        return selected
    for row in conn.execute("SELECT run_id,id,payload FROM vis_resources"):
        source = f"vis_resources/{row['run_id']}/{row['id']}"
        try:
            record = json.loads(row["payload"])
            if not isinstance(record, dict):
                raise ValueError("Expected resource object")
            if record.get("type") == "artifact":
                for field in ("local_ref", "source_uri"):
                    if record.get(field):
                        dependencies.add(
                            ("resource-artifact-reference", source, str(record[field]))
                        )
            if record.get("status") != "available":
                if "managed_path" in record:
                    raise ValueError("Unavailable resource has managed bytes")
                continue
            digest, size = record["sha256"], record["size"]
            if (
                record.get("type") not in resources.SUPPORTED
                or not isinstance(digest, str)
                or not re.fullmatch("[0-9a-f]{64}", digest)
                or type(size) is not int
                or not 0 <= size <= resources.MAX_FILE_BYTES
            ):
                raise ValueError("Invalid resource digest/size/type")
            name = f".visml-resources/sha256/{digest[:2]}/{digest}"
            if record.get("managed_path") != name:
                raise ValueError("Invalid managed resource path")
            path = root / name
            if (
                not path.is_file()
                or path.stat().st_size != size
                or fs_ops.hash_file(path) != digest
            ):
                raise ValueError("Managed resource missing or hash/size mismatch")
            selected.add(name)
        except (ValueError, KeyError, TypeError) as exc:
            raise ProjectBundleError(f"Invalid managed resource: {source}") from exc
    return selected


def _filter_database(conn, owned_notes, project, dependencies):
    tables = _tables(conn)
    if "vis_note_changes" in tables:
        for row in conn.execute("SELECT id,path FROM vis_note_changes").fetchall():
            if row["path"] not in owned_notes:
                dependencies.add(
                    ("external-note-proposal", "vis_note_changes", row["path"])
                )
                conn.execute("DELETE FROM vis_note_changes WHERE id=?", (row["id"],))
    if "run_artifact_links" in tables:
        for row in conn.execute(
            "SELECT id,run_project FROM run_artifact_links WHERE run_project IS NOT NULL AND run_project != ?",
            (project,),
        ).fetchall():
            dependencies.add(
                ("external-artifact-consumer", "run_artifact_links", row["run_project"])
            )
            conn.execute("DELETE FROM run_artifact_links WHERE id=?", (row["id"],))
    conn.commit()
    # Deleted cross-project proposals must not survive in freelist pages.
    conn.execute("PRAGMA journal_mode=DELETE")
    conn.execute("VACUUM")
    fs_ops.check_sqlite_integrity(conn)


def export_project(project, output, *, data_dir=None) -> dict:
    """Offline portable export; never admit a half-published run move."""
    from visml.admission import admission
    from visml.storage import data_root

    root = fs_ops.safe_path(data_root() if data_dir is None else data_dir)
    with admission(data_dir=root):
        return _export_project_admitted(project, output, data_dir=root)


def _export_project_admitted(project, output, *, data_dir=None) -> dict:
    """Return {project, output, external_dependencies, warnings}; never overwrite.

    data_dir defaults to the SDK data root. Unknown/global files are omitted.
    Output and temporary staging must be outside the source root.
    """
    from visml.storage import data_root

    project = _project(project)
    root = fs_ops.safe_path(data_root() if data_dir is None else data_dir)
    output = fs_ops.safe_path(output)
    if not root.is_dir() or not output.parent.is_dir():
        raise ProjectBundleError("Source and output parent must exist")
    if fs_ops.is_within(output, root):
        raise ProjectBundleError(
            "Project bundle must be outside the source data directory"
        )
    if output.exists():
        raise FileExistsError(output)
    initial = fs_ops.fingerprint_tree(root)
    database = root / f"{project}.db"
    if not database.is_file():
        raise FileNotFoundError(database)
    dependencies: set[tuple[str, str, str]] = set()
    with contextlib.ExitStack() as stack:
        fd = os.open(
            root / "service.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600
        )
        lock = stack.enter_context(os.fdopen(fd, "a"))
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise ProjectBundleError(
                "Service is active; stop it before export"
            ) from exc
        writer = fs_ops.open_sqlite(database, "rw")
        stack.callback(writer.close)
        try:
            writer.execute("BEGIN IMMEDIATE")
        except sqlite3.Error as exc:
            raise ProjectBundleError(
                "SQLite writer is active; offline export required"
            ) from exc
        fs_ops.assert_no_active_writers(writer)
        fs_ops.check_sqlite_integrity(writer)
        baseline = fs_ops.fingerprint_tree(root)
        if baseline[f"{project}.db"][1][:2] != initial[f"{project}.db"][1][:2]:
            raise ProjectBundleError("Project database changed while acquiring locks")
        owned_notes = _notes(root, project, dependencies)
        with tempfile.TemporaryDirectory(
            prefix=".visml-project-", dir=output.parent
        ) as tmp:
            stage = Path(tmp) / "data"
            stage.mkdir(mode=0o700)
            target = stage / database.name
            with contextlib.closing(fs_ops.open_sqlite(database)) as source:
                with contextlib.closing(sqlite3.connect(target)) as dest:
                    source.backup(dest)
            with contextlib.closing(fs_ops.open_sqlite(target, "rw")) as dest:
                _filter_database(dest, owned_notes, project, dependencies)
                selected = _artifact_files(dest, root, project, dependencies)
                selected.update(_resource_files(dest, root, dependencies))
                selected.update(_native_media_files(dest, root, project, dependencies))
                for table in sorted(_tables(dest)):
                    # Stored project data is preserved, including exact frozen prompts.
                    quoted = '"' + table.replace('"', '""') + '"'
                    for row in dest.execute(f"SELECT * FROM {quoted}"):
                        for value in row:
                            if isinstance(value, str):
                                _references(value, table, project, dependencies)
                                _structured_references(
                                    value, table, owned_notes, dependencies
                                )
            selected.update("notes/" + name for name in owned_notes)
            for name, (kind, _, _, excluded) in baseline.items():
                if (
                    kind == "file"
                    and not excluded
                    and any(
                        name.startswith(f"{directory}/{project}/")
                        for directory in ("media", "logs", "runs")
                    )
                ):
                    selected.add(name)
            for name in sorted(selected):
                if name not in baseline or baseline[name][3]:
                    raise ProjectBundleError(f"Excluded or unsafe project file: {name}")
                dest = stage / name
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(root / name, dest)
            report = {
                "format": "visml-project-bundle",
                "version": FORMAT_VERSION,
                "project": project,
                "external_dependencies": [
                    dict(kind=k, source=s, target=t) for k, s, t in sorted(dependencies)
                ],
                "warnings": WARNINGS,
            }
            (stage / REPORT).write_text(
                json.dumps(report, ensure_ascii=False, sort_keys=True)
            )
            if fs_ops.fingerprint_tree(root) != baseline:
                raise ProjectBundleError("Source changed during project export")
            # Keep publication after the final source check, not inside create_backup.
            pending = Path(tmp) / "bundle.tar"
            backup.create_backup(pending, data_dir=stage)
            if fs_ops.fingerprint_tree(root) != baseline:
                raise ProjectBundleError("Source changed during project export")
            os.link(pending, output)
            fs_ops.fsync_directory(output.parent)
    return {**report, "output": str(output)}


def _check_legacy_workspace(stage: Path, owned_notes: set[str]) -> int:
    """Validate optional legacy v1 `vis-workspace.db` ownership & structure.

    Legacy single-project v1 bundles exported before the Markdown/Git notes
    migration may include `vis-workspace.db` containing only `vis_note_changes`
    rows for notes owned by this project. We strictly validate integrity,
    schema, and ownership, then discard the deprecated file on import.
    """
    path = stage / LEGACY_WORKSPACE
    if not path.exists():
        return 0
    with contextlib.closing(fs_ops.open_sqlite(path, immutable=True)) as conn:
        fs_ops.check_sqlite_integrity(conn)
        if (
            _tables(conn) != {"vis_note_changes"}
            or conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type IN ('trigger','view')"
            ).fetchone()
        ):
            raise ProjectBundleError("Bundle contains non-project workspace data")
        count = 0
        for row in conn.execute("SELECT path FROM vis_note_changes"):
            if row["path"] not in owned_notes:
                raise ProjectBundleError(
                    "Bundle contains non-project workspace proposals"
                )
            count += 1
    return count


def import_project(bundle, destination) -> dict:
    """Validate privately, then atomically publish a NEW independent SDK data root.

    Preserves project ID/addresses. No same-ID replacement/merge, repo checkout,
    agent launch or path following. Repoint the SDK/service at destination yourself.
    """
    destination = fs_ops.safe_path(destination)
    if destination.exists():
        raise FileExistsError(destination)
    if not destination.parent.is_dir():
        raise ProjectBundleError("Destination parent must exist")
    with tempfile.TemporaryDirectory(
        prefix=".visml-project-import-", dir=destination.parent
    ) as tmp:
        stage = Path(tmp) / "data"
        backup.restore_backup(bundle, stage)
        metadata = stage / REPORT
        if (
            not metadata.is_file()
            or metadata.stat().st_size > backup.MAX_MANIFEST_BYTES
        ):
            raise ProjectBundleError("Missing or oversized project bundle metadata")
        try:
            report = json.loads(metadata.read_text())
            if (
                report["format"] != "visml-project-bundle"
                or type(report["version"]) is not int
                or report["version"] != FORMAT_VERSION
            ):
                raise ValueError("Unsupported format/version")
            project = _project(report["project"])
            if not isinstance(report["external_dependencies"], list):
                raise ValueError("Invalid dependencies")
        except (ValueError, KeyError, TypeError) as exc:
            raise ProjectBundleError("Invalid project bundle metadata") from exc
        inventory = fs_ops.fingerprint_tree(stage)
        if f"{project}.db" not in inventory:
            raise ProjectBundleError("Missing project database")
        media_dependencies: set[tuple[str, str, str]] = set()
        with contextlib.closing(
            fs_ops.open_sqlite(stage / f"{project}.db", immutable=True)
        ) as conn:
            native_media = _native_media_files(conn, stage, project, media_dependencies)
        native_allowed = set(native_media)
        for file in native_media:
            native_allowed.update(
                parent.as_posix()
                for parent in Path(file).parents
                if parent.as_posix() != "."
            )
        for name, (kind, _, _, excluded) in inventory.items():
            if excluded or not (
                name
                in (
                    REPORT,
                    f"{project}.db",
                    "notes",
                    "media",
                    "logs",
                    "runs",
                    "artifacts",
                    ".visml-resources",
                )
                or (name == LEGACY_WORKSPACE and kind == "file")
                or name.startswith(".visml-resources/sha256/")
                or name == ".visml-resources/sha256"
                or name.startswith("notes/")
                or name in native_allowed
                or any(
                    name == f"{d}/{project}" or name.startswith(f"{d}/{project}/")
                    for d in ("media", "logs", "runs", "artifacts")
                )
            ):
                raise ProjectBundleError(f"Unexpected project bundle path: {name}")
        dependencies: set[tuple[str, str, str]] = set()
        owned = _notes(stage, project, dependencies)
        if {"notes/" + p for p in owned} != {
            n for n, e in inventory.items() if n.startswith("notes/") and e[0] == "file"
        }:
            raise ProjectBundleError("Bundle contains non-project notes")
        legacy_workspace_path = stage / LEGACY_WORKSPACE
        legacy_proposals = _check_legacy_workspace(stage, owned)
        if legacy_workspace_path.exists():
            legacy_workspace_path.unlink()
        with contextlib.closing(
            fs_ops.open_sqlite(stage / f"{project}.db", immutable=True)
        ) as conn:
            fs_ops.check_sqlite_integrity(conn)
            blobs = _artifact_files(conn, stage, project, dependencies)
            if blobs != {
                n
                for n, e in inventory.items()
                if n.startswith("artifacts/") and e[0] == "file"
            }:
                raise ProjectBundleError("Bundle contains unreferenced artifact files")
            resource_blobs = _resource_files(conn, stage, dependencies)
            if resource_blobs != {
                n
                for n, e in inventory.items()
                if n.startswith(".visml-resources/") and e[0] == "file"
            }:
                raise ProjectBundleError("Bundle contains unreferenced resource files")
        fs_ops.fsync_tree_directories(stage)
        fs_ops.publish_directory(stage, destination)
        fs_ops.fsync_directory(stage.parent)
        fs_ops.fsync_directory(destination.parent)
    warnings = list(WARNINGS)
    if legacy_proposals > 0 or LEGACY_WORKSPACE in inventory:
        warnings.append(
            f"Ignored deprecated legacy {LEGACY_WORKSPACE} ({legacy_proposals} historical note proposal row(s)); notes are now stored directly as Markdown + Git."
        )
    result = {**report, "warnings": warnings, "destination": str(destination)}
    if legacy_proposals > 0 or LEGACY_WORKSPACE in inventory:
        result["ignored_legacy_proposals"] = legacy_proposals
    return result
