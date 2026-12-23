"""vis: agent-friendly CLI for local-first ML experiment tracking and open Markdown knowledge."""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
import zlib
from pathlib import Path
from typing import Any
from urllib.error import HTTPError
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen


def _seg(value: str) -> str:
    return quote(value, safe="")


class CliHttpError(Exception):
    """Structured HTTP API error preserving the server's machine-readable envelope."""

    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        *,
        details: Any = None,
        request_id: str | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.details = details
        self.request_id = request_id


def _raise_http_error(exc: HTTPError) -> None:
    raw = exc.read().decode("utf-8", errors="replace")
    try:
        parsed = json.loads(raw)
    except ValueError:
        parsed = None
    if isinstance(parsed, dict) and isinstance(parsed.get("error"), dict):
        err = parsed["error"]
        raise CliHttpError(
            status=int(exc.code),
            code=str(err.get("code") or "http_error"),
            message=str(err.get("message") or raw or exc.reason),
            details=err.get("details"),
            request_id=(
                str(err["request_id"]) if err.get("request_id") is not None else None
            ),
        ) from None
    raise CliHttpError(
        status=int(exc.code),
        code="http_error",
        message=raw.strip() or str(exc.reason),
    ) from None


def request(method, path, payload=None):
    base = os.environ.get("VISML_URL", "http://127.0.0.1:7861").rstrip("/")
    headers = {"Content-Type": "application/json"}
    data = json.dumps(payload).encode() if payload is not None else None
    req = Request(
        base + "/api/vis/v1" + path, data=data, headers=headers, method=method
    )
    try:
        with urlopen(req, timeout=60) as response:
            return json.load(response)
    except HTTPError as exc:
        _raise_http_error(exc)


def request_bytes(method, path, data: bytes, content_type="application/octet-stream"):
    base = os.environ.get("VISML_URL", "http://127.0.0.1:7861").rstrip("/")
    req = Request(
        base + "/api/vis/v1" + path,
        data=data,
        headers={"Content-Type": content_type},
        method=method,
    )
    try:
        with urlopen(req, timeout=60) as response:
            return json.load(response)
    except HTTPError as exc:
        _raise_http_error(exc)


def _read_text_input(file_path: Path | None, text: str | None) -> str:
    if text is not None:
        return text
    if file_path is None:
        raise ValueError("--file or --text is required")
    if str(file_path) == "-":
        return sys.stdin.read()
    return file_path.read_text()


def _read_json_input(file_path: Path) -> dict:
    raw = sys.stdin.read() if str(file_path) == "-" else file_path.read_text()
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError("JSON payload must be an object")
    return data


def parser():
    p = argparse.ArgumentParser(
        prog="vis",
        description="Local-first ML experiment tracking and open Markdown knowledge CLI",
    )
    p.add_argument("--data-dir", help="Override TRACKIO_DIR storage root")
    sub = p.add_subparsers(dest="command", required=True)

    s = sub.add_parser("serve", help="Start the local Vis-ML HTTP/WebSocket server")
    s.add_argument("--host", default="127.0.0.1")
    s.add_argument("--port", type=int, default=7861)

    s = sub.add_parser("doctor", help="Inspect Python/SQLite/storage health")
    s.add_argument("--check-storage", action="store_true")

    s = sub.add_parser("projects", help="List all local projects")
    s.add_argument("--offline", action="store_true")

    s = sub.add_parser("project", help="Inspect, create, or update project metadata")
    s.add_argument("action", choices=["info", "create", "update"])
    s.add_argument("project")
    s.add_argument("--name")
    s.add_argument("--brief")
    s.add_argument("--repo")
    s.add_argument("--primary-metric")
    s.add_argument("--target", type=float)
    s.add_argument("--baseline-run")
    s.add_argument("--offline", action="store_true")

    s = sub.add_parser(
        "overview",
        help="One-command project summary (runs, metrics, tables, episodes, ideas, notes)",
    )
    s.add_argument("project")
    s.add_argument("--offline", action="store_true")

    s = sub.add_parser(
        "search",
        help="Search runs, groups, metrics, tables, episodes, notes, ideas, and code",
    )
    s.add_argument("project")
    s.add_argument("query", nargs="?", default="")
    s.add_argument("--kind", action="append")
    s.add_argument("--limit", type=int, default=50)
    s.add_argument("--offline", action="store_true")

    s = sub.add_parser("show", help="Resolve any vis:// address")
    s.add_argument("address")
    s.add_argument("--runs")
    s.add_argument("--offline", action="store_true")
    s.add_argument("--json", action="store_true")

    s = sub.add_parser("runs", help="List, filter, and sort runs in a project")
    s.add_argument("project")
    s.add_argument("--sort-by", default="name")
    s.add_argument("--descending", action="store_true")
    s.add_argument("--limit", type=int, default=50)
    s.add_argument("--filter", type=json.loads, default=[])
    s.add_argument("--offline", action="store_true")

    s = sub.add_parser(
        "run-info",
        help="Inspect full detail for one run (config, summary, provenance, origins)",
    )
    s.add_argument("project")
    s.add_argument("run")
    s.add_argument("--offline", action="store_true")

    s = sub.add_parser("catalog", help="List all logged metric keys in a project")
    s.add_argument("project")
    s.add_argument("--offline", action="store_true")

    s = sub.add_parser("metrics", help="Query metric series and exact raw statistics")
    s.add_argument("project")
    s.add_argument("--runs", required=True, help="Comma-separated run IDs")
    s.add_argument("--keys", required=True, help="Comma-separated metric keys")
    s.add_argument("--producers", help="Comma-separated shared producer IDs")
    s.add_argument("--range", type=float, nargs=2, metavar=("START", "END"))
    s.add_argument(
        "--axis", default="step", choices=["step", "timestamp", "record", "defined"]
    )
    s.add_argument("--max-points", type=int, default=1000)
    s.add_argument("--raw", action="store_true")
    s.add_argument("--after", type=int, default=0)
    s.add_argument("--offline", action="store_true")

    s = sub.add_parser(
        "compare", help="Compare two runs (config diff, metric deltas, optional code)"
    )
    s.add_argument("project")
    s.add_argument("left")
    s.add_argument("right")
    s.add_argument("--keys", required=True)
    s.add_argument("--axis", default="step", choices=["step", "timestamp", "defined"])
    s.add_argument("--max-points", type=int, default=1000)
    s.add_argument("--range", type=float, nargs=2, metavar=("START", "END"))
    s.add_argument("--include-code", action="store_true")
    s.add_argument("--offline", action="store_true")

    s = sub.add_parser("aggregate", help="Aggregate replicate runs inside a group")
    s.add_argument("project")
    s.add_argument("group")
    s.add_argument("--keys", required=True)
    s.add_argument("--axis", default="step", choices=["step", "timestamp", "defined"])
    s.add_argument("--max-points", type=int, default=1000)
    s.add_argument("--range", type=float, nargs=2, metavar=("START", "END"))
    s.add_argument(
        "--replicate-key",
        help="Override the group's replicate_key for this aggregation",
    )
    s.add_argument(
        "--partial-metrics",
        action="store_true",
        help="Skip ineligible metrics instead of failing the whole aggregation",
    )
    s.add_argument("--offline", action="store_true")

    s = sub.add_parser("group", help="List or manage run groups")
    s.add_argument(
        "action", choices=["list", "create", "update", "delete", "add", "remove"]
    )
    s.add_argument("project")
    s.add_argument("--name")
    s.add_argument("--id")
    s.add_argument("--run")
    s.add_argument("--objective")
    s.add_argument("--goal", choices=["min", "max"])
    s.add_argument("--replicate-key")
    s.add_argument("--offline", action="store_true")

    s = sub.add_parser("table", help="Inspect table catalog or query filtered rows")
    s.add_argument("action", choices=["catalog", "query"])
    s.add_argument("project")
    s.add_argument("--key")
    s.add_argument("--runs")
    s.add_argument("--search")
    s.add_argument("--filters", type=json.loads)
    s.add_argument("--sort-by", default="step")
    s.add_argument("--descending", action="store_true")
    s.add_argument("--limit", type=int, default=50)
    s.add_argument("--offset", type=int, default=0)
    s.add_argument(
        "--live",
        action="store_true",
        help="Return an append-stable pagination snapshot",
    )
    s.add_argument("--snapshot", help="Reuse the first page snapshot with --offset")
    s.add_argument("--offline", action="store_true")

    s = sub.add_parser("episode", help="List, show, compare, or record rollout traces")
    s.add_argument("action", choices=["list", "put", "import", "show", "compare"])
    s.add_argument("project")
    s.add_argument("--run")
    s.add_argument("--id")
    s.add_argument("--sample")
    s.add_argument("--batch-size", type=int, default=256)
    s.add_argument(
        "--include-native", action="store_true", help="Include Trackio Trace records"
    )
    s.add_argument(
        "--search-content", action="store_true", help="Search conversation content"
    )
    s.add_argument("--runs")
    s.add_argument("--search")
    s.add_argument("--filters", type=json.loads)
    s.add_argument("--sort-by", default="step")
    s.add_argument("--descending", action="store_true")
    s.add_argument("--file", type=Path)
    s.add_argument("--limit", type=int, default=100)
    s.add_argument("--offset", type=int, default=0)
    s.add_argument(
        "--live",
        action="store_true",
        help="Return an append-stable pagination snapshot",
    )
    s.add_argument("--snapshot", help="Reuse the first page snapshot with --offset")
    s.add_argument("--offline", action="store_true")

    s = sub.add_parser("console", help="Read captured stderr/stdout logs for a run")
    s.add_argument("project")
    s.add_argument("run")
    s.add_argument("--stream", default="stderr", choices=["stderr", "stdout"])
    s.add_argument("--offset", type=int, default=0)
    s.add_argument("--limit", type=int, default=65536)
    s.add_argument("--offline", action="store_true")

    s = sub.add_parser("artifact", help="List project or run artifacts")
    s.add_argument("action", choices=["list", "run"])
    s.add_argument("project")
    s.add_argument("--run")
    s.add_argument("--offline", action="store_true")

    s = sub.add_parser(
        "note",
        help="List, read, write, rename, delete, search notes, or manage image assets",
    )
    s.add_argument(
        "action",
        choices=[
            "list",
            "show",
            "write",
            "rename",
            "delete",
            "search",
            "asset",
            "assets",
            "asset-rename",
            "asset-delete",
        ],
    )
    s.add_argument("--path")
    s.add_argument("--old", help="Source note path for rename (defaults to --path)")
    s.add_argument("--new", help="Destination note path for rename")
    s.add_argument("--project")
    s.add_argument("--query", default="", help="Search query for note search")
    s.add_argument("--limit", type=int, default=100)
    s.add_argument("--file", type=Path, help="Read Markdown from file (or - for stdin)")
    s.add_argument("--text", help="Inline Markdown content for write")
    s.add_argument("--expected-hash", help="Optional CAS hash check")
    s.add_argument("--offline", action="store_true")

    s = sub.add_parser(
        "idea", help="List, create, update, search, or inspect Idea lineage"
    )
    s.add_argument(
        "action",
        choices=["list", "create", "update", "lineage", "tree", "search"],
    )
    s.add_argument("project")
    s.add_argument("--file", type=Path)
    s.add_argument("--query", default="")
    s.add_argument("--offline", action="store_true")

    s = sub.add_parser("layout", help="Show or save workspace layout (runs / explorer)")
    s.add_argument("action", choices=["show", "save"])
    s.add_argument("project")
    s.add_argument("--name", default="runs")
    s.add_argument("--file", type=Path)
    s.add_argument("--expected-revision", type=int)
    s.add_argument(
        "--no-catalog",
        action="store_true",
        help="Skip metric catalog resolution (saved layout / pure CAS commit)",
    )
    s.add_argument("--offline", action="store_true")

    s = sub.add_parser("state", help="Get project invalidation state digest")
    s.add_argument("project")
    s.add_argument("--offline", action="store_true")

    s = sub.add_parser("resources", help="List imported resources for a run")
    s.add_argument("project")
    s.add_argument("run")
    s.add_argument("--offline", action="store_true")

    s = sub.add_parser("import-resources", help="Import resource manifest for a run")
    s.add_argument("project")
    s.add_argument("run")
    s.add_argument("--file", type=Path, required=True)

    s = sub.add_parser("import-job", help="Manage resumable import jobs")
    s.add_argument("action", choices=["create", "run", "show", "list", "cancel"])
    s.add_argument("project")
    s.add_argument("--file", type=Path)
    s.add_argument("--id")
    s.add_argument("--batch-size", type=int, default=1000)
    s.add_argument("--max-batches", type=int)
    s.add_argument("--max-rows", type=int)

    s = sub.add_parser("backup", help="Create a verified local backup archive")
    s.add_argument("--output", type=Path, required=True)
    s = sub.add_parser("restore", help="Restore a local backup archive")
    s.add_argument("--file", type=Path, required=True)
    s.add_argument("--destination", type=Path, required=True)

    s = sub.add_parser(
        "gc",
        help="Offline sweep of orphan media/blobs/sidecars and SQLite freelist reclamation",
    )
    s.add_argument("project", nargs="?", default=None)
    s.add_argument(
        "--dry-run",
        action="store_true",
        help="Report reclaimable files and pages without modifying disk",
    )
    s.add_argument(
        "--full-vacuum",
        action="store_true",
        help="Run full SQLite VACUUM (enables INCREMENTAL auto_vacuum on older DBs)",
    )

    s = sub.add_parser("move-run", help="Move a run cleanly to another project")
    s.add_argument("source_project")
    s.add_argument("run_id")
    s.add_argument("target_project")
    s.add_argument(
        "--offline",
        action="store_true",
        help="Confirm service and all writers are stopped",
    )
    sub.add_parser("recover-moves", help="Recover any interrupted run moves")

    s = sub.add_parser("export-project", help="Export a self-contained project bundle")
    s.add_argument("project")
    s.add_argument("--output", type=Path, required=True)
    s = sub.add_parser("import-project", help="Import a project bundle")
    s.add_argument("--file", type=Path, required=True)
    s.add_argument("--destination", type=Path, required=True)

    s = sub.add_parser("convert-export", help="Convert legacy W&B export format")
    s.add_argument("--file", type=Path, required=True)
    s.add_argument("--output", type=Path, required=True)

    s = sub.add_parser("export-wandb", help="Export a run from a W&B server")
    s.add_argument("run_path")
    s.add_argument(
        "--base-url",
        default=os.environ.get("WANDB_BASE_URL") or "https://api.wandb.ai",
    )
    s.add_argument("--output", type=Path, required=True)
    s.add_argument(
        "--jsonl", action="store_true", help="Stream a resumable JSONL export"
    )

    s = sub.add_parser("import", help="Import an exported run JSON/JSONL file")
    s.add_argument("project")
    s.add_argument("--file", type=Path, required=True)
    s.add_argument("--dry-run", action="store_true")
    s.add_argument("--verify", action="store_true")

    s = sub.add_parser("run", help="Run a command with captured stdout/stderr")
    s.add_argument("--project", required=True)
    s.add_argument("--id")
    s.add_argument("--name")
    s.add_argument("argv", nargs=argparse.REMAINDER)
    return p


def main(argv=None):
    args = parser().parse_args(argv)
    if args.data_dir:
        os.environ["TRACKIO_DIR"] = str(Path(args.data_dir).expanduser().resolve())
    try:
        result = execute(args)
        if result is not None:
            print(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False))
        if (
            args.command == "import-job"
            and args.action == "run"
            and result.get("status") == "failed"
        ):
            return 1
        return 0
    except CliHttpError as exc:
        err_body: dict[str, object] = {
            "code": exc.code,
            "type": "HTTPError",
            "status": exc.status,
            "message": exc.message,
        }
        if exc.details is not None:
            err_body["details"] = exc.details
        if exc.request_id is not None:
            err_body["request_id"] = exc.request_id
        print(json.dumps({"error": err_body}, ensure_ascii=False), file=sys.stderr)
        return 1
    except (
        ValueError,
        FileNotFoundError,
        PermissionError,
        ConnectionError,
        OSError,
        NotImplementedError,
        sqlite3.Error,
        zlib.error,
    ) as exc:
        from visml.admission import Conflict, PendingRunMove

        if isinstance(exc, Conflict) or isinstance(exc, sqlite3.IntegrityError):
            code = "conflict"
        elif isinstance(exc, FileNotFoundError):
            code = "not_found"
        elif isinstance(exc, NotImplementedError):
            code = "not_implemented"
        elif isinstance(exc, PendingRunMove):
            code = "run_move_pending"
        elif isinstance(exc, sqlite3.OperationalError):
            code = "storage_busy"
        elif isinstance(exc, (ConnectionError, OSError)):
            code = "connection_error"
        else:
            code = "invalid_request"
        err_body = {
            "code": code,
            "type": type(exc).__name__,
            "message": str(exc),
        }
        gc_progress = getattr(exc, "gc_progress", None)
        if gc_progress is not None:
            err_body["gc_progress"] = gc_progress
        print(
            json.dumps(
                {"error": err_body},
                ensure_ascii=False,
            ),
            file=sys.stderr,
        )
        return 1


def _cmd_serve(a):
    if a.host not in ("127.0.0.1", "localhost"):
        raise ValueError(
            "This release serves loopback only; use an SSH tunnel instead of binding publicly"
        )
    import uvicorn

    from visml.app import create_app

    os.environ["VISML_URL"] = f"http://{a.host}:{a.port}"
    uvicorn.run(create_app(), host=a.host, port=a.port, workers=1)
    return None


def _cmd_doctor(a):
    import trackio
    from visml.diagnostics import report
    from visml.storage import data_root

    return {
        "sdk_version": trackio.__version__,
        "python": sys.version.split()[0],
        "sqlite": sqlite3.sqlite_version,
        "data_dir": str(data_root()),
        "writable": os.access(data_root(), os.W_OK),
        "trackio_baseline": trackio.__version__.split("+", 1)[0],
        "storage": report(check_storage=a.check_storage),
    }


def _cmd_project(a):
    from visml import tracking

    if a.action == "info":
        return (
            tracking.project_info(a.project)
            if a.offline
            else request("GET", f"/projects/{_seg(a.project)}")
        )
    patch = {
        key: value
        for key, value in (
            ("name", a.name),
            ("brief", a.brief),
            ("repo", a.repo),
            ("primary_metric", a.primary_metric),
            ("target", a.target),
            ("baseline_run", a.baseline_run),
        )
        if value is not None
    }
    if a.action == "create":
        return (
            tracking.create_project(a.project, **patch)
            if a.offline
            else request("POST", "/projects", {"id": a.project, **patch})
        )
    return (
        tracking.update_project(a.project, patch)
        if a.offline
        else request("PATCH", f"/projects/{_seg(a.project)}", patch)
    )


def _cmd_group(a):
    from visml import tracking

    prefix = f"/projects/{_seg(a.project)}/groups"
    if a.action == "list":
        return tracking.groups(a.project) if a.offline else request("GET", prefix)
    if a.action == "create":
        if not a.name:
            raise ValueError("--name is required")
        payload = {
            "name": a.name,
            "id": a.id,
            "objective_metric": a.objective,
            "goal": a.goal,
            "replicate_key": a.replicate_key,
        }
        return (
            tracking.save_group(a.project, **payload)
            if a.offline
            else request("POST", prefix, payload)
        )
    if not a.id:
        raise ValueError("--id is required")
    if a.action == "update":
        patch: dict[str, object] = {}
        if a.name is not None:
            patch["name"] = a.name
        if a.objective is not None:
            patch["objective_metric"] = a.objective
        if a.goal is not None:
            patch["goal"] = a.goal
        if a.replicate_key is not None:
            patch["replicate_key"] = a.replicate_key
        if not patch:
            raise ValueError(
                "Specify at least one field to update (--name, --objective, --goal, --replicate-key)"
            )
        return (
            tracking.update_group(a.project, a.id, **patch)
            if a.offline
            else request("PATCH", f"{prefix}/{_seg(a.id)}", patch)
        )
    if a.action == "delete":
        return (
            tracking.delete_group(a.project, a.id)
            if a.offline
            else request("DELETE", f"{prefix}/{_seg(a.id)}")
        )
    if not a.run:
        raise ValueError("--run is required")
    if a.offline:
        return tracking.group_member(a.project, a.id, a.run, add=a.action == "add")
    return request(
        "PUT" if a.action == "add" else "DELETE",
        f"{prefix}/{_seg(a.id)}/runs/{_seg(a.run)}",
    )


def _cmd_note(a):
    from visml import notes

    if a.action == "list":
        if a.offline:
            return notes.list_notes(a.project)
        qs = "?" + urlencode({"project": a.project}) if a.project else ""
        return request("GET", "/notes" + qs)
    if a.action == "search":
        if a.offline:
            return notes.search_notes(a.query, project=a.project, limit=a.limit)
        params: dict[str, object] = {"q": a.query, "limit": a.limit}
        if a.project:
            params["project"] = a.project
        return request("GET", "/notes/search?" + urlencode(params))
    if a.action == "rename":
        old_path = a.old or a.path
        if not old_path or not a.new:
            raise ValueError("--old (or --path) and --new are required")
        return (
            notes.rename_note(old_path, a.new)
            if a.offline
            else request(
                "POST",
                "/notes/rename",
                {"old_path": old_path, "new_path": a.new},
            )
        )
    if a.action == "assets":
        if a.offline:
            return notes.list_note_assets(a.project)
        qs = "?" + urlencode({"project": a.project}) if a.project else ""
        return request("GET", "/notes-assets" + qs)
    if a.action == "asset-rename":
        old_path = a.old or a.path
        if not old_path or not a.new:
            raise ValueError("--old (or --path) and --new are required")
        return (
            notes.rename_note_asset(old_path, a.new)
            if a.offline
            else request(
                "POST",
                "/notes-assets/rename",
                {"old_path": old_path, "new_path": a.new},
            )
        )
    if a.action == "asset-delete":
        if not a.path:
            raise ValueError("--path is required")
        return (
            notes.delete_note_asset(a.path)
            if a.offline
            else request("DELETE", "/notes-assets/" + quote(a.path, safe="/"))
        )
    if a.action == "asset":
        if a.file is None:
            raise ValueError("--file is required for note asset")
        raw_bytes = (
            sys.stdin.buffer.read() if str(a.file) == "-" else a.file.read_bytes()
        )
        filename = None if str(a.file) == "-" else a.file.name
        if a.offline:
            return notes.save_note_asset(raw_bytes, note_path=a.path, filename=filename)
        asset_params: dict[str, str] = {}
        if a.path:
            asset_params["note_path"] = a.path
        if filename:
            asset_params["filename"] = filename
        qs = ("?" + urlencode(asset_params)) if asset_params else ""
        return request_bytes("POST", "/notes-assets" + qs, raw_bytes)
    if not a.path:
        raise ValueError("--path is required")
    if a.action == "show":
        return (
            notes.read_note(a.path)
            if a.offline
            else request("GET", "/notes/" + quote(a.path, safe="/"))
        )
    if a.action == "delete":
        return (
            notes.delete_note(a.path)
            if a.offline
            else request("DELETE", "/notes/" + quote(a.path, safe="/"))
        )
    text = _read_text_input(a.file, a.text)
    if a.offline:
        if a.expected_hash is not None:
            return notes.write_note(a.path, text, a.expected_hash)
        return notes.write_note(a.path, text, force=True)
    body: dict = {"text": text}
    if a.expected_hash is not None:
        body["expected_hash"] = a.expected_hash
    else:
        body["force"] = True
    return request("PUT", "/notes/" + quote(a.path, safe="/"), body)


def _cmd_compare_or_aggregate(a):
    cmp_payload: dict[str, object] = {
        "metric_keys": a.keys.split(","),
        "x_axis": a.axis,
        "max_points": a.max_points,
    }
    if a.range is not None:
        cmp_payload["x_range"] = list(a.range)
    if a.command == "compare":
        if a.offline:
            from visml import comparison

            return comparison.compare_runs(
                a.project,
                left_run_id=a.left,
                right_run_id=a.right,
                metric_keys=a.keys.split(","),
                x_axis=a.axis,
                max_points=a.max_points,
                x_range=a.range,
                include_code=a.include_code,
            )
        cmp_payload.update(
            left_run_id=a.left, right_run_id=a.right, include_code=a.include_code
        )
        return request("POST", f"/projects/{_seg(a.project)}/runs/compare", cmp_payload)
    if a.offline:
        from visml import comparison

        return comparison.aggregate_group(
            a.project,
            a.group,
            metric_keys=a.keys.split(","),
            x_axis=a.axis,
            max_points=a.max_points,
            x_range=a.range,
            partial_metrics=a.partial_metrics,
            replicate_key=a.replicate_key,
        )
    if a.partial_metrics:
        cmp_payload["partial_metrics"] = True
    if a.replicate_key is not None:
        cmp_payload["replicate_key"] = a.replicate_key
    return request(
        "POST",
        f"/projects/{_seg(a.project)}/groups/{_seg(a.group)}/aggregate",
        cmp_payload,
    )


def _cmd_layout(a):
    prefix = f"/projects/{_seg(a.project)}/layouts/{_seg(a.name)}"
    qs = "?include_catalog=0" if a.no_catalog else ""
    if a.action == "show":
        if a.offline:
            from visml import layouts

            return (
                layouts.get_saved_layout(a.project, a.name)
                if a.no_catalog
                else layouts.get_layout(a.project, a.name)
            )
        return request("GET", prefix + qs)
    if a.file is None or a.expected_revision is None:
        raise ValueError("--file and --expected-revision are required")
    layout_payload = _read_json_input(a.file)
    if a.offline:
        from visml import layouts

        return (
            layouts.commit_layout(
                a.project, layout_payload, a.expected_revision, name=a.name
            )
            if a.no_catalog
            else layouts.save_layout(
                a.project, layout_payload, a.expected_revision, name=a.name
            )
        )
    return request(
        "PUT",
        prefix + qs,
        {
            "payload": layout_payload,
            "expected_revision": a.expected_revision,
        },
    )


def _cmd_import_job(a):
    from visml import import_jobs

    if a.action == "list":
        return import_jobs.list_import_jobs(a.project)
    if a.action == "create":
        if not a.file:
            raise ValueError("--file is required")
        kwargs = {}
        if a.max_rows is not None:
            kwargs["max_rows"] = a.max_rows
        return import_jobs.create_import_job(a.project, a.file, **kwargs)
    if not a.id:
        raise ValueError("--id is required")
    if a.action == "show":
        return import_jobs.get_import_job(a.project, a.id)
    if a.action == "cancel":
        return import_jobs.cancel_import_job(a.project, a.id)
    return import_jobs.run_import_job(
        a.project, a.id, batch_size=a.batch_size, max_batches=a.max_batches
    )


def _cmd_idea(a):
    from visml import ideas

    prefix = f"/projects/{_seg(a.project)}"
    if a.action == "list":
        return (
            ideas.snapshot(a.project)
            if a.offline
            else request("GET", prefix + "/ideas")
        )
    if a.action == "lineage":
        return (
            ideas.lineage(a.project)
            if a.offline
            else request("GET", prefix + "/ideas/lineage")
        )
    if a.action == "tree":
        return (
            ideas.file_tree(a.project)
            if a.offline
            else request("GET", prefix + "/notes/tree")
        )
    if a.action == "search":
        return (
            ideas.search(a.project, a.query)
            if a.offline
            else request("GET", prefix + "/notes/search?" + urlencode({"q": a.query}))
        )
    if not a.file:
        raise ValueError("--file is required")
    payload = _read_json_input(a.file)
    if a.action == "create":
        return (
            ideas.create_card(a.project, **payload)
            if a.offline
            else request("POST", prefix + "/ideas", payload)
        )
    if a.offline:
        expected_hash = payload.get("expected_hash")
        force = payload.get("force", expected_hash is None)
        return ideas.update_card(
            payload["path"],
            payload["patch"],
            expected_hash,
            force=force,
            body=payload.get("body"),
        )
    return request("PATCH", "/ideas/properties", payload)


def _cmd_episode(a):
    from visml import episodes

    prefix = f"/projects/{_seg(a.project)}"
    if a.action == "show":
        if not a.id:
            raise ValueError("--id is required")
        return (
            episodes.get_episode(a.project, a.id)
            if a.offline
            else request("GET", prefix + "/episodes/" + quote(a.id, safe=""))
        )
    if a.action == "put":
        if not a.run or not a.file:
            raise ValueError("--run and --file are required")
        payload = _read_json_input(a.file)
        return (
            episodes.record_episode(a.project, a.run, **payload)
            if a.offline
            else request(
                "POST",
                prefix + "/runs/" + quote(a.run, safe="") + "/episodes",
                payload,
            )
        )
    if a.action == "import":
        if not a.file or str(a.file) == "-":
            raise ValueError("--file must point to a local JSONL file")
        return episodes.import_episodes_jsonl(
            a.project, a.file, run_id=a.run, batch_size=a.batch_size
        )
    if a.action == "compare" and not a.sample:
        raise ValueError("--sample is required")
    query = _read_json_input(a.file) if a.file else {}
    query.update(
        {
            "limit": a.limit,
            "offset": a.offset,
            "sort_by": a.sort_by,
            "descending": a.descending,
        }
    )
    if a.run:
        query["run_id"] = a.run
    if a.include_native:
        query["include_native"] = True
    if a.search_content:
        query["search_content"] = True
    if a.sample:
        query["sample_id"] = a.sample
    if a.live:
        query["live"] = True
    if a.snapshot:
        query["snapshot"] = a.snapshot
    if a.runs:
        query["run_ids"] = a.runs.split(",")
    if a.search:
        query["search"] = a.search
    if a.filters is not None:
        query["filters"] = a.filters
    return (
        episodes.list_episodes(a.project, **query)
        if a.offline
        else request("POST", prefix + "/episodes/query", query)
    )


def _cmd_table(a):
    from visml import tables

    prefix = f"/projects/{_seg(a.project)}"
    if a.action == "catalog":
        return (
            tables.table_catalog(a.project)
            if a.offline
            else request("GET", prefix + "/tables/catalog")
        )
    query: dict[str, Any] = {
        "limit": a.limit,
        "offset": a.offset,
        "sort_by": a.sort_by,
        "descending": a.descending,
    }
    if a.key:
        query["keys"] = [k for k in a.key.split(",") if k]
    if a.live:
        query["live"] = True
    if a.snapshot:
        query["snapshot"] = a.snapshot
    if a.runs:
        query["run_ids"] = [r for r in a.runs.split(",") if r]
    if a.search:
        query["search"] = a.search
    if a.filters is not None:
        query["filters"] = a.filters
    return (
        tables.query_tables(a.project, **query)
        if a.offline
        else request("POST", prefix + "/tables/query", query)
    )


def _cmd_artifact(a):
    if a.action == "list":
        if a.offline:
            from visml import lifecycle

            return lifecycle.artifact_catalog(a.project)
        return request("GET", f"/projects/{_seg(a.project)}/artifacts")
    if not a.run:
        raise ValueError("--run is required")
    if a.offline:
        from trackio.sqlite_storage import SQLiteStorage

        return SQLiteStorage.get_run_artifacts(a.project, run_name=None, run_id=a.run)
    return request("GET", f"/projects/{_seg(a.project)}/runs/{_seg(a.run)}/artifacts")


def _cmd_tracking_query(a):
    from visml import tracking

    cmd = a.command
    if cmd == "overview":
        if a.offline:
            from visml import overview

            return overview.project_overview(a.project)
        return request("GET", f"/projects/{_seg(a.project)}/overview")
    if cmd == "show":
        kw = {"address": a.address, "run_ids": a.runs.split(",") if a.runs else None}
        if a.offline:
            from visml.address import resolve

            return resolve(**kw)
        return request("POST", "/resolve", kw)
    if cmd == "projects":
        return tracking.projects() if a.offline else request("GET", "/projects")
    if cmd == "runs":
        kw = {
            "sort_by": a.sort_by,
            "descending": a.descending,
            "limit": a.limit,
            "filters": a.filter,
        }
        return (
            tracking.query_runs(a.project, **kw)
            if a.offline
            else request("POST", f"/projects/{_seg(a.project)}/runs/query", kw)
        )
    if cmd == "run-info":
        return (
            tracking.run_detail(a.project, a.run)
            if a.offline
            else request("GET", f"/projects/{_seg(a.project)}/runs/{_seg(a.run)}")
        )
    if cmd == "catalog":
        return (
            tracking.catalog(a.project)
            if a.offline
            else request("GET", f"/projects/{_seg(a.project)}/metrics/catalog")
        )
    if cmd == "metrics":
        kw = {
            "run_ids": a.runs.split(","),
            "metric_keys": a.keys.split(","),
            "producer_ids": a.producers.split(",") if a.producers else None,
            "range": a.range,
            "x_axis": a.axis,
            "max_points": a.max_points,
            "raw": a.raw,
            "after": a.after,
        }
        return (
            tracking.metric_query(a.project, **kw)
            if a.offline
            else request("POST", f"/projects/{_seg(a.project)}/metrics/query", kw)
        )
    if cmd == "console":
        if a.offline:
            from visml.capture import captured_logs

            return captured_logs(
                a.project, a.run, stream=a.stream, offset=a.offset, limit=a.limit
            )
        qs = urlencode({"stream": a.stream, "offset": a.offset, "limit": a.limit})
        return request(
            "GET", f"/projects/{_seg(a.project)}/runs/{_seg(a.run)}/console?{qs}"
        )
    if cmd == "search":
        if a.offline:
            from visml import context_index

            return context_index.search(a.project, a.query, kinds=a.kind, limit=a.limit)
        return request(
            "POST",
            f"/projects/{_seg(a.project)}/contexts/search",
            {"query": a.query, "kinds": a.kind, "limit": a.limit},
        )
    if cmd == "state":
        if a.offline:
            from visml import subscriptions

            return subscriptions.state(a.project)
        return request("GET", f"/projects/{_seg(a.project)}/state")
    raise ValueError(f"Unknown command: {cmd}")


def _cmd_ops(a):
    cmd = a.command
    if cmd == "move-run":
        from visml.run_moves import move_run

        return move_run(a.source_project, a.run_id, a.target_project, offline=a.offline)
    if cmd == "recover-moves":
        from visml.run_moves import recover_run_moves

        return recover_run_moves() or {"status": "no_pending_move"}
    if cmd in ("export-project", "import-project"):
        from visml.project_bundle import export_project, import_project

        return (
            export_project(a.project, a.output)
            if cmd == "export-project"
            else import_project(a.file, a.destination)
        )
    if cmd == "import-resources":
        from visml.resources import import_resources

        return import_resources(a.project, a.run, a.file)
    if cmd == "resources":
        if a.offline:
            from visml.resources import list_resources

            return list_resources(a.project, a.run)
        return request(
            "GET", f"/projects/{_seg(a.project)}/runs/{_seg(a.run)}/resources"
        )
    if cmd in ("backup", "restore"):
        from visml.backup import create_backup, restore_backup

        backup_path = (
            create_backup(a.output)
            if cmd == "backup"
            else restore_backup(a.file, a.destination)
        )
        return {"path": str(backup_path)}
    if cmd == "gc":
        from visml.gc import collect_garbage

        return collect_garbage(a.project, dry_run=a.dry_run, full_vacuum=a.full_vacuum)
    if cmd == "convert-export":
        from visml.imports import convert_export

        return convert_export(a.file, a.output)
    if cmd == "export-wandb":
        from visml.imports import export_wandb

        return export_wandb(a.base_url, a.run_path, a.output, jsonl=a.jsonl)
    if cmd == "import":
        from visml.imports import import_export, load_export, verify_import

        value = load_export(a.file)
        return (
            verify_import(a.project, value)
            if a.verify
            else import_export(a.project, value, dry_run=a.dry_run)
        )
    if cmd == "run":
        from visml.capture import run_command

        code = run_command(
            a.project,
            a.argv[1:] if a.argv and a.argv[0] == "--" else a.argv,
            run_id=a.id,
            name=a.name,
        )
        raise SystemExit(code)
    raise ValueError(f"Unknown command: {cmd}")


_COMMAND_DISPATCH = {
    "serve": _cmd_serve,
    "doctor": _cmd_doctor,
    "project": _cmd_project,
    "group": _cmd_group,
    "note": _cmd_note,
    "compare": _cmd_compare_or_aggregate,
    "aggregate": _cmd_compare_or_aggregate,
    "layout": _cmd_layout,
    "import-job": _cmd_import_job,
    "idea": _cmd_idea,
    "episode": _cmd_episode,
    "table": _cmd_table,
    "artifact": _cmd_artifact,
    "overview": _cmd_tracking_query,
    "show": _cmd_tracking_query,
    "projects": _cmd_tracking_query,
    "runs": _cmd_tracking_query,
    "run-info": _cmd_tracking_query,
    "catalog": _cmd_tracking_query,
    "metrics": _cmd_tracking_query,
    "console": _cmd_tracking_query,
    "search": _cmd_tracking_query,
    "state": _cmd_tracking_query,
    "move-run": _cmd_ops,
    "recover-moves": _cmd_ops,
    "export-project": _cmd_ops,
    "import-project": _cmd_ops,
    "import-resources": _cmd_ops,
    "resources": _cmd_ops,
    "backup": _cmd_ops,
    "restore": _cmd_ops,
    "gc": _cmd_ops,
    "convert-export": _cmd_ops,
    "export-wandb": _cmd_ops,
    "import": _cmd_ops,
    "run": _cmd_ops,
}


def execute(a):
    handler = _COMMAND_DISPATCH.get(a.command)
    if handler is None:
        raise ValueError(f"Unknown command: {a.command}")
    return handler(a)


if __name__ == "__main__":
    raise SystemExit(main())
