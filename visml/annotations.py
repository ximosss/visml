"""Persistent human metric comments and conservative, read-only note verification.

Integration contract (all values are JSON-compatible):
* ensure_schema(conn): idempotent, transaction-preserving; migration owner may call it.
* create_comment(project, page_id, target, body, author='human') -> comment.
  Targets are explicit run_metric point/range addresses belonging to the page.
* get_comment / list_comments / update_comment / delete_comment: project-local CRUD;
  updates/deletes require expected_revision, raise notes.Conflict on stale CAS.
* comments_projection(project, page_id, limit=100): bounded detached list suitable
  for embedding in the NEXT frozen context; never mutates an existing snapshot.
* verify_note(project, path, requests=None): {path, note_hash, results}; reads the
  real note, never writes. None extracts numeric inline Markdown links; a supplied
  list uses {address, expected, statistic?}. Each result has status, actual,
  revision (run revision from the SAME SQLite read snapshot), and reason.
* verify_reference(project, address, expected, statistic=None): one result.

No prose-number extraction, unit conversion, causal inference, or note rewriting.
Range bounds are inclusive; explicit mean is arithmetic, observation-weighted
(not step-weighted); count counts finite numeric observations. final means last
recorded observation. Point/final with duplicate step records is unverifiable.
Only single-run addresses are verifiable: aggregate run choice is never guessed.
Markdown support is deliberately limited to inline links outside code; unsupported
Markdown forms are not treated as numerical claims. Resource limits fail closed.
"""

from __future__ import annotations

import json
import math
import re
import time

from visml.address import parse
from visml.notes import Conflict, list_notes, read_note, safe_path
from visml.storage import db, uid

MAX_BODY = 20_000
MAX_REQUESTS = 200
MAX_RECORDS = 10_000
STATISTICS = {"mean", "min", "max", "count", "sum"}
_NUMBER = re.compile(r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?\Z")
_LINK = re.compile(
    r'(?<!!)\[([^\[\]\n]+)\]\(<?(vis://[^\s<>\)]+)>?(?:\s+"([^"\n]*)")?\)'
)


def ensure_schema(conn):
    """Do not use executescript: callers retain ownership of their transaction."""
    conn.execute("""CREATE TABLE IF NOT EXISTS vis_comments(
        id TEXT PRIMARY KEY, page_id TEXT NOT NULL, target TEXT NOT NULL,
        body TEXT NOT NULL, author TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
        created_at REAL NOT NULL, updated_at REAL NOT NULL)""")
    conn.execute(
        "CREATE INDEX IF NOT EXISTS vis_comments_page ON vis_comments(page_id,created_at,id)"
    )


def _limit(limit):
    if type(limit) is not int or not 1 <= limit <= 200:
        raise ValueError("limit must be 1..200")


def _body(body):
    if not isinstance(body, str) or not body.strip() or len(body) > MAX_BODY:
        raise ValueError(f"body must contain 1..{MAX_BODY} characters")


def _page(conn, page_id):
    row = conn.execute("SELECT * FROM vis_pages WHERE id=?", (page_id,)).fetchone()
    if not row or row["status"] == "deleted":
        raise FileNotFoundError("Page not found")
    return row


def _target(conn, project, page_id, target):
    page = _page(conn, page_id)
    ref = parse(target)
    selector = ref["selector"]
    if (
        ref["project"] != project
        or ref["kind"] != "run_metric"
        or not selector
        or not selector[0].isdigit()
        or ref["metric_key"] != page["metric_key"]
        or ref["id"] not in json.loads(page["runs"])
    ):
        raise ValueError("Comment requires a page-owned run metric point/range")
    if not conn.execute(
        "SELECT 1 FROM configs WHERE run_id=? UNION SELECT 1 FROM metrics WHERE run_id=?",
        (ref["id"], ref["id"]),
    ).fetchone():
        raise FileNotFoundError("Run not found")
    bounds = [int(s) for s in selector.split("..")]
    path = "$." + json.dumps(ref["metric_key"], ensure_ascii=False)
    if not conn.execute(
        "SELECT 1 FROM metrics WHERE run_id=? AND step BETWEEN ? AND ? "
        "AND json_type(metrics,?) IS NOT NULL LIMIT 1",
        (ref["id"], bounds[0], bounds[-1], path),
    ).fetchone():
        raise FileNotFoundError("No observations for comment target")


def create_comment(project, page_id, target, body, author="human"):
    _body(body)
    if not isinstance(author, str) or not author.strip() or len(author) > 200:
        raise ValueError("author must contain 1..200 characters")
    with db(project) as conn:
        ensure_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        _target(conn, project, page_id, target)
        identity, now = uid("comment"), time.time()
        conn.execute(
            "INSERT INTO vis_comments VALUES(?,?,?,?,?,1,?,?)",
            (identity, page_id, target, body, author, now, now),
        )
        return dict(
            conn.execute(
                "SELECT * FROM vis_comments WHERE id=?", (identity,)
            ).fetchone()
        )


def _comment(conn, identity):
    row = conn.execute("SELECT * FROM vis_comments WHERE id=?", (identity,)).fetchone()
    if not row:
        raise FileNotFoundError("Comment not found")
    return dict(row)


def get_comment(project, identity):
    with db(project) as conn:
        ensure_schema(conn)
        return _comment(conn, identity)


def list_comments(project, page_id, limit=100, offset=0):
    _limit(limit)
    if type(offset) is not int or not 0 <= offset <= 100_000:
        raise ValueError("offset must be 0..100000")
    with db(project) as conn:
        ensure_schema(conn)
        _page(conn, page_id)
        return [
            dict(row)
            for row in conn.execute(
                "SELECT * FROM vis_comments WHERE page_id=? ORDER BY created_at,id LIMIT ? OFFSET ?",
                (page_id, limit, offset),
            )
        ]


def comments_projection(project, page_id, limit=100):
    return list_comments(project, page_id, limit=limit)


def _cas(conn, identity, expected_revision):
    if type(expected_revision) is not int or expected_revision < 1:
        raise ValueError("expected_revision must be a positive integer")
    row = _comment(conn, identity)
    if row["revision"] != expected_revision:
        raise Conflict("Comment revision changed")
    return row


def update_comment(project, identity, expected_revision, body):
    _body(body)
    with db(project) as conn:
        ensure_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        row = _cas(conn, identity, expected_revision)
        _target(conn, project, row["page_id"], row["target"])
        conn.execute(
            "UPDATE vis_comments SET body=?,revision=revision+1,updated_at=? WHERE id=? AND revision=?",
            (body, time.time(), identity, expected_revision),
        )
        return _comment(conn, identity)


def delete_comment(project, identity, expected_revision):
    """Hard delete with CAS; returns the deleted comment for caller audit/UI."""
    with db(project) as conn:
        ensure_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        row = _cas(conn, identity, expected_revision)
        conn.execute(
            "DELETE FROM vis_comments WHERE id=? AND revision=?",
            (identity, expected_revision),
        )
        return row


def _number(value):
    if isinstance(value, str) and _NUMBER.fullmatch(value.strip()):
        value = float(value.strip())
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(
            "expected must be a plain finite number (no units or percentages)"
        )
    try:
        finite = math.isfinite(value)
    except OverflowError:
        finite = False
    if not finite:
        raise ValueError("expected must be finite")
    return value


def verify_reference(project, address, expected, statistic=None):
    """Exact numeric comparison, no implicit rounding/tolerance. Never throws for dead references."""
    result = {
        "address": address,
        "expected": expected,
        "statistic": statistic,
        "status": "unverifiable",
        "actual": None,
        "revision": None,
        "reason": None,
    }
    try:
        try:
            expected = _number(expected)
        except ValueError:
            result["expected"] = None
            raise
        result["expected"] = expected
        ref = parse(address)
        if ref["project"] != project or ref["kind"] != "run_metric":
            raise ValueError("Require a single-run metric address in this project")
        selector = ref["selector"]
        if not selector:
            raise ValueError("Explicit point/final/min/max or range selector required")
        is_range = ".." in selector
        if is_range and (not isinstance(statistic, str) or statistic not in STATISTICS):
            raise ValueError(
                "Range requires explicit statistic: mean/min/max/count/sum; never assume mean"
            )
        if not is_range and statistic is not None:
            raise ValueError("statistic is only supported for range selectors")
        with db(project) as conn:
            conn.execute("BEGIN")
            rev = conn.execute(
                "SELECT revision FROM vis_data_revisions WHERE run_id=?", (ref["id"],)
            ).fetchone()
            result["revision"] = {ref["id"]: rev[0] if rev else 0}
            path = "$." + json.dumps(ref["metric_key"], ensure_ascii=False)
            bounds = (
                [int(s) for s in selector.split("..")]
                if selector[0].isdigit()
                else None
            )
            rows = conn.execute(
                "SELECT id,step,json_extract(metrics,?) AS value,json_type(metrics,?) AS kind "
                "FROM metrics WHERE run_id=? AND json_type(metrics,?) IS NOT NULL"
                + (" AND step BETWEEN ? AND ?" if bounds else "")
                + " ORDER BY id LIMIT ?",
                (
                    path,
                    path,
                    ref["id"],
                    path,
                    *((bounds[0], bounds[-1]) if bounds else ()),
                    MAX_RECORDS + 1,
                ),
            ).fetchall()
            if len(rows) > MAX_RECORDS:
                raise ValueError(
                    f"Observation limit exceeded ({MAX_RECORDS}); narrow the range"
                )
            if not rows:
                raise ValueError("Dead reference: no recorded observations")
            if selector == "final":
                final = rows[-1]
                if sum(row["step"] == final["step"] for row in rows) != 1:
                    raise ValueError(
                        "Ambiguous final step: multiple recorded observations"
                    )
                rows = [final]
            elif not is_range and selector[0].isdigit() and len(rows) != 1:
                raise ValueError(
                    "Ambiguous point: multiple observations at the same step"
                )
            if any(
                row["kind"] not in ("integer", "real")
                or not math.isfinite(row["value"])
                for row in rows
            ):
                raise ValueError(
                    "Selection contains nonnumeric or nonfinite observations"
                )
            values = [row["value"] for row in rows]
            operation = statistic if is_range else selector
            if operation in ("min", "max"):
                actual = min(values) if operation == "min" else max(values)
            elif operation == "count":
                actual = len(values)
            elif operation in ("sum", "mean"):
                actual = math.fsum(values)
                if operation == "mean":
                    actual /= len(values)
            else:
                actual = values[0]
            if not math.isfinite(actual):
                raise ValueError("Statistic is nonfinite")
            result.update(
                actual=actual,
                status="verified" if actual == expected else "mismatch",
                reason="Exact numeric match"
                if actual == expected
                else "Linked number differs from recorded value",
            )
    except (ValueError, FileNotFoundError, OverflowError) as exc:
        result["reason"] = str(exc)
    return result


def _requests(body):
    # Mask fenced and inline code before scanning, retaining offsets into the body.
    lines, fence = [], None
    for line in body.splitlines(keepends=True):
        marker = re.match(r"^ {0,3}(`{3,}|~{3,})", line)
        if fence:
            lines.append(" " * len(line))
            if marker and marker[1][0] == fence[0] and len(marker[1]) >= len(fence):
                fence = None
        elif marker:
            fence = marker[1]
            lines.append(" " * len(line))
        elif line.startswith(("    ", "\t")):
            lines.append(" " * len(line))
        else:
            lines.append(line)
    masked = "".join(lines)
    masked = re.sub(r"<!--.*?(?:-->|\Z)", lambda m: " " * len(m[0]), masked, flags=re.S)
    masked = re.sub(r"(`+).*?\1", lambda m: " " * len(m[0]), masked, flags=re.S)
    requests = []
    for match in _LINK.finditer(masked):
        # Escaped opening brackets are literal text, not Markdown links.
        pos = match.start() - 1
        while pos >= 0 and masked[pos] == "\\":
            pos -= 1
        if (match.start() - 1 - pos) % 2:
            continue
        try:
            expected = _number(match[1])
        except ValueError:
            continue
        title = match[3] or ""
        stat = re.fullmatch(r"statistic='(mean|min|max|count|sum)'", title.strip())
        requests.append(
            {
                "address": match[2],
                "expected": expected,
                "statistic": stat[1] if stat else None,
                "span": [match.start(), match.end()],
            }
        )
        if len(requests) > MAX_REQUESTS:
            raise ValueError(f"At most {MAX_REQUESTS} verification requests")
    return requests


def verify_note(project, path, requests=None):
    """Return per-claim results plus authoritative note hash; no persistence or writes."""
    safe_path(path)
    if path not in {item["path"] for item in list_notes(project)}:
        raise FileNotFoundError("Note is not visible in this project")
    note = read_note(path)
    if note["parse_error"]:
        raise ValueError("Cannot verify note with invalid frontmatter")
    if requests is None:
        requests = _requests(note["body"])
    if not isinstance(requests, list) or len(requests) > MAX_REQUESTS:
        raise ValueError(f"At most {MAX_REQUESTS} verification requests")
    results = []
    for request in requests:
        if (
            not isinstance(request, dict)
            or not {"address", "expected"} <= request.keys()
        ):
            raise ValueError("Each request requires address and expected")
        result = verify_reference(
            project, request["address"], request["expected"], request.get("statistic")
        )
        if "span" in request:
            result["span"] = request["span"]
        results.append(result)
    return {"path": path, "note_hash": note["hash"], "results": results}
