"""Explicit local resource migration; no W&B API, downloads, or Registry migration.

CLI-only entry point: import_resources(project, run_id, manifest_path).
Read-only catalog: list_resources(project, run_id); read_resource reads managed bytes.

Manifest v1 (UTF-8 JSON, no duplicate keys or unknown fields)::

    {"format":"visml.resources.v1", "id":"assets-v1", "run_id":"original",
     "source":{"uri":"wandb://entity/project/run", "method":"manual-local"},
     "resources":[
       {"id":"stdout", "type":"console.stdout", "path":"stdout.txt",
        "sha256":"<64 lowercase hex>", "size":123, "step":null, "key":null},
       {"id":"prediction", "type":"media.image", "path":"images/pred.png",
        "sha256":"<64 lowercase hex>", "size":456, "step":10, "key":"pred",
        "binding":{"log_id":"wandb:<exact-log-id>"}},
       {"id":"weights", "type":"artifact", "step":null, "key":null,
        "source_uri":"wandb://entity/project/model:v3", "local_ref":"weights.pt",
        "aliases":["best"], "version":"v3", "relationship":"output"}]}

All entries require id/type/step/key. File entries require path/hash/size together;
paths are relative to the explicitly selected manifest's parent directory, never
sidecars. No symlink (including ancestor directories), traversal, duplicate ID,
path, or requested binding is accepted. Limits are bytes, not character counts.
Missing local references/unknown types are explicitly unsupported, not migrated.
Supported byte records: UTF-8 stdout/stderr and image/audio/video with recognized
signatures. They are resource records, NOT invented native descriptors or history
values. Signature recognition is not a full media codec/integrity validation.
Optional media binding uses exactly one log_id or integer record_id, same run and
step; absent/mismatched/scalar keys are reported unbound. History is never edited.
No step-only matching. Artifacts register opaque local_ref/source_uri, aliases,
version and input/output relationship ONLY: no checkpoint is opened or copied,
no upstream Registry completion is asserted. URI fields are never dereferenced.

Manifest IDs and resource IDs are immutable per run. Identical manifest retries
revalidate inputs and blobs; changed content or reuse by another manifest fails.
Metadata commits atomically. Content-addressed blobs under the CURRENT data root
(.visml-resources/sha256) are exclusive, verified and never overwritten. Failed
transactions may leave unreferenced blobs for GC. capture.log is never touched.
ensure_schema(conn) is the migration integration hook; delete run metadata from
vis_resource_imports (cascades vis_resources), or delete both tables' run rows.
The catalog is retained independently of caller-selected filesystem paths.
"""

from __future__ import annotations

import codecs
import hashlib
import json
import os
import re
import stat
import time
import uuid
from pathlib import Path

from visml.storage import data_root, db, dumps

FORMAT = "visml.resources.v1"
MAX_MANIFEST_BYTES = 1024 * 1024
MAX_RESOURCES = 1000
MAX_FILE_BYTES = 64 * 1024**2
MAX_TOTAL_BYTES = 256 * 1024**2
SUPPORTED = {
    "console.stdout",
    "console.stderr",
    "media.image",
    "media.audio",
    "media.video",
}


def ensure_schema(conn):
    """Idempotent transaction-safe schema hook; does not change migration checksums."""
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_resource_imports("
        "run_id TEXT NOT NULL,id TEXT NOT NULL,manifest_hash TEXT NOT NULL,"
        "source TEXT NOT NULL,report TEXT NOT NULL,created_at REAL NOT NULL,"
        "PRIMARY KEY(run_id,id))"
    )
    conn.execute(
        "CREATE TABLE IF NOT EXISTS vis_resources("
        "run_id TEXT NOT NULL,id TEXT NOT NULL,manifest_id TEXT NOT NULL,"
        "payload TEXT NOT NULL,bound_record_id INTEGER,metric_key TEXT,"
        "PRIMARY KEY(run_id,id),UNIQUE(run_id,bound_record_id,metric_key),"
        "FOREIGN KEY(run_id,manifest_id) REFERENCES vis_resource_imports(run_id,id) ON DELETE CASCADE)"
    )


def _unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate JSON key")
        result[key] = value
    return result


def _text(value, label):
    if not isinstance(value, str) or not value or len(value) > 4096 or "\x00" in value:
        raise ValueError(f"Invalid {label}")


def _relative(path):
    _text(path, "relative path")
    if "\\" in path or any(p in ("", ".", "..") for p in path.split("/")):
        raise ValueError("Unsafe relative path")
    return path.split("/")


def _directory(path, *, create=False):
    """Walk absolute components using dirfds; never follow even ancestor symlinks."""
    path = Path(os.path.abspath(path))
    fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in path.parts[1:]:
            if create:
                try:
                    os.mkdir(part, 0o700, dir_fd=fd)
                    os.fsync(fd)
                except FileExistsError:
                    pass
            child = os.open(
                part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd
            )
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def _open_at(directory, relative):
    parts = _relative(relative)
    fd = os.dup(directory)
    try:
        for part in parts[:-1]:
            child = os.open(
                part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd
            )
            os.close(fd)
            fd = child
        opened = os.open(
            parts[-1], os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=fd
        )
        try:
            if not stat.S_ISREG(os.fstat(opened).st_mode):
                raise ValueError("Resource input must be a regular file")
            return os.fdopen(opened, "rb")
        except BaseException:
            os.close(opened)
            raise
    finally:
        os.close(fd)


def _identity(handle):
    info = os.fstat(handle.fileno())
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def _scan(handle, limit, output=None, *, console=False):
    identity = _identity(handle)
    if identity[2] > limit:
        raise ValueError("Resource exceeds byte limit")
    handle.seek(0)
    fingerprint, size, prefix = hashlib.sha256(), 0, b""
    decoder = codecs.getincrementaldecoder("utf-8")() if console else None
    while chunk := handle.read(1024 * 1024):
        size += len(chunk)
        if size > limit:
            raise ValueError("Resource exceeds byte limit")
        fingerprint.update(chunk)
        if len(prefix) < 32:
            prefix = (prefix + chunk)[:32]
        if decoder:
            decoder.decode(chunk)
        if output:
            output.write(chunk)
    if decoder:
        decoder.decode(b"", final=True)
    if identity != _identity(handle):
        raise ValueError("Input changed while reading")
    return fingerprint.hexdigest(), size, prefix, identity


def _media_format(kind, prefix):
    if kind == "media.image":
        for signature, mime in [
            (b"\x89PNG\r\n\x1a\n", "image/png"),
            (b"\xff\xd8\xff", "image/jpeg"),
            (b"GIF87a", "image/gif"),
            (b"GIF89a", "image/gif"),
        ]:
            if prefix.startswith(signature):
                return mime
        if prefix.startswith(b"RIFF") and prefix[8:12] == b"WEBP":
            return "image/webp"
    if kind == "media.audio":
        if prefix.startswith(b"RIFF") and prefix[8:12] == b"WAVE":
            return "audio/wav"
        if prefix.startswith(b"OggS"):
            return "audio/ogg"
    if kind == "media.video" and prefix[4:8] == b"ftyp":
        return "video/mp4"
    return None


def _validate(value, run_id):
    if not isinstance(value, dict) or set(value) != {
        "format",
        "id",
        "run_id",
        "source",
        "resources",
    }:
        raise ValueError("Invalid manifest fields")
    if value["format"] != FORMAT or value["run_id"] != run_id:
        raise ValueError("Manifest format/run_id mismatch")
    _text(value["id"], "manifest ID")
    source = value["source"]
    if not isinstance(source, dict) or set(source) != {"uri", "method"}:
        raise ValueError("Source must have uri and method")
    for item in source.values():
        _text(item, "source")
    entries = value["resources"]
    if not isinstance(entries, list) or len(entries) > MAX_RESOURCES:
        raise ValueError("Invalid resource count")
    ids, paths, bindings, total = set(), set(), set(), 0
    for entry in entries:
        required = {"id", "type", "step", "key"}
        optional = {
            "path",
            "sha256",
            "size",
            "source_uri",
            "local_ref",
            "aliases",
            "version",
            "relationship",
            "binding",
        }
        if (
            not isinstance(entry, dict)
            or not required <= set(entry)
            or set(entry) - required - optional
        ):
            raise ValueError("Invalid resource fields")
        for key in ("id", "type"):
            _text(entry[key], key)
        if entry["id"] in ids:
            raise ValueError("Duplicate resource ID")
        ids.add(entry["id"])
        kind = entry["type"]
        if kind.startswith("media."):
            if type(entry["step"]) is not int or entry["step"] < 0:
                raise ValueError("Media requires explicit nonnegative step")
            _text(entry["key"], "media key")
        elif entry["step"] is not None or entry["key"] is not None:
            raise ValueError("Non-media step/key must be null")
        files = {"path", "sha256", "size"} & set(entry)
        if files:
            if files != {"path", "sha256", "size"} or kind == "artifact":
                raise ValueError(
                    "File requires path/hash/size; artifact files are not copied"
                )
            _relative(entry["path"])
            if entry["path"] in paths:
                raise ValueError("Duplicate resource path")
            paths.add(entry["path"])
            if not isinstance(entry["sha256"], str) or not re.fullmatch(
                "[0-9a-f]{64}", entry["sha256"]
            ):
                raise ValueError("Invalid sha256")
            if (
                type(entry["size"]) is not int
                or not 0 <= entry["size"] <= MAX_FILE_BYTES
            ):
                raise ValueError("Invalid file size/byte limit")
            total += entry["size"]
        for key in ("source_uri", "local_ref", "version"):
            if key in entry:
                _text(entry[key], key)
        if kind == "artifact":
            if not {"aliases", "version", "relationship"} <= set(entry) or not (
                {"source_uri", "local_ref"} & set(entry)
            ):
                raise ValueError(
                    "Artifact requires reference, aliases, version, relationship"
                )
            if entry["relationship"] not in ("input", "output"):
                raise ValueError("Artifact relationship must be input/output")
            aliases = entry["aliases"]
            if not isinstance(aliases, list):
                raise ValueError("Invalid aliases")
            for alias in aliases:
                _text(alias, "alias")
            if len(set(aliases)) != len(aliases):
                raise ValueError("Duplicate aliases")
        elif {"local_ref", "aliases", "version", "relationship"} & set(entry):
            raise ValueError("Artifact-only fields on non-artifact")
        if "binding" in entry:
            binding = entry["binding"]
            if (
                not kind.startswith("media.")
                or not isinstance(binding, dict)
                or set(binding) not in ({"log_id"}, {"record_id"})
            ):
                raise ValueError(
                    "Binding requires exactly log_id or record_id on media"
                )
            if "log_id" in binding:
                _text(binding["log_id"], "log_id")
            elif (
                type(binding["record_id"]) is not int
                or not 1 <= binding["record_id"] < 2**63
            ):
                raise ValueError("Invalid record_id")
            token = dumps([binding, entry["key"]])
            if token in bindings:
                raise ValueError("Duplicate binding")
            bindings.add(token)
    if total > MAX_TOTAL_BYTES:
        raise ValueError("Resources exceed total byte limit")


def _publish_blob(handle, entry):
    """Copy into a verified exclusive CAS file. Existing blobs are never replaced."""
    relative = f".visml-resources/sha256/{entry['sha256'][:2]}/{entry['sha256']}"
    parent = _directory(data_root() / Path(relative).parent, create=True)
    temporary = ".tmp-" + uuid.uuid4().hex
    name = entry["sha256"]
    try:
        fd = os.open(
            temporary,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
            0o600,
            dir_fd=parent,
        )
        with os.fdopen(fd, "wb") as output:
            result = _scan(
                handle,
                MAX_FILE_BYTES,
                output,
                console=entry["type"].startswith("console."),
            )
            if result[:2] != (entry["sha256"], entry["size"]):
                raise ValueError("Resource hash/size mismatch")
            output.flush()
            os.fsync(output.fileno())
        try:
            os.link(
                temporary,
                name,
                src_dir_fd=parent,
                dst_dir_fd=parent,
                follow_symlinks=False,
            )
        except FileExistsError:
            with _open_at(parent, name) as existing:
                if os.fstat(existing.fileno()).st_nlink != 1:
                    raise ValueError("Managed blob has external hardlinks")
                if _scan(existing, MAX_FILE_BYTES)[:2] != result[:2]:
                    raise ValueError("Managed blob hash/size conflict")
        os.fsync(parent)
        return relative, result
    finally:
        try:
            os.unlink(temporary, dir_fd=parent)
        except FileNotFoundError:
            pass
        os.close(parent)


def _binding(conn, run_id, entry):
    if "binding" not in entry:
        return {"status": "not_requested"}, None
    binding = entry["binding"]
    field = "log_id" if "log_id" in binding else "id"
    target = binding.get("log_id", binding.get("record_id"))
    rows = conn.execute(
        f"SELECT id,step,metrics FROM metrics WHERE run_id=? AND {field}=?",
        (run_id, target),
    ).fetchall()
    reason = "record_not_found"
    if len(rows) > 1:
        reason = "ambiguous_record"
    elif rows:
        row = rows[0]
        values = json.loads(row["metrics"])
        if row["step"] != entry["step"]:
            reason = "step_mismatch"
        elif entry["key"] in values:
            # Even structured values are not assumed to be a media descriptor.
            reason = "existing_history_value"
        else:
            return {
                "status": "bound",
                "record_id": row["id"],
                "key": entry["key"],
            }, row["id"]
    return {"status": "unbound", "reason": reason}, None


def _run_exists(conn, run_id):
    _text(run_id, "run_id")
    if not conn.execute("SELECT 1 FROM configs WHERE run_id=?", (run_id,)).fetchone():
        raise FileNotFoundError("Run not found")


def import_resources(project: str, run_id: str, manifest_path: str | Path) -> dict:
    """CLI-only explicit local import. Atomic catalog; raises on unsafe/conflicting input.

    Returns a durable migration report (including unsupported and unbound entries).
    Identical retries return skipped=True; unsupported never means media transferred.
    No network, artifact checkpoint copy, capture.log write, or scalar-history edit.
    """
    if ".." in Path(manifest_path).parts:
        raise ValueError("Manifest path must not contain traversal")
    path = Path(os.path.abspath(manifest_path))
    directory = _directory(path.parent)
    try:
        with _open_at(directory, path.name) as handle:
            identity = _identity(handle)
            raw = handle.read(MAX_MANIFEST_BYTES + 1)
            if len(raw) > MAX_MANIFEST_BYTES:
                raise ValueError("Manifest exceeds byte limit")
            if identity != _identity(handle):
                raise ValueError("Manifest input changed")
        value = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique)
        dumps(value)  # Reject NaN/Infinity, including nested values.
        _validate(value, run_id)
        fingerprint = hashlib.sha256(raw).hexdigest()
        with db(project) as conn:
            ensure_schema(conn)
            conn.execute("BEGIN IMMEDIATE")
            _run_exists(conn, run_id)
            previous = conn.execute(
                "SELECT * FROM vis_resource_imports WHERE run_id=? AND id=?",
                (run_id, value["id"]),
            ).fetchone()
            if previous and previous["manifest_hash"] != fingerprint:
                raise ValueError("Manifest ID conflict")
            if not previous:
                for entry in value["resources"]:
                    if conn.execute(
                        "SELECT 1 FROM vis_resources WHERE run_id=? AND id=?",
                        (run_id, entry["id"]),
                    ).fetchone():
                        raise ValueError("Resource ID conflict")
            records, snapshots = [], []
            input_inodes = set()
            for entry in value["resources"]:
                record = {
                    **entry,
                    "manifest_id": value["id"],
                    "manifest_hash": fingerprint,
                    "run_id": run_id,
                    "source": value["source"],
                    "status": "unsupported",
                    "reason": "unknown_type",
                }
                bound_id = None
                if "path" in entry:
                    with _open_at(directory, entry["path"]) as handle:
                        scanned = _scan(
                            handle,
                            MAX_FILE_BYTES,
                            console=entry["type"]
                            in ("console.stdout", "console.stderr"),
                        )
                        if scanned[:2] != (entry["sha256"], entry["size"]):
                            raise ValueError("Resource hash/size mismatch")
                        inode = scanned[3][:2]
                        if inode in input_inodes or inode == identity[:2]:
                            raise ValueError("Duplicate input file")
                        input_inodes.add(inode)
                        snapshots.append((entry["path"], scanned))
                        if entry["type"] in SUPPORTED:
                            mime = (
                                "text/plain; charset=utf-8"
                                if entry["type"].startswith("console.")
                                else _media_format(entry["type"], scanned[2])
                            )
                            if mime:
                                managed, copied = _publish_blob(handle, entry)
                                if copied != scanned:
                                    raise ValueError(
                                        "Resource input changed during copy"
                                    )
                                record.update(
                                    status="available",
                                    reason=None,
                                    managed_path=managed,
                                    mime_type=mime,
                                )
                            else:
                                record["reason"] = "unrecognized_media_signature"
                elif entry["type"] in SUPPORTED:
                    record["reason"] = "unverifiable_local_reference"
                if entry["type"] == "artifact":
                    record.update(
                        status="reference_only",
                        reason="artifact_bytes_and_upstream_registry_not_migrated",
                    )
                if "binding" in entry:
                    if record["status"] == "available":
                        binding, bound_id = _binding(conn, run_id, entry)
                    else:
                        binding = {
                            "status": "unbound",
                            "reason": "resource_unsupported",
                        }
                    record["binding_result"] = binding
                records.append((record, bound_id))
            # Reopen relative to the chosen directory, catching replacement as well
            # as in-place edits after the initial copy. Verify before any catalog write.
            for relative, scanned in snapshots:
                with _open_at(directory, relative) as handle:
                    if _scan(handle, MAX_FILE_BYTES) != scanned:
                        raise ValueError("Resource input changed before commit")
            with _open_at(directory, path.name) as handle:
                if (
                    handle.read(MAX_MANIFEST_BYTES + 1) != raw
                    or _identity(handle) != identity
                ):
                    raise ValueError("Manifest input changed before commit")
            selected = _directory(path.parent)
            try:
                current = os.fstat(selected)
                original = os.fstat(directory)
                if (current.st_dev, current.st_ino) != (
                    original.st_dev,
                    original.st_ino,
                ):
                    raise ValueError("Selected input directory changed")
            finally:
                os.close(selected)
            managed_root = _directory(data_root())
            try:
                for record, _ in records:
                    if record["status"] == "available":
                        with _open_at(managed_root, record["managed_path"]) as handle:
                            if os.fstat(handle.fileno()).st_nlink != 1:
                                raise ValueError("Managed blob has external hardlinks")
                            if _scan(handle, MAX_FILE_BYTES)[:2] != (
                                record["sha256"],
                                record["size"],
                            ):
                                raise ValueError(
                                    "Managed resource changed before commit"
                                )
            finally:
                os.close(managed_root)
            if previous:
                return {**json.loads(previous["report"]), "skipped": True}
            report = {
                "manifest_id": value["id"],
                "manifest_hash": fingerprint,
                "run_id": run_id,
                "source": value["source"],
                "skipped": False,
                "available": sum(r["status"] == "available" for r, _ in records),
                "reference_only": sum(
                    r["status"] == "reference_only" for r, _ in records
                ),
                "unsupported": [
                    {"id": r["id"], "reason": r["reason"]}
                    for r, _ in records
                    if r["status"] == "unsupported"
                ],
                "bindings": [
                    {"id": r["id"], **r["binding_result"]}
                    for r, _ in records
                    if "binding_result" in r
                ],
                "scope": "explicit local resources only; no W&B download, artifact bytes or upstream Registry migration",
            }
            conn.execute(
                "INSERT INTO vis_resource_imports VALUES(?,?,?,?,?,?)",
                (
                    run_id,
                    value["id"],
                    fingerprint,
                    dumps(value["source"]),
                    dumps(report),
                    time.time(),
                ),
            )
            for record, bound_id in records:
                if (
                    bound_id is not None
                    and conn.execute(
                        "SELECT 1 FROM vis_resources WHERE run_id=? AND bound_record_id=? AND metric_key=?",
                        (run_id, bound_id, record["key"]),
                    ).fetchone()
                ):
                    raise ValueError("Media binding conflict")
                conn.execute(
                    "INSERT INTO vis_resources VALUES(?,?,?,?,?,?)",
                    (
                        run_id,
                        record["id"],
                        value["id"],
                        dumps(record),
                        bound_id,
                        record["key"],
                    ),
                )
            return report
    finally:
        os.close(directory)


def list_resources(project: str, run_id: str) -> list[dict]:
    """List resource records with provenance/status, never caller absolute input paths.

    Read-only: does not create schema. Missing run/project raises FileNotFoundError.
    An existing run without the resource schema returns []. managed_path is relative
    to the current data root; use read_resource for verified, read-only byte access.
    """
    with db(project) as conn:
        _run_exists(conn, run_id)
        if not conn.execute(
            "SELECT 1 FROM sqlite_master WHERE name='vis_resources'"
        ).fetchone():
            return []
        return [
            json.loads(row[0])
            for row in conn.execute(
                "SELECT payload FROM vis_resources WHERE run_id=? ORDER BY manifest_id,id",
                (run_id,),
            )
        ]


def read_resource(project: str, run_id: str, resource_id: str) -> bytes:
    """Read verified local resource bytes (bounded by MAX_FILE_BYTES), never a URI.

    Console bytes remain separate from SDK console capture. Media is returned as
    a resource, not a scalar-to-media history conversion. Reference-only/unsupported
    records have no readable bytes and raise ValueError.
    """
    record = next(
        (r for r in list_resources(project, run_id) if r["id"] == resource_id), None
    )
    if record is None:
        raise FileNotFoundError("Resource not found")
    if record["status"] != "available":
        raise ValueError("Resource has no verified local bytes")
    expected = f".visml-resources/sha256/{record['sha256'][:2]}/{record['sha256']}"
    if record.get("managed_path") != expected:
        raise ValueError("Invalid managed resource path")
    directory = _directory(data_root())
    try:
        with _open_at(directory, expected) as handle:
            if os.fstat(handle.fileno()).st_nlink != 1:
                raise ValueError("Managed blob has external hardlinks")
            identity = _identity(handle)
            raw = handle.read(MAX_FILE_BYTES + 1)
            if (
                identity != _identity(handle)
                or len(raw) > MAX_FILE_BYTES
                or len(raw) != record["size"]
                or hashlib.sha256(raw).hexdigest() != record["sha256"]
            ):
                raise ValueError("Managed resource hash/size conflict")
            return raw
    finally:
        os.close(directory)
