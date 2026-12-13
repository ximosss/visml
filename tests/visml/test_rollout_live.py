"""Local producer, disposable projections and paged live reader contracts."""

import json
from concurrent.futures import ThreadPoolExecutor

import pytest
from starlette.testclient import TestClient

import trackio
import visml
from visml import episodes, rollout_index, subscriptions, tables
from visml.app import API, create_app
from visml.storage import StaleWrite, db


@pytest.fixture
def producer():
    run = trackio.init(
        project="roll",
        id="actor",
        name="actor",
        settings=trackio.Settings(disable_git=True),
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    yield run
    run.finish()


def records(n):
    return [
        dict(step=1, sample_id=str(n), sample_index=i, scores={"quality": i})
        for i in range(8)
    ]


def test_atomic_batches_retry_and_fencing(producer, monkeypatch):
    def send(batch):
        return visml.log_episodes(batch, run=producer, strict=True)

    with ThreadPoolExecutor(4) as pool:
        results = list(pool.map(send, [records(i % 4) for i in range(8)]))
    assert results[:4] == results[4:]
    assert episodes.episode_count("roll") == 32
    with pytest.raises(episodes.Conflict):
        send(records(5) + [dict(records(0)[0], reward=1)])
    with pytest.raises(ValueError):
        send(records(5) + [dict(step=-1, sample_id="invalid")])
    with pytest.raises(ValueError):
        send(records(5) * 33)
    with monkeypatch.context() as m:
        m.setattr(producer, "_vis_writer_token", "expired")
        with pytest.raises(StaleWrite):
            send(records(6))
    assert episodes.episode_count("roll") == 32


def test_trackio_trace_list_and_detail(producer):
    producer.log(
        {
            "eval/dialog": trackio.Trace(
                messages=[
                    {"role": "user", "content": "question"},
                    {
                        "role": "assistant",
                        "tool_calls": [
                            {
                                "id": "a",
                                "function": {"name": "count", "arguments": "{}"},
                            }
                        ],
                    },
                    {"role": "tool", "tool_call_id": "a", "content": "42"},
                ],
                metadata={
                    "sample_id": 0,
                    "scores": {"exact": True},
                    "tokens": ["42"],
                    "streams": {"adv": [0.2]},
                },
                spans=[{"id": "s1", "name": "tool", "kind": "tool"}],
            )
        },
        step=7,
    )
    producer.flush()
    assert episodes.list_episodes("roll")["total"] == 0
    with TestClient(create_app(lock=False), base_url="http://localhost") as client:
        url = f"{API}/projects/roll/episodes"
        page = client.post(
            url + "/query", json={"include_native": True, "live": True}
        ).json()
        assert page["total"] == 1
        summary = page["items"][0]
        assert summary["source"] == "trackio"
        assert summary["sample_id"] == "0"
        assert summary["reward"] is None and summary["status"] == "unknown"
        assert "messages" not in summary and "tokens" not in summary
        detail = client.get(url + "/" + summary["id"]).json()
        assert detail["native"]["spans"][0]["id"] == "s1"
        assert detail["streams"] == {"adv": [0.2]}
        assert [e["type"] for e in detail["tool_events"]] == [
            "tool_call",
            "tool_result",
        ]
        assert detail["scores"]["exact"] is True
        assert episodes.episode_count("roll") == 1
        with pytest.raises(FileNotFoundError):
            episodes.get_episode("roll", summary["id"], run_id="other")


def append_table(step, n=3):
    with db("roll") as conn:
        data = {
            "samples": {
                "_type": "trackio.table",
                "_value": [{"prompt": f"row{i}", "score": i} for i in range(n)],
            }
        }
        conn.execute(
            "INSERT INTO metrics(run_id,run_name,timestamp,step,metrics) VALUES('actor','actor','2026-12-13',?,?)",
            (step, json.dumps(data)),
        )


@pytest.mark.parametrize("kind", ["traces", "samples"])
def test_query_snapshots_across_append_and_edit(producer, kind):
    def append(n):
        if kind == "traces":
            visml.log_episodes(records(n), run=producer, strict=True)
        else:
            append_table(n, 8)

    def query(**kw):
        fn = episodes.list_episodes if kind == "traces" else tables.query_tables
        return fn("roll", live=True, descending=True, **kw)

    append(1)
    first = query(limit=4)
    original = query()
    append(2)
    second = query(snapshot=first["snapshot"], limit=4, offset=4)
    assert second["total"] == 8
    assert first["items"] + second["items"] == original["items"]
    assert query()["total"] == 16
    with db("roll") as conn:
        assert not conn.execute(
            "SELECT 1 FROM sqlite_master WHERE name='vis_table_rows'"
        ).fetchone()
        if kind == "samples":
            conn.execute("DELETE FROM metrics WHERE step=1")
        else:
            conn.execute("DELETE FROM vis_episodes WHERE sample_id='1'")
    with pytest.raises(ValueError, match="snapshot expired"):
        query(snapshot=first["snapshot"])
    assert query()["total"] == 8


def test_independent_wakeups_and_readonly_fallback(producer, monkeypatch):
    def clocks():
        sections = subscriptions.state("roll")["sections"]
        return sections["episodes"], sections["samples"]

    initial = clocks()
    producer.log({"loss": 1.0}, step=1)
    producer.flush()
    assert initial == clocks()
    append_table(2)
    after_sample = clocks()
    assert after_sample[0] == initial[0] and after_sample[1] != initial[1]
    visml.log_episodes(records(2), run=producer, strict=True)
    after_trace = clocks()
    assert after_trace[0] != after_sample[0] and after_trace[1] == after_sample[1]

    def denied(*args, **kwargs):
        raise PermissionError("readonly")

    monkeypatch.setattr(rollout_index, "_path", denied)
    assert tables.table_catalog("roll", compact=True)[0]["count"] == 3
    assert tables.query_tables("roll", compact=True)["steps"] == []
    assert episodes.list_episodes("roll")["total"] == 8


def test_background_writer_freezes_and_drains(producer):
    rows = records(1)
    tokens = ["start"]
    rows[0]["tokens"] = tokens
    with visml.EpisodeWriter(run=producer, max_pending=1) as writer:
        ack = writer.submit(rows)
        tokens[0] = "changed"
        writer.submit(records(2))
        writer.flush()
        assert episodes.episode_count("roll") == 16
        assert episodes.get_episode("roll", ack.result()[0])["tokens"] == ["start"]
    with pytest.raises(ValueError, match="closed"):
        writer.submit(records(3))
    with pytest.raises(episodes.Conflict):
        with visml.EpisodeWriter(run=producer) as writer:
            writer.submit(records(3) + [dict(records(2)[0], reward=-1)])
    assert episodes.episode_count("roll") == 16
    assert producer.write_failures == 1


@pytest.mark.parametrize("descending", [True, False])
def test_dynamic_live_ranking_uses_only_tail_and_preserves_ties(producer, descending):
    def traces(**kw):
        return episodes.list_episodes(
            "roll", sort_by="scores.quality", descending=descending, limit=4, **kw
        )

    def samples(**kw):
        return tables.query_tables(
            "roll", sort_by="score", descending=descending, limit=4, **kw
        )

    visml.log_episodes(records(0), run=producer, strict=True)
    append_table(1, 8)
    traces(live=True)["items"][0]["scores"]["quality"] = "edited"
    samples(live=True)["items"][0]["cells"]["score"] = "edited"
    visml.log_episodes(records(1), run=producer, strict=True)
    append_table(2, 8)
    expected_traces = traces()
    expected_samples = samples()
    from unittest.mock import patch

    with (
        patch.object(
            episodes, "_summary_from_row", wraps=episodes._summary_from_row
        ) as read,
        patch.object(
            tables, "_table_row_field", wraps=tables._table_row_field
        ) as field,
    ):
        assert traces(live=True)["items"] == expected_traces["items"]
        assert samples(live=True)["items"] == expected_samples["items"]
        assert samples(live=True)["total"] == traces(live=True)["total"] == 16
        assert read.call_count == 8
        assert field.call_count == 16
    with db("roll") as conn:
        conn.execute("DELETE FROM metrics WHERE step=1")
        conn.execute("DELETE FROM vis_episodes WHERE sample_id='0'")
    for fn in [traces, samples]:
        assert fn(live=True)["items"] == fn()["items"]
        assert fn(live=True)["total"] == 8


def test_sample_paging_when_cache_directory_unavailable(producer, monkeypatch):
    def denied(*args, **kwargs):
        raise PermissionError

    monkeypatch.setattr(rollout_index, "_path", denied)
    append_table(1, 5)
    first = tables.query_tables("roll", live=True, limit=3)
    append_table(2, 2)
    original = tables.query_tables(
        "roll", live=True, snapshot=first["snapshot"], offset=3, limit=3
    )
    assert original["total"] == 5 and len(original["items"]) == 2
    assert tables.query_tables("roll", live=True)["total"] == 7


def test_lazy_conversation_search_and_incremental_index(producer):
    from visml import trace_index

    producer.log(
        {
            "dialog": trackio.Trace(
                messages=[{"role": "user", "content": "vision test"}]
            )
        },
        step=1,
    )
    producer.flush()
    visml.log_episode(
        run=producer,
        step=1,
        sample_id="m",
        messages=[dict(turn=0, role="user", content="World Model")],
        tokens=["secret-token"],
        strict=True,
    )
    assert episodes.list_episodes("roll", search="World")["total"] == 0
    with rollout_index.snapshot("roll", "traces", db, trace_index.populate) as index:
        assert not index.execute(
            "SELECT 1 FROM sqlite_master WHERE name='conversation_text'"
        ).fetchone()

    def search(query):
        return episodes.list_episodes(
            "roll", include_native=True, search_content=True, search=query
        )["total"]

    assert search("Vision TEST") == 1
    assert search("world model") == 1
    assert search("secret-token") == 0
    visml.log_episode(
        run=producer,
        step=2,
        sample_id="m",
        messages=[dict(turn=0, role="user", content="world model")],
        strict=True,
    )
    assert search("world model") == 2
    with db("roll") as conn:
        conn.execute("DELETE FROM vis_episodes WHERE step=1")
    assert search("world model") == 1


def test_compact_catalog_has_per_key_versions(producer):
    append_table(1)

    def versions():
        return {
            entry["key"]: entry["revision"]
            for entry in tables.table_catalog("roll", compact=True)
        }

    before = versions()
    producer.log({"eval/other": trackio.Table(data=[{"sample_id": "foo"}])}, step=2)
    producer.flush()
    after = versions()
    assert after["samples"] == before["samples"]
    append_table(3)
    changed = versions()
    assert after["eval/other"] == changed["eval/other"]
    assert after["samples"] != changed["samples"]


def test_explicit_episode_id_cannot_mask_native_trace(producer):
    producer.log(
        {"dialog": trackio.Trace(messages=[{"role": "user", "content": "hello"}])},
        step=1,
    )
    producer.flush()
    native_id = episodes.list_episodes("roll", include_native=True)["items"][0]["id"]
    visml.log_episode(
        run=producer, step=1, sample_id="own", episode_id=native_id, strict=True
    )
    rows = episodes.list_episodes("roll", include_native=True)["items"]
    assert len({row["id"] for row in rows}) == 2
    assert episodes.get_episode("roll", native_id)["sample_id"] == "own"
    other = next(row["id"] for row in rows if row["source"] == "trackio")
    assert episodes.get_episode("roll", other)["id"] == other


def test_shared_run_live_curves_use_series_v3_cache_and_preserve_producers():
    from unittest.mock import patch

    from visml import series_cache, tracking
    from visml.storage import data_root

    p = "shared-live-curves"
    r1 = trackio.init(
        project=p,
        id="rl-shared",
        name="rl-shared",
        settings=trackio.Settings(
            mode="shared",
            disable_git=True,
            x_disable_stats=True,
            x_label="actor-0",
            x_primary=True,
        ),
    )
    trackio.context_vars.current_run.set(None)
    r2 = trackio.init(
        project=p,
        id="rl-shared",
        name="rl-shared",
        resume="allow",
        settings=trackio.Settings(
            mode="shared",
            disable_git=True,
            x_disable_stats=True,
            x_label="actor-1",
            x_primary=False,
        ),
    )
    try:
        r1.log({"reward": 1.0, "kl": 0.05})
        r1.flush()
        r2.log({"reward": 3.0, "kl": 0.15})
        r2.flush()

        # First query populates series-v3 cache for the shared run (including producer_id).
        q1 = tracking.metric_query(p, ["rl-shared"], ["reward", "kl"], max_points=250)
        reward_s = next(s for s in q1["series"] if s["metric_key"] == "reward")
        assert reward_s["statistics"]["count"] == 2
        assert reward_s["statistics"]["mean"] == pytest.approx(2.0)
        assert len({pt["producer_id"] for pt in reward_s["points"]}) == 2
        with series_cache.connection(data_root()) as cache_conn:
            cached_keys = {
                row[0]
                for row in cache_conn.execute("SELECT metric_key FROM checkpoints")
            }
        assert {"reward", "kl"} <= cached_keys

        # Append a new point from actor-1 and assert incremental tail catch-up (0 full rescans).
        r2.log({"reward": 5.0, "kl": 0.25})
        r2.flush()
        with patch.object(
            tracking,
            "_extract_run_series_cache",
            side_effect=AssertionError("shared run should use incremental v3 cache"),
        ):
            q2 = tracking.metric_query(p, ["rl-shared"], ["reward"], max_points=250)
        s2 = q2["series"][0]
        assert s2["statistics"]["count"] == 3
        assert s2["statistics"]["mean"] == pytest.approx(3.0)
        assert all(pt.get("producer_id") for pt in s2["points"])
    finally:
        r1.finish()
        r2.finish()


def test_media_range_streaming_large_video_and_low_bandwidth_previews(producer):
    from PIL import Image

    from trackio.utils import canonical_project_name
    from visml.storage import data_root

    media_dir = data_root() / "media" / canonical_project_name("roll") / "videos"
    media_dir.mkdir(parents=True, exist_ok=True)

    # Create a >64 MiB sparse mp4 file to verify streaming without loading whole file into RAM.
    big_video = media_dir / "world_rollout.mp4"
    video_size = 70 * 1024 * 1024
    with big_video.open("wb") as handle:
        handle.write(b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom")
        handle.seek(video_size - 16)
        handle.write(b"END_OF_WORLD_VID")
    rel_video = f"{canonical_project_name('roll')}/videos/world_rollout.mp4"

    # Create a wide PNG to verify low-bandwidth WebP thumbnail generation.
    wide_img = media_dir / "frame.png"
    Image.new("RGB", (1280, 720), color=(40, 120, 200)).save(wide_img, format="PNG")
    rel_img = f"{canonical_project_name('roll')}/videos/frame.png"

    with TestClient(create_app(lock=False), base_url="http://localhost") as client:
        head = client.head(f"{API}/projects/roll/media", params={"path": rel_video})
        assert head.status_code == 200
        assert head.headers["accept-ranges"] == "bytes"
        assert int(head.headers["content-length"]) == video_size

        first_chunk = client.get(
            f"{API}/projects/roll/media",
            params={"path": rel_video},
            headers={"Range": "bytes=0-15"},
        )
        assert first_chunk.status_code == 206
        assert first_chunk.headers["content-range"] == f"bytes 0-15/{video_size}"
        assert first_chunk.content == b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00"

        tail_chunk = client.get(
            f"{API}/projects/roll/media",
            params={"path": rel_video},
            headers={"Range": "bytes=-16"},
        )
        assert tail_chunk.status_code == 206
        assert tail_chunk.content == b"END_OF_WORLD_VID"

        bad_range = client.get(
            f"{API}/projects/roll/media",
            params={"path": rel_video},
            headers={"Range": f"bytes={video_size + 100}-"},
        )
        assert bad_range.status_code == 416
        assert bad_range.headers["content-range"] == f"bytes */{video_size}"

        # Poster request on non-decodable sparse video degrades cleanly (204) without 500.
        poster = client.get(
            f"{API}/projects/roll/media",
            params={"path": rel_video, "preview": "poster"},
        )
        assert poster.status_code in (200, 204)

        # Low-bandwidth image thumbnail downscales to requested max_width.
        thumb = client.get(
            f"{API}/projects/roll/media",
            params={"path": rel_img, "max_width": "320"},
        )
        assert thumb.status_code == 200
        assert thumb.headers["content-type"] == "image/webp"
        assert len(thumb.content) < wide_img.stat().st_size


def test_episode_writer_durable_spool_recovers_after_crash_and_quarantines_stale(
    producer, monkeypatch
):
    from visml.storage import data_root

    # Simulate transient DB outage during background commit (or process crash before commit).
    def failing_commit(*args, **kwargs):
        raise RuntimeError("simulated crash before SQLite commit")

    with monkeypatch.context() as m:
        m.setattr(episodes, "commit_episodes", failing_commit)
        writer = visml.EpisodeWriter(run=producer, max_pending=2, durable=True)
        fut = writer.submit(
            [dict(step=5, sample_id="s-crash", sample_index=0, reward=0.75)]
        )
        with pytest.raises(RuntimeError):
            fut.result()
        with pytest.raises(RuntimeError):
            writer.close()

    # The spooled batch must still exist on disk and replay idempotently once DB is back.
    spool_files = list(episodes.episode_spool_dir(data_root()).glob("*.epbatch"))
    assert len(spool_files) == 1

    report = visml.replay_episode_spool(data_root())
    assert report == {"replayed_batches": 1, "replayed_episodes": 1, "quarantined": 0}
    assert episodes.episode_count("roll") == 1
    assert not list(episodes.episode_spool_dir(data_root()).glob("*.epbatch"))

    # A spooled batch carrying an expired writer token must be quarantined without polluting DB.
    stale_batch = episodes.prepare_episodes(
        producer.id,
        [dict(step=6, sample_id="s-stale", sample_index=0)],
        summaries_only=True,
    )
    episodes.write_episode_spool(
        "roll",
        producer.id,
        stale_batch,
        writer_token="expired-token",
        data_dir=data_root(),
    )
    q_report = visml.replay_episode_spool(data_root())
    assert q_report == {"replayed_batches": 0, "replayed_episodes": 0, "quarantined": 1}
    assert episodes.episode_count("roll") == 1
    assert (
        len(
            list(
                (episodes.episode_spool_dir(data_root()) / "quarantine").glob(
                    "*.epbatch"
                )
            )
        )
        == 1
    )


def test_long_context_rl_opd_packed_streams_roundtrip_and_idempotent():
    p = "long-ctx-opd"
    run = trackio.init(
        project=p,
        id="opd-actor",
        name="opd-actor",
        settings=trackio.Settings(disable_git=True),
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    try:
        # 32,768 tokens x 6 float64 streams (OPD/GRPO: logp, old_logp, ref_logp, teacher_logp, kl, advantage).
        # Raw JSON would be ~7+ MiB (> old 2 MB cap); packed streams keep storage compact and lossless.
        n = 32_768
        tokens = [" tok"] * n
        streams = {
            "logp": [-0.5 - (i % 17) * 0.01 for i in range(n)],
            "old_logp": [-0.51 - (i % 17) * 0.01 for i in range(n)],
            "ref_logp": [-0.52 - (i % 13) * 0.01 for i in range(n)],
            "teacher_logp": [-0.48 - (i % 11) * 0.01 for i in range(n)],
            "kl": [(i % 7) * 0.002 for i in range(n)],
            "advantage": [0.25 if i % 2 == 0 else -0.25 for i in range(n)],
        }
        rec = dict(
            step=1,
            sample_id="math-long-cot-1",
            sampling_group="grpo-g0",
            sample_index=0,
            reward=1.0,
            scores={"exact": True},
            tokens=tokens,
            streams=streams,
        )
        saved = visml.log_episode(run=run, strict=True, **rec)
        # Exact idempotent retry succeeds with packed representation.
        retry = visml.log_episode(run=run, strict=True, **rec)
        assert saved["id"] == retry["id"]

        with db(p, readonly=True) as conn:
            raw_len = conn.execute(
                "SELECT length(payload) FROM vis_episodes WHERE id=?", (saved["id"],)
            ).fetchone()[0]
        # Packed payload is vastly smaller than ~7+ MB raw JSON floats.
        assert raw_len < 1_500_000

        detail = episodes.get_episode(p, saved["id"])
        assert detail["num_tokens"] == n
        assert len(detail["tokens"]) == n
        assert detail["streams"]["teacher_logp"][:5] == streams["teacher_logp"][:5]
        assert detail["streams"]["advantage"][-5:] == streams["advantage"][-5:]
        assert detail["scores"] == {"exact": True}
        # Index / list query still extracts scores cleanly without unpacking streams.
        listing = episodes.list_episodes(p)
        assert listing["total"] == 1
        assert listing["items"][0]["scores"] == {"exact": True}

        # Over-HTTP detail uses generic JSON gzip compression without breaking Range media.
        with TestClient(create_app(lock=False), base_url="http://localhost") as client:
            resp = client.get(
                f"{API}/projects/{p}/episodes/{saved['id']}",
                headers={"Accept-Encoding": "gzip"},
            )
            assert resp.status_code == 200
            assert resp.headers.get("content-encoding") == "gzip"
            assert resp.headers.get("vary") == "Accept-Encoding"
            assert resp.json()["num_tokens"] == n

            # Explicit gzip;q=0 must NOT receive gzip-compressed payload.
            refused = client.get(
                f"{API}/projects/{p}/episodes/{saved['id']}",
                headers={"Accept-Encoding": "gzip;q=0, identity"},
            )
            assert refused.status_code == 200
            assert "content-encoding" not in refused.headers
            assert refused.json()["num_tokens"] == n
    finally:
        run.finish()


def test_producer_existence_lookup_uses_covering_index_not_table_scan(producer):
    with db("roll", readonly=True) as conn:
        plan = " ".join(
            row[3]
            for row in conn.execute(
                "EXPLAIN QUERY PLAN SELECT 1 FROM vis_metric_producers WHERE run_id=? LIMIT 1",
                (producer.id,),
            )
        )
    assert "idx_vis_metric_producers_run" in plan
    assert "SCAN" not in plan


def test_cross_format_episode_retry_is_idempotent_and_detects_mutation(producer):
    n = 512
    tokens = ["t"] * n
    streams = {"adv": [float(i) * 0.1 for i in range(n)]}
    rec = dict(
        step=2,
        sample_id="legacy-fmt",
        sampling_group="g0",
        sample_index=0,
        reward=0.5,
        scores={"exact": True},
        tokens=tokens,
        streams=streams,
    )
    # Seed a legacy pre-upgrade unpacked JSON payload directly into vis_episodes.
    payload, _packed_encoded, identity = episodes._prepare_episode(producer.id, **rec)
    legacy_encoded = episodes.dumps(payload)
    assert "_packed_streams" not in legacy_encoded
    with db("roll") as conn:
        episodes.ensure_schema(conn)
        conn.execute(
            """INSERT INTO vis_episodes
            (id,run_id,step,split,sample_id,sampling_group,sample_index,identity,
             reward,reward_components,status,num_turns,num_tokens,payload,created_at)
            VALUES(:id,:run_id,:step,:split,:sample_id,:sampling_group,:sample_index,:identity,
              :reward,:components,:status,:num_turns,:num_tokens,:encoded,:created_at)""",
            dict(
                payload,
                identity=identity,
                components=episodes.dumps(payload["reward_components"]),
                encoded=legacy_encoded,
                created_at=1.0,
            ),
        )

    # Retrying the exact same episode under the new packed encoder must succeed idempotently.
    retried = visml.log_episode(run=producer, strict=True, **rec)
    assert retried["id"] == payload["id"]

    # Mutating even a single numeric stream value must still raise Conflict.
    mutated = dict(rec, streams={"adv": [999.0] + streams["adv"][1:]})
    with pytest.raises(episodes.Conflict):
        visml.log_episode(run=producer, strict=True, **mutated)

    # Type changes like True vs 1.0 in scores must NOT pass Python dict equality.
    type_changed = dict(rec, scores={"exact": 1.0})
    with pytest.raises(episodes.Conflict):
        visml.log_episode(run=producer, strict=True, **type_changed)


def test_move_run_refuses_pending_episode_spool_but_allows_quarantined():
    from visml import run_moves
    from visml.storage import data_root

    r_src = trackio.init(
        project="mv-src",
        id="run-mv",
        name="run-mv",
        settings=trackio.Settings(disable_git=True),
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    r_src.log({"loss": 1.0}, step=0)
    r_src.finish()

    r_dst = trackio.init(
        project="mv-dst",
        id="other-run",
        name="other-run",
        settings=trackio.Settings(disable_git=True),
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    r_dst.log({"loss": 2.0}, step=0)
    r_dst.finish()

    batch = episodes.prepare_episodes(
        "run-mv",
        [dict(step=1, sample_id="pending-ep", sample_index=0)],
        summaries_only=True,
    )
    spool_path = episodes.write_episode_spool(
        "mv-src", "run-mv", batch, writer_token="", data_dir=data_root()
    )
    with pytest.raises(run_moves.RunMoveError, match="episode spool"):
        run_moves.move_run("mv-src", "run-mv", "mv-dst", offline=True)

    # Once moved to quarantine (not pending), move_run proceeds cleanly.
    episodes.quarantine_episode_spool(spool_path)
    report = run_moves.move_run("mv-src", "run-mv", "mv-dst", offline=True)
    assert report["run_id"] == "run-mv"
