"""Offline import coverage: only explicit temporary local files, never real W&B."""

import json
import multiprocessing
from datetime import datetime, timezone

import pytest

from visml import import_jobs, imports
from visml.import_jobs import (
    FORMAT,
    cancel_import_job,
    create_import_job,
    get_import_job,
    list_import_jobs,
    run_import_job,
)
from visml.storage import db


def metadata():
    return {
        "format": FORMAT,
        "source": {
            "base_url": "http://localhost:45873",
            "path": "u/p/r",
            "method": "scan_history",
        },
        "run": {
            "id": "original",
            "name": "training",
            "state": "finished",
            "config": {"lr": 0.001},
            "summary": {"loss": 0.5},
            "tags": ["test"],
            "group": "seeds",
            "metric_defs": {"loss": {"step_metric": "epoch"}},
        },
    }


def write_input(tmp_path, rows=None, meta=None):
    path = tmp_path / "export.jsonl"
    values = [
        meta or metadata(),
        *(
            rows
            if rows is not None
            else [{"_step": i * 2, "loss": 1 / (i + 1)} for i in range(7)]
        ),
    ]
    path.write_text("".join(json.dumps(v) + "\n" for v in values))
    return path


def stored():
    with db("bird") as conn:
        return [
            json.loads(row[0])
            for row in conn.execute("SELECT metrics FROM metrics ORDER BY id")
        ]


def test_resume_repeat_and_metadata(tmp_path):
    path = write_input(tmp_path)
    job = create_import_job("bird", path)
    assert "path" not in job and str(path) not in json.dumps(job)
    first = run_import_job("bird", job["id"], batch_size=2, max_batches=1)
    assert first["status"] == "running" and first["rows"] == 2
    assert len(stored()) == 2
    # Simulates a new process: no in-memory worker state is required.
    assert create_import_job("bird", path)["id"] == job["id"]
    result = run_import_job("bird", job["id"], batch_size=2)
    assert result["status"] == "completed" and result["rows"] == 7
    assert len(stored()) == 7
    assert result["report"]["metric_counts"] == {"_step": 7, "loss": 7}
    assert result["report"]["last_step"] == 12
    assert run_import_job("bird", job["id"]) == result
    with db("bird") as conn:
        row = conn.execute("SELECT * FROM vis_run_state").fetchone()
        assert row["status"] == "finished"
        assert json.loads(row["summary"]) == {"loss": 0.5}
        assert json.loads(row["provenance"])["import_complete"]


def test_changed_input_and_metadata_rejected(tmp_path):
    path = write_input(tmp_path)
    job = create_import_job("bird", path)
    run_import_job("bird", job["id"], batch_size=2, max_batches=1)
    path.write_text(path.read_text().replace('"loss": 1.0', '"loss": 9.0'))
    with pytest.raises(ValueError, match="conflict"):
        create_import_job("bird", path)
    result = run_import_job("bird", job["id"])
    assert result["status"] == "failed" and result["rows"] == 2
    assert "hash conflict" in result["error"]["message"]
    assert len(stored()) == 2
    meta = metadata()
    meta["run"]["name"] = "changed"
    write_input(tmp_path, meta=meta)
    with pytest.raises(ValueError, match="conflict"):
        create_import_job("bird", path)


def test_cancel_and_unavailable_input(tmp_path):
    path = write_input(tmp_path)
    job = create_import_job("bird", path)
    run_import_job("bird", job["id"], batch_size=2, max_batches=1)
    assert cancel_import_job("bird", job["id"])["status"] == "cancelled"
    path.unlink()
    assert run_import_job("bird", job["id"])["status"] == "cancelled"
    assert len(stored()) == 2


def test_missing_file_failure_and_retry(tmp_path):
    path = write_input(tmp_path)
    content = path.read_bytes()
    job = create_import_job("bird", path)
    path.unlink()
    result = run_import_job("bird", job["id"])
    assert result["status"] == "failed"
    assert str(path) not in json.dumps(result)
    path.write_bytes(content)
    assert run_import_job("bird", job["id"])["status"] == "completed"


def test_source_and_id_collision(tmp_path):
    path = write_input(tmp_path)
    create_import_job("bird", path)
    meta = metadata()
    meta["source"]["path"] = "u/p/other"
    write_input(tmp_path, meta=meta)
    with pytest.raises(ValueError, match="conflict"):
        create_import_job("bird", path)
    meta["run"]["id"] = "different"
    meta["source"]["path"] = "u/p/r"
    write_input(tmp_path, meta=meta)
    with pytest.raises(ValueError, match="conflict"):
        create_import_job("bird", path)
    legacy = {**metadata(), "format": "visml.wandb-export.v1", "history": []}
    with pytest.raises(ValueError, match="collides|owned"):
        imports.import_export("bird", legacy)


def test_existing_run_collision(experiment, tmp_path):
    meta = metadata()
    meta["run"]["id"] = "r1"
    with pytest.raises(ValueError, match="collides"):
        create_import_job("test-project", write_input(tmp_path, meta=meta))


@pytest.mark.parametrize(
    "bad",
    [
        "{bad\n",
        "null\n",
        "\n",
        '{"_step":true}\n',
        '{"_step":-1}\n',
        '{"_step":1,"x":NaN}\n',
        '{"_step":1,"_step":2}\n',
    ],
)
def test_bad_line_rolls_back_batch(tmp_path, bad):
    path = write_input(tmp_path, rows=[{"_step": 0}, {"_step": 1}, {"_step": 2}])
    with path.open("a") as handle:
        handle.write(bad)
    job = create_import_job("bird", path)
    result = run_import_job("bird", job["id"], batch_size=2)
    assert result["status"] == "failed" and result["rows"] == 2
    assert result["error"]["line"] == 5
    assert len(stored()) == 2
    assert run_import_job("bird", job["id"], batch_size=2)["rows"] == 2


def test_limits_and_structured_values(tmp_path):
    path = write_input(
        tmp_path,
        rows=[
            {
                "_step": 0,
                "image": {"_type": "image-file", "path": "/never/read"},
                "x": 3,
            }
        ],
    )
    with pytest.raises(ValueError, match="max_bytes"):
        create_import_job("bird", path, max_bytes=10)
    with pytest.raises(ValueError, match="max_line_bytes"):
        create_import_job("bird", path, max_line_bytes=10)
    job = create_import_job("bird", path)
    result = run_import_job("bird", job["id"])
    assert result["status"] == "completed"
    assert result["report"]["unsupported_values"] == 1
    assert stored() == [{"_step": 0, "x": 3}]
    assert result["report"]["unsupported"]


def test_row_limit(tmp_path):
    job = create_import_job("bird", write_input(tmp_path), max_rows=3)
    result = run_import_job("bird", job["id"], batch_size=2)
    assert result["status"] == "failed" and result["rows"] == 2
    assert "max_rows" in result["error"]["message"]


def test_line_limit_during_execution(tmp_path):
    job = create_import_job(
        "bird",
        write_input(tmp_path, rows=[{"_step": 0, "x": "a" * 5000}]),
        max_line_bytes=1024,
    )
    result = run_import_job("bird", job["id"])
    assert result["status"] == "failed" and result["rows"] == 0


def test_unknown_and_invalid_parameters(tmp_path):
    path = write_input(tmp_path)
    with pytest.raises(ValueError):
        create_import_job("bird", path, max_rows=True)
    job = create_import_job("bird", path)
    with pytest.raises(ValueError):
        run_import_job("bird", job["id"], batch_size=10001)
    with pytest.raises(FileNotFoundError):
        get_import_job("bird", "not-a-job")


def test_export_streams_both_formats(tmp_path):
    from types import SimpleNamespace

    class Run:
        id, name, state = "r", "run", "finished"
        config, tags, group, notes = {}, [], None, ""
        created_at, lastHistoryStep, _attrs = "today", 4, {}
        summary = SimpleNamespace(_json_dict={"x": 4})

        def scan_history(self, page_size):
            for i in range(5):
                yield {"_step": i, "x": i}

    api = SimpleNamespace(run=lambda _: Run())
    for jsonl in (False, True):
        out = tmp_path / ("run.jsonl" if jsonl else "run.json")
        result = imports.export_wandb(
            "http://localhost", "u/p/r", out, api=api, jsonl=jsonl
        )
        assert result["rows"] == 5
        if jsonl:
            assert json.loads(out.read_text().splitlines()[0])["format"] == FORMAT
        else:
            value = imports.load_export(out)
            assert len(value["history"]) == 5
            imports.import_export("legacy", value)
            assert imports.verify_import("legacy", value)["ok"]
        with pytest.raises(FileExistsError):
            imports.export_wandb("http://localhost", "u/p/r", out, api=api, jsonl=jsonl)


def test_process_interruption_rolls_back_current_batch(tmp_path, monkeypatch):
    job = create_import_job("bird", write_input(tmp_path))
    original = import_jobs._line
    calls = 0

    def interrupted(*args):
        nonlocal calls
        calls += 1
        if calls == 5:  # Header, committed pair, one uncommitted row, interrupt.
            raise KeyboardInterrupt
        return original(*args)

    monkeypatch.setattr(import_jobs, "_line", interrupted)
    with pytest.raises(KeyboardInterrupt):
        run_import_job("bird", job["id"], batch_size=2)
    assert get_import_job("bird", job["id"])["rows"] == 2
    assert len(stored()) == 2
    monkeypatch.setattr(import_jobs, "_line", original)
    assert run_import_job("bird", job["id"])["rows"] == 7
    assert len(stored()) == 7


def test_concurrent_workers_are_idempotent(tmp_path):
    from concurrent.futures import ThreadPoolExecutor

    job = create_import_job("bird", write_input(tmp_path))
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(
            pool.map(
                lambda _: run_import_job("bird", job["id"], batch_size=1), range(2)
            )
        )
    assert all(result["status"] == "completed" for result in results)
    assert len(stored()) == 7


def test_metric_key_limit(tmp_path):
    path = write_input(tmp_path, rows=[{"_step": 0, "a": 1}, {"_step": 1, "b": 2}])
    job = create_import_job("bird", path, max_metric_keys=2)
    result = run_import_job("bird", job["id"], batch_size=1)
    assert result["status"] == "failed" and result["rows"] == 1
    assert "max_metric_keys" in result["error"]["message"]


@pytest.mark.parametrize("history_first", [False, True])
def test_convert_legacy_incrementally(tmp_path, monkeypatch, history_first):
    meta = metadata()
    meta["format"] = "visml.wandb-export.v1"
    rows = [{"_step": i, "loss": i, "unicode": "训练"} for i in range(3000)]
    value = {"history": rows, **meta} if history_first else {**meta, "history": rows}
    path, output = tmp_path / "old.json", tmp_path / "new.jsonl"
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2))
    # Large-history route must not accidentally use the old whole-file loader.
    monkeypatch.setattr(
        imports, "load_export", lambda _: pytest.fail("whole-file loader used")
    )
    result = imports.convert_export(path, output, max_value_bytes=1024)
    assert result["rows"] == len(rows)
    job = create_import_job("bird", output)
    assert run_import_job("bird", job["id"])["status"] == "completed"
    assert stored() == rows
    with pytest.raises(FileExistsError):
        imports.convert_export(path, output)


@pytest.mark.parametrize("suffix", [",", " garbage", "{}"])
def test_conversion_rejects_trailing_data(tmp_path, suffix):
    value = {**metadata(), "format": "visml.wandb-export.v1", "history": []}
    path = tmp_path / "old.json"
    path.write_text(json.dumps(value) + suffix)
    output = tmp_path / "new.jsonl"
    with pytest.raises(ValueError):
        imports.convert_export(path, output)
    assert not output.exists()


def test_conversion_value_and_row_limits(tmp_path):
    value = {
        **metadata(),
        "format": "visml.wandb-export.v1",
        "history": [{"_step": i} for i in range(3)],
    }
    path, output = tmp_path / "old.json", tmp_path / "new.jsonl"
    path.write_text(json.dumps(value))
    with pytest.raises(ValueError, match="max_rows"):
        imports.convert_export(path, output, max_rows=2)
    value["history"] = [{"_step": 0, "x": "a" * 10000}]
    path.write_text(json.dumps(value))
    with pytest.raises(ValueError, match="max_value_bytes|oversized"):
        imports.convert_export(path, output, max_value_bytes=1024)
    assert not output.exists()


def test_conversion_does_not_read_sidecars(tmp_path):
    value = {**metadata(), "format": "visml.wandb-export.v1", "history": []}
    path, output = tmp_path / "old.json", tmp_path / "new.jsonl"
    path.write_text(json.dumps(value))
    path.with_suffix(".definitions.json").write_text("not valid JSON; never read")
    imports.convert_export(path, output)
    job = create_import_job("bird", output)
    assert run_import_job("bird", job["id"])["status"] == "completed"


def test_export_failure_removes_partial_file(tmp_path):
    from types import SimpleNamespace

    class Run:
        id, name, state = "r", "run", "finished"
        config, tags, group, notes = {}, [], None, ""
        created_at, lastHistoryStep, _attrs = "today", 4, {}
        summary = SimpleNamespace(_json_dict={})

        def scan_history(self, page_size):
            yield {"_step": 0}
            raise RuntimeError("offline scan failure")

    out = tmp_path / "out.jsonl"
    with pytest.raises(RuntimeError):
        imports.export_wandb(
            "http://localhost",
            "u/p/r",
            out,
            api=SimpleNamespace(run=lambda _: Run()),
            jsonl=True,
        )
    assert not out.exists()


def test_relocate_identical_input_cli_only(tmp_path):
    path = write_input(tmp_path)
    job = create_import_job("bird", path)
    run_import_job("bird", job["id"], batch_size=2, max_batches=1)
    copy = tmp_path / "moved.jsonl"
    path.rename(copy)
    assert create_import_job("bird", copy)["id"] == job["id"]
    assert run_import_job("bird", job["id"])["status"] == "completed"


@pytest.mark.parametrize(
    "kind", ["credentials", "missing_source", "invalid_tags", "unknown_header"]
)
def test_invalid_metadata_rejected(tmp_path, kind):
    meta = metadata()
    if kind == "credentials":
        meta["source"]["base_url"] = "http://user:secret@localhost"
    elif kind == "missing_source":
        del meta["source"]
    elif kind == "invalid_tags":
        meta["run"]["tags"] = "not-a-list"
    else:
        meta["history"] = []
    with pytest.raises(ValueError):
        create_import_job("bird", write_input(tmp_path, meta=meta))


def test_list_jobs_limit_order_and_no_paths(tmp_path):
    path = write_input(tmp_path)
    first = create_import_job("bird", path)
    meta = metadata()
    meta["run"]["id"] = "second"
    meta["source"]["path"] = "u/p/second"
    second_path = tmp_path / "second.jsonl"
    path.rename(second_path)
    second = create_import_job("bird", write_input(tmp_path, meta=meta))
    assert [job["id"] for job in list_import_jobs("bird")] == [
        second["id"],
        first["id"],
    ]
    assert len(list_import_jobs("bird", limit=1)) == 1
    assert str(tmp_path) not in json.dumps(list_import_jobs("bird"))
    for limit in (0, True, 1001):
        with pytest.raises(ValueError):
            list_import_jobs("bird", limit=limit)


def test_load_export_requires_explicit_sidecar(tmp_path):
    path = tmp_path / "old.json"
    value = {**metadata(), "format": "visml.wandb-export.v1", "history": []}
    path.write_text(json.dumps(value))
    sidecar = path.with_suffix(".definitions.json")
    sidecar.write_text("not JSON; must not implicitly read")
    assert imports.load_export(path) == value
    sidecar.write_text(json.dumps({"run_id": "original", "metric_defs": {"x": {}}}))
    assert imports.load_export(path, definitions_path=sidecar)["run"][
        "metric_defs"
    ] == {"x": {}}
    sidecar.write_text(json.dumps({"run_id": "other", "metric_defs": {}}))
    with pytest.raises(ValueError, match="another run"):
        imports.load_export(path, definitions_path=sidecar)


def test_legacy_source_id_cannot_change(tmp_path):
    value = {**metadata(), "format": "visml.wandb-export.v1", "history": [{"_step": 0}]}
    imports.import_export("bird", value)
    value["run"]["id"] = "other"
    with pytest.raises(ValueError, match="conflicts"):
        imports.import_export("bird", value)
    with db("bird") as conn:
        assert conn.execute("SELECT run_id FROM configs").fetchall()[0][0] == "original"


def _process_worker(job_id, ready, release, pause):
    """Spawned interpreter, real SQLite transactions; pause at an explicit boundary."""
    if pause == "transaction":
        original = import_jobs._line
        calls = 0

        def read_line(*args):
            nonlocal calls
            calls += 1
            if calls == 5:  # Header, committed pair, first uncommitted row.
                ready.set()
                if not release.wait(30):
                    raise TimeoutError("Parent did not release worker")
            return original(*args)

        import_jobs._line = read_line
    else:
        original_hash = import_jobs._hash

        def hash_input(*args):
            result = original_hash(*args)
            ready.set()
            if not release.wait(30):
                raise TimeoutError("Parent did not release worker")
            return result

        import_jobs._hash = hash_input
    result = run_import_job("bird", job_id, batch_size=2)
    assert result["status"] in ("completed", "cancelled"), result


def test_process_death_recovers_committed_checkpoint(tmp_path):
    job = create_import_job("bird", write_input(tmp_path))
    ctx = multiprocessing.get_context("spawn")
    ready, release = ctx.Event(), ctx.Event()
    worker = ctx.Process(
        target=_process_worker, args=(job["id"], ready, release, "transaction")
    )
    worker.start()
    try:
        assert ready.wait(30), "Worker never reached its second transaction"
        assert get_import_job("bird", job["id"])["rows"] == 2
        assert len(stored()) == 2  # Uncommitted third row is invisible.
        worker.terminate()  # No Python cleanup/rollback handlers run.
        worker.join(30)
        assert not worker.is_alive()
        assert worker.exitcode != 0
        result = run_import_job("bird", job["id"], batch_size=2)
        assert result["status"] == "completed" and result["rows"] == 7
        assert stored() == [{"_step": i * 2, "loss": 1 / (i + 1)} for i in range(7)]
    finally:
        if worker.is_alive():
            worker.kill()
        worker.join(30)


def test_process_workers_resume_same_checkpoint(tmp_path):
    job = create_import_job("bird", write_input(tmp_path))
    first = run_import_job("bird", job["id"], batch_size=2, max_batches=1)
    ctx = multiprocessing.get_context("spawn")
    release = ctx.Event()
    signals = [ctx.Event(), ctx.Event()]
    workers = [
        ctx.Process(target=_process_worker, args=(job["id"], ready, release, "hash"))
        for ready in signals
    ]
    for worker in workers:
        worker.start()
    try:
        assert all(ready.wait(30) for ready in signals)
        release.set()
        for worker in workers:
            worker.join(30)
            assert worker.exitcode == 0
        result = get_import_job("bird", job["id"])
        assert result["status"] == "completed" and result["rows"] == 7
        assert result["checkpoint"] > first["checkpoint"]
        assert len(stored()) == 7
        with db("bird") as conn:
            assert (
                conn.execute("SELECT COUNT(DISTINCT log_id) FROM metrics").fetchone()[0]
                == 7
            )
    finally:
        release.set()
        for worker in workers:
            if worker.is_alive():
                worker.kill()
            worker.join(30)


def test_cancel_wins_against_worker_already_verifying_input(tmp_path):
    job = create_import_job("bird", write_input(tmp_path))
    first = run_import_job("bird", job["id"], batch_size=2, max_batches=1)
    ctx = multiprocessing.get_context("spawn")
    ready, release = ctx.Event(), ctx.Event()
    worker = ctx.Process(
        target=_process_worker, args=(job["id"], ready, release, "hash")
    )
    worker.start()
    try:
        assert ready.wait(30)
        cancelled = cancel_import_job("bird", job["id"])
        assert cancelled["checkpoint"] == first["checkpoint"]
        release.set()
        worker.join(30)
        assert worker.exitcode == 0
        assert get_import_job("bird", job["id"]) == cancelled
        assert len(stored()) == 2
    finally:
        release.set()
        if worker.is_alive():
            worker.kill()
        worker.join(30)


@pytest.mark.parametrize(
    "state", ["queued", "running", "failed", "completed", "cancelled"]
)
@pytest.mark.parametrize("collision", ["source", "run_id"])
def test_job_ownership_survives_every_status(tmp_path, state, collision):
    from visml import sdk

    path = write_input(tmp_path)
    job = create_import_job("bird", path)
    if state == "running":
        run_import_job("bird", job["id"], batch_size=2, max_batches=1)
    elif state == "failed":
        path.unlink()
        run_import_job("bird", job["id"])
    elif state == "completed":
        run_import_job("bird", job["id"])
    elif state == "cancelled":
        cancel_import_job("bird", job["id"])
    before = get_import_job("bird", job["id"])
    assert before["status"] == state
    rows_before = stored()
    meta = metadata()
    if collision == "source":
        meta["run"]["id"] = "other"
    else:
        meta["source"]["path"] = "u/p/other"
    legacy = {**meta, "format": "visml.wandb-export.v1", "history": []}
    with pytest.raises(ValueError, match="collides|owned"):
        imports.import_export("bird", legacy)
    with pytest.raises(ValueError, match="conflict"):
        create_import_job("bird", write_input(tmp_path, meta=meta))
    with db("bird") as conn:
        if state == "completed":
            # Existing SDK contract permits resuming fully imported runs only.
            assert sdk.check_nonshared_run(conn, "original") is None
        else:
            with pytest.raises(sdk.RunModeError, match="reserved"):
                sdk.check_nonshared_run(conn, "original")
    assert get_import_job("bird", job["id"]) == before
    assert stored() == rows_before


@pytest.mark.parametrize("collision", ["source", "run_id"])
def test_legacy_ownership_blocks_job_registration(tmp_path, collision):
    legacy = {
        **metadata(),
        "format": "visml.wandb-export.v1",
        "history": [{"_step": 0}],
    }
    imports.import_export("bird", legacy)
    meta = metadata()
    if collision == "source":
        meta["run"]["id"] = "other"
    else:
        meta["source"]["path"] = "u/p/other"
    with pytest.raises(ValueError, match="collides|belongs"):
        create_import_job("bird", write_input(tmp_path, meta=meta))
    assert imports.verify_import("bird", legacy)["ok"]
    assert list_import_jobs("bird") == []


@pytest.mark.parametrize("stamp", [0, 1.25, "not-numeric", True, None])
def test_timestamp_type_narrowing_preserves_scalar_values(tmp_path, stamp):
    row = {"_step": 0, "_timestamp": stamp}
    job = create_import_job("bird", write_input(tmp_path, rows=[row]))
    result = run_import_job("bird", job["id"])
    assert result["status"] == "completed"
    assert stored() == [row]
    if isinstance(stamp, (int, float)) and not isinstance(stamp, bool):
        with db("bird") as conn:
            assert (
                conn.execute("SELECT timestamp FROM metrics").fetchone()[0]
                == datetime.fromtimestamp(stamp, timezone.utc).isoformat()
            )


def test_export_wandb_cli_base_url_fallback_on_empty_env(monkeypatch, tmp_path):
    from visml import cli

    out = str(tmp_path / "out.json")
    monkeypatch.delenv("WANDB_BASE_URL", raising=False)
    assert (
        cli.parser().parse_args(["export-wandb", "e/p/r", "--output", out]).base_url
        == "https://api.wandb.ai"
    )
    monkeypatch.setenv("WANDB_BASE_URL", "")
    assert (
        cli.parser().parse_args(["export-wandb", "e/p/r", "--output", out]).base_url
        == "https://api.wandb.ai"
    )
    monkeypatch.setenv("WANDB_BASE_URL", "http://127.0.0.1:8080")
    assert (
        cli.parser().parse_args(["export-wandb", "e/p/r", "--output", out]).base_url
        == "http://127.0.0.1:8080"
    )
