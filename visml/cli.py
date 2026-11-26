"""vis: the same domain services via HTTP; explicit offline reads/imports for maintenance."""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen


def request(method, path, payload=None):
    from visml.storage import data_root

    token = os.environ.get("VISML_TOKEN")
    if not token:
        file = data_root() / "service.token"
        token = file.read_text().strip() if file.is_file() else ""
    base = os.environ.get("VISML_URL", "http://127.0.0.1:7861").rstrip("/")
    headers = {"Content-Type": "application/json", "Authorization": "Bearer " + token}
    data = json.dumps(payload).encode() if payload is not None else None
    req = Request(
        base + "/api/vis/v1" + path, data=data, headers=headers, method=method
    )
    try:
        with urlopen(req, timeout=60) as response:
            return json.load(response)
    except HTTPError as exc:
        raise ValueError(exc.read().decode()) from None


def parser():
    p = argparse.ArgumentParser(
        prog="vis",
        description="Local-first ML experiment tracking and evidence-backed research",
    )
    p.add_argument("--data-dir", help="Set TRACKIO_DIR before importing the SDK")
    sub = p.add_subparsers(dest="command", required=True)
    s = sub.add_parser("serve")
    s.add_argument("--host", default="127.0.0.1")
    s.add_argument("--port", type=int, default=7861)
    s.add_argument("--agent-profiles", type=Path)
    s = sub.add_parser("doctor")
    s.add_argument("--check-storage", action="store_true")
    s = sub.add_parser("show")
    s.add_argument("address")
    s.add_argument("--runs")
    s.add_argument("--offline", action="store_true")
    s.add_argument("--json", action="store_true")
    s = sub.add_parser("projects")
    s.add_argument("--offline", action="store_true")
    s = sub.add_parser("runs")
    s.add_argument("project")
    s.add_argument("--sort-by", default="name")
    s.add_argument("--descending", action="store_true")
    s.add_argument("--limit", type=int, default=50)
    s.add_argument("--filter", type=json.loads, default=[])
    s = sub.add_parser("metrics")
    s.add_argument("project")
    s.add_argument("--runs", required=True)
    s.add_argument("--keys", required=True)
    s.add_argument("--producers", help="Comma-separated shared producer IDs")
    s.add_argument("--range", type=float, nargs=2)
    s.add_argument("--axis", default="step")
    s.add_argument("--max-points", type=int, default=1000)
    s.add_argument("--raw", action="store_true")
    s.add_argument("--after", type=int, default=0)
    s.add_argument("--offline", action="store_true")
    s = sub.add_parser("group")
    s.add_argument("action", choices=["list", "create", "add", "remove"])
    s.add_argument("project")
    s.add_argument("--name")
    s.add_argument("--id")
    s.add_argument("--run")
    s.add_argument("--objective")
    s.add_argument("--goal", choices=["min", "max"])
    s.add_argument("--replicate-key")
    s = sub.add_parser("page")
    s.add_argument("project")
    s.add_argument("--metric", required=True)
    s.add_argument("--runs", required=True)
    s.add_argument("--choice", choices=["new", "restore"])
    s = sub.add_parser("context")
    s.add_argument("project")
    s.add_argument("--page", required=True)
    s.add_argument("--message", required=True)
    s.add_argument("--agent", default="codex")
    s.add_argument("--ref", action="append", default=[])
    s = sub.add_parser("turn")
    s.add_argument("action", choices=["start", "events", "cancel"])
    s.add_argument("project")
    s.add_argument("id")
    s.add_argument("--snapshot")
    s.add_argument("--request-key")
    s.add_argument("--after", type=int, default=0)
    for name in ("card", "analysis"):
        s = sub.add_parser(name)
        s.add_argument(
            "action",
            choices=["show", "propose", "chain"]
            if name == "card"
            else ["show", "propose", "save"],
        )
        s.add_argument("project")
        s.add_argument("--file", type=Path)
        s.add_argument("--id")
        if name == "card":
            s.add_argument("--run")
            s.add_argument("--step", type=int)
    s = sub.add_parser("note")
    s.add_argument(
        "action", choices=["list", "show", "propose", "apply", "revert", "reject"]
    )
    s.add_argument("--path")
    s.add_argument("--file", type=Path)
    s.add_argument("--base-hash")
    s.add_argument("--id")
    s = sub.add_parser("idea")
    s.add_argument(
        "action",
        choices=[
            "list",
            "create",
            "update",
            "propose",
            "lineage",
            "changes",
            "tree",
            "search",
        ],
    )
    s.add_argument("project")
    s.add_argument("--file", type=Path)
    s.add_argument("--query", default="")
    s = sub.add_parser("episode")
    s.add_argument("action", choices=["list", "put", "show", "compare"])
    s.add_argument("project")
    s.add_argument("--run")
    s.add_argument("--id")
    s.add_argument("--sample")
    s.add_argument("--runs")
    s.add_argument("--file", type=Path)
    s.add_argument("--limit", type=int, default=100)
    s.add_argument("--offset", type=int, default=0)
    s = sub.add_parser("import-job")
    s.add_argument("action", choices=["create", "run", "show", "list", "cancel"])
    s.add_argument("project")
    s.add_argument("--file", type=Path)
    s.add_argument("--id")
    s.add_argument("--batch-size", type=int, default=1000)
    s.add_argument("--max-batches", type=int)
    s = sub.add_parser("backup")
    s.add_argument("--output", type=Path, required=True)
    s = sub.add_parser("restore")
    s.add_argument("--file", type=Path, required=True)
    s.add_argument("--destination", type=Path, required=True)
    s = sub.add_parser("compare")
    s.add_argument("project")
    s.add_argument("left")
    s.add_argument("right")
    s.add_argument("--keys", required=True)
    s.add_argument("--axis", default="step", choices=["step", "timestamp", "defined"])
    s.add_argument("--include-code", action="store_true")
    s = sub.add_parser("aggregate")
    s.add_argument("project")
    s.add_argument("group")
    s.add_argument("--keys", required=True)
    s.add_argument("--axis", default="step", choices=["step", "timestamp", "defined"])
    s = sub.add_parser("layout")
    s.add_argument("action", choices=["show", "save"])
    s.add_argument("project")
    s.add_argument("--name", default="runs")
    s.add_argument("--file", type=Path)
    s.add_argument("--expected-revision", type=int)
    s = sub.add_parser("comment")
    s.add_argument("action", choices=["list", "create", "update", "delete"])
    s.add_argument("project")
    s.add_argument("--page")
    s.add_argument("--id")
    s.add_argument("--target")
    s.add_argument("--body")
    s.add_argument("--expected-revision", type=int)
    s = sub.add_parser("verify-note")
    s.add_argument("project")
    s.add_argument("path")
    s = sub.add_parser("save-answer")
    s.add_argument("project")
    s.add_argument("thread")
    s.add_argument("turn")
    s.add_argument(
        "--file",
        type=Path,
        required=True,
        help="JSON: path, bindings, preview and verification options",
    )
    s = sub.add_parser("move-run")
    s.add_argument("source_project")
    s.add_argument("run_id")
    s.add_argument("target_project")
    s.add_argument(
        "--offline",
        action="store_true",
        help="Confirm service and all writers are stopped",
    )
    sub.add_parser("recover-moves")
    s = sub.add_parser("export-project")
    s.add_argument("project")
    s.add_argument("--output", type=Path, required=True)
    s = sub.add_parser("import-project")
    s.add_argument("--file", type=Path, required=True)
    s.add_argument("--destination", type=Path, required=True)
    s = sub.add_parser("import-resources")
    s.add_argument("project")
    s.add_argument("run")
    s.add_argument("--file", type=Path, required=True)
    s = sub.add_parser("resources")
    s.add_argument("project")
    s.add_argument("run")
    sub.add_parser("agents")
    s = sub.add_parser("search")
    s.add_argument("project")
    s.add_argument("query", nargs="?", default="")
    s.add_argument("--kind", action="append")
    s.add_argument("--limit", type=int, default=50)
    s = sub.add_parser("maintenance")
    s.add_argument(
        "action", choices=["list", "create", "show", "compile", "close", "reopen"]
    )
    s.add_argument("project")
    s.add_argument("--id")
    s.add_argument("--title", default="Research maintenance")
    s.add_argument("--idea-path")
    s.add_argument("--message")
    s.add_argument("--agent", default="codex")
    s.add_argument("--ref", action="append", default=[])
    s.add_argument("--expected-revision", type=int)
    s = sub.add_parser("state")
    s.add_argument("project")
    s = sub.add_parser("convert-export")
    s.add_argument("--file", type=Path, required=True)
    s.add_argument("--output", type=Path, required=True)
    s = sub.add_parser("export-wandb")
    s.add_argument("run_path")
    s.add_argument("--base-url", default="http://127.0.0.1:45873")
    s.add_argument("--output", type=Path, required=True)
    s.add_argument(
        "--jsonl", action="store_true", help="Stream a resumable JSONL export"
    )
    s = sub.add_parser("import")
    s.add_argument("project")
    s.add_argument("--file", type=Path, required=True)
    s.add_argument("--dry-run", action="store_true")
    s.add_argument("--verify", action="store_true")
    s = sub.add_parser("run")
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
    except (
        ValueError,
        FileNotFoundError,
        PermissionError,
        ConnectionError,
        OSError,
        NotImplementedError,
    ) as exc:
        print(
            json.dumps(
                {"error": {"type": type(exc).__name__, "message": str(exc)}},
                ensure_ascii=False,
            ),
            file=sys.stderr,
        )
        return 1


def execute(a):
    from visml import tracking
    from visml.storage import data_root, uid

    cmd = a.command
    if cmd == "serve":
        if a.host not in ("127.0.0.1", "localhost"):
            raise ValueError(
                "This release serves loopback only; use an SSH tunnel instead of exposing agent execution"
            )
        profiles = (
            json.loads(a.agent_profiles.read_text()) if a.agent_profiles else None
        )
        import uvicorn

        from visml.app import create_app

        os.environ["VISML_URL"] = f"http://{a.host}:{a.port}"
        uvicorn.run(create_app(profiles=profiles), host=a.host, port=a.port, workers=1)
        return
    if cmd == "doctor":
        import shutil
        import sqlite3

        from visml.diagnostics import report

        local_adapter = (
            Path(__file__).parents[1] / "tools/codex-acp/node_modules/.bin/codex-acp"
        )
        adapter = shutil.which("codex-acp") or (
            str(local_adapter) if local_adapter.is_file() else None
        )
        import trackio

        return {
            "sdk_version": trackio.__version__,
            "python": sys.version.split()[0],
            "sqlite": sqlite3.sqlite_version,
            "data_dir": str(data_root()),
            "writable": os.access(data_root(), os.W_OK),
            "trackio_baseline": "0.45.1",
            "codex": shutil.which("codex"),
            "codex_acp": adapter,
            "storage": report(check_storage=a.check_storage),
        }
    if cmd == "show":
        kw = {"address": a.address, "run_ids": a.runs.split(",") if a.runs else None}
        if a.offline:
            from visml.address import resolve

            return resolve(**kw)
        return request("POST", "/resolve", kw)
    if cmd == "projects":
        return tracking.projects() if a.offline else request("GET", "/projects")
    if cmd == "runs":
        return request(
            "POST",
            f"/projects/{a.project}/runs/query",
            {
                "sort_by": a.sort_by,
                "descending": a.descending,
                "limit": a.limit,
                "filters": a.filter,
            },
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
            else request("POST", f"/projects/{a.project}/metrics/query", kw)
        )
    if cmd == "group":
        prefix = f"/projects/{a.project}/groups"
        if a.action == "list":
            return request("GET", prefix)
        if a.action == "create":
            return request(
                "POST",
                prefix,
                {
                    "name": a.name,
                    "id": a.id,
                    "objective_metric": a.objective,
                    "goal": a.goal,
                    "replicate_key": a.replicate_key,
                },
            )
        return request(
            "PUT" if a.action == "add" else "DELETE", prefix + f"/{a.id}/runs/{a.run}"
        )
    if cmd == "page":
        return request(
            "POST",
            f"/projects/{a.project}/pages/open",
            {"metric_key": a.metric, "run_ids": a.runs.split(","), "choice": a.choice},
        )
    if cmd == "context":
        return request(
            "POST",
            f"/projects/{a.project}/contexts/compile",
            {
                "page_id": a.page,
                "message": a.message,
                "agent": a.agent,
                "references": a.ref,
            },
        )
    if cmd == "turn":
        prefix = f"/projects/{a.project}"
        if a.action == "start":
            return request(
                "POST",
                prefix + f"/threads/{a.id}/turns",
                {
                    "snapshot_id": a.snapshot,
                    "request_key": a.request_key or uid("request"),
                },
            )
        if a.action == "events":
            return request("GET", prefix + f"/threads/{a.id}/events?after={a.after}")
        return request("POST", prefix + f"/turns/{a.id}/cancel")
    if cmd in ("card", "analysis"):
        plural = "cards" if cmd == "card" else "analyses"
        prefix = f"/projects/{a.project}/{plural}"
        if a.action in ("save", "chain"):
            if not a.id:
                raise ValueError("--id is required")
            if a.action == "chain":
                if not a.run:
                    raise ValueError("--run is required")
                return request(
                    "POST", prefix + f"/{a.id}/chain", {"run_id": a.run, "step": a.step}
                )
            if not a.file:
                raise ValueError("--file is required")
            return request(
                "POST", prefix + f"/{a.id}/note", json.loads(a.file.read_text())
            )
        if a.action == "propose":
            if not a.file:
                raise ValueError("--file is required")
            return request(
                "POST",
                prefix + "/proposals",
                {"payload": json.loads(a.file.read_text())},
            )
        return request("GET", prefix + ("/" + a.id if a.id else ""))
    if cmd == "note":
        from urllib.parse import quote

        if a.action == "list":
            return request("GET", "/notes")
        if a.action == "show":
            if not a.path:
                raise ValueError("--path is required")
            return request("GET", "/notes/" + quote(a.path, safe="/"))
        if a.action == "propose":
            if not a.path or not a.file:
                raise ValueError("--path and --file are required")
            return request(
                "POST",
                "/note-changes",
                {"path": a.path, "text": a.file.read_text(), "base_hash": a.base_hash},
            )
        if not a.id:
            raise ValueError("--id is required")
        return request("POST", f"/note-changes/{a.id}/{a.action}")
    if cmd == "agents":
        return request("GET", "/agents")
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
        return request("GET", f"/projects/{a.project}/runs/{a.run}/resources")
    if cmd in ("compare", "aggregate"):
        payload = {"metric_keys": a.keys.split(","), "x_axis": a.axis}
        if cmd == "compare":
            payload.update(
                left_run_id=a.left, right_run_id=a.right, include_code=a.include_code
            )
            return request("POST", f"/projects/{a.project}/runs/compare", payload)
        return request(
            "POST", f"/projects/{a.project}/groups/{a.group}/aggregate", payload
        )
    if cmd == "layout":
        prefix = f"/projects/{a.project}/layouts/{a.name}"
        if a.action == "show":
            return request("GET", prefix)
        if a.file is None or a.expected_revision is None:
            raise ValueError("--file and --expected-revision are required")
        return request(
            "PUT",
            prefix,
            {
                "payload": json.loads(a.file.read_text()),
                "expected_revision": a.expected_revision,
            },
        )
    if cmd == "comment":
        prefix = f"/projects/{a.project}"
        if a.action in ("list", "create"):
            if not a.page:
                raise ValueError("--page is required")
            path = prefix + f"/pages/{a.page}/comments"
            if a.action == "list":
                return request("GET", path)
            if not a.target or not a.body:
                raise ValueError("--target and --body are required")
            return request("POST", path, {"target": a.target, "body": a.body})
        if not a.id or a.expected_revision is None:
            raise ValueError("--id and --expected-revision are required")
        payload = {"expected_revision": a.expected_revision}
        if a.action == "update":
            if not a.body:
                raise ValueError("--body is required")
            payload["body"] = a.body
        return request(
            "PATCH" if a.action == "update" else "DELETE",
            prefix + f"/comments/{a.id}",
            payload,
        )
    if cmd == "verify-note":
        return request("POST", f"/projects/{a.project}/notes/verify", {"path": a.path})
    if cmd == "save-answer":
        return request(
            "POST",
            f"/projects/{a.project}/threads/{a.thread}/turns/{a.turn}/note",
            json.loads(a.file.read_text()),
        )
    if cmd in ("backup", "restore"):
        from visml.backup import create_backup, restore_backup

        backup_path = (
            create_backup(a.output)
            if cmd == "backup"
            else restore_backup(a.file, a.destination)
        )
        return {"path": str(backup_path)}
    if cmd == "import-job":
        from visml import import_jobs

        if a.action == "list":
            return import_jobs.list_import_jobs(a.project)
        if a.action == "create":
            if not a.file:
                raise ValueError("--file is required")
            return import_jobs.create_import_job(a.project, a.file)
        if not a.id:
            raise ValueError("--id is required")
        if a.action == "show":
            return import_jobs.get_import_job(a.project, a.id)
        if a.action == "cancel":
            return import_jobs.cancel_import_job(a.project, a.id)
        return import_jobs.run_import_job(
            a.project, a.id, batch_size=a.batch_size, max_batches=a.max_batches
        )
    if cmd == "idea":
        from urllib.parse import urlencode

        prefix = f"/projects/{a.project}"
        reads = {
            "list": "/ideas",
            "lineage": "/ideas/lineage",
            "changes": "/note-changes",
            "tree": "/notes/tree",
        }
        if a.action in reads:
            return request("GET", prefix + reads[a.action])
        if a.action == "search":
            return request("GET", prefix + "/notes/search?" + urlencode({"q": a.query}))
        if not a.file:
            raise ValueError("--file is required")
        payload = json.loads(a.file.read_text())
        if a.action == "create":
            return request("POST", prefix + "/ideas", payload)
        return request(
            "POST" if a.action == "propose" else "PATCH",
            prefix + "/ideas/proposals"
            if a.action == "propose"
            else "/ideas/properties",
            payload,
        )
    if cmd == "episode":
        from urllib.parse import quote

        prefix = f"/projects/{a.project}"
        if a.action == "show":
            if not a.id:
                raise ValueError("--id is required")
            return request("GET", prefix + "/episodes/" + quote(a.id, safe=""))
        if a.action == "put":
            if not a.run or not a.file:
                raise ValueError("--run and --file are required")
            return request(
                "POST",
                prefix + "/runs/" + quote(a.run, safe="") + "/episodes",
                json.loads(a.file.read_text()),
            )
        if a.action == "compare" and not a.sample:
            raise ValueError("--sample is required")
        query = json.loads(a.file.read_text()) if a.file else {}
        query.update({"limit": a.limit, "offset": a.offset})
        if a.run:
            query["run_id"] = a.run
        if a.sample:
            query["sample_id"] = a.sample
        if a.runs:
            query["run_ids"] = a.runs.split(",")
        return request("POST", prefix + "/episodes/query", query)
    if cmd == "search":
        return request(
            "POST",
            f"/projects/{a.project}/contexts/search",
            {
                "query": a.query,
                "kinds": a.kind,
                "limit": a.limit,
            },
        )
    if cmd == "state":
        return request("GET", f"/projects/{a.project}/state")
    if cmd == "maintenance":
        prefix = f"/projects/{a.project}/maintenance"
        if a.action == "list":
            return request("GET", prefix)
        if a.action == "create":
            return request("POST", prefix, {"title": a.title, "idea_path": a.idea_path})
        if not a.id:
            raise ValueError("--id is required")
        if a.action == "show":
            return request("GET", prefix + "/" + a.id)
        if a.action == "compile":
            if not a.message:
                raise ValueError("--message is required")
            return request(
                "POST",
                prefix + "/contexts/compile",
                {
                    "session_id": a.id,
                    "message": a.message,
                    "agent": a.agent,
                    "references": a.ref,
                },
            )
        if a.expected_revision is None:
            raise ValueError("--expected-revision is required")
        return request(
            "PATCH",
            prefix + "/" + a.id,
            {
                "expected_revision": a.expected_revision,
                "status": "closed" if a.action == "close" else "open",
            },
        )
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


if __name__ == "__main__":
    raise SystemExit(main())
