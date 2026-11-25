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
    sub.add_parser("doctor")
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
        s.add_argument("action", choices=["show", "propose"])
        s.add_argument("project")
        s.add_argument("--file", type=Path)
        s.add_argument("--id")
    s = sub.add_parser("note")
    s.add_argument("action", choices=["list", "show", "propose", "apply", "revert"])
    s.add_argument("--path")
    s.add_argument("--file", type=Path)
    s.add_argument("--base-hash")
    s.add_argument("--id")
    s = sub.add_parser("export-wandb")
    s.add_argument("run_path")
    s.add_argument("--base-url", default="http://127.0.0.1:45873")
    s.add_argument("--output", type=Path, required=True)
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

        data_root().mkdir(parents=True, exist_ok=True)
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
            "projects": tracking.projects(),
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
        if a.action == "propose":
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
            return request("GET", "/notes/" + quote(a.path, safe="/"))
        if a.action == "propose":
            return request(
                "POST",
                "/note-changes",
                {"path": a.path, "text": a.file.read_text(), "base_hash": a.base_hash},
            )
        return request("POST", f"/note-changes/{a.id}/{a.action}")
    if cmd == "export-wandb":
        from visml.imports import export_wandb

        return export_wandb(a.base_url, a.run_path, a.output)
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
