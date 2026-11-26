"""Conservative, frozen-only numeric citations and reviewed answer-note proposals.

Bindings are a list of dictionaries: exactly one of ``span: [start, end]``
(Python character offsets into the original text) or ``ordinal: int`` (zero-based
non-excluded numeric token), followed by candidate selectors ``run_id``,
``metric_key``, ``statistic`` (point/min/max/mean/count), ``record_id``, ``address`` or
``receipt_address``. Optional snapshot_id must equal the supplied snapshot.
Selectors must identify exactly one frozen receipt AND its exact decimal value.
Bindings are NOT an index-to-selector dictionary. ``report['tokens'][i]['ordinal']``
is the binding ordinal (excluded tokens do not count); ``span`` is [start, end),
including signs, exponent and percent sign, in the ORIGINAL unrendered text.
For answers, that text is the ordered concatenation of persisted text chunks.
For analyses, preview first to obtain spans/ordinals in the generated body.
All selectors are conjunctive; omitted fields are wildcards, never defaults.
``address`` is the candidate metric address, NOT the context link destination;
``receipt_address`` is 'main' or the exact frozen reference address. A repeated
point generally needs record_id; a repeated source also needs receipt_address.
Invalid/duplicate positions or wrong snapshot raise ValueError. A well-formed
selector with missing, mismatching or ambiguous evidence returns an incomplete
report, not a guessed citation.

``count`` uses only exact frozen statistics.count, never sampled point length.
Statistic metric URLs preserve integer step query ranges via @a..b; non-step or
fractional ranges live exclusively in the context/query receipt. Dynamic
final/min/max references offer point receipts only: their statistics may describe
the pre-selector population, so this helper does not guess that population.
Numeric links locate live metric data, accompanied by frozen context links and
statistic titles. Current annotations verification is not historical verification.

Save helpers always return an envelope: saved=True means proposal contains a
pending review proposal, NOT an applied note; saved=False means proposal=None
(preview or blocked incomplete report). ``complete`` describes numeric coverage,
independently of ``saved``. Explicit unverified saves require BOTH
allow_unverified=True and require_complete=False and persist a warning.

Auto-citation requires a literal metric key on the same line, as well as a unique
value receipt. A bare number has no inferred metric semantics. Percentages are
scaled by 100; rounding/tolerances and derived arithmetic are deliberately not
supported. Code, URLs/link destinations, ISO dates, versions, identifiers,
list numbering are excluded and reported, not bound. Numeric existing
link labels are reverified (their destination is not authority).
"""

from __future__ import annotations

import json
import re
from decimal import Decimal, InvalidOperation
from typing import Any, Literal, Mapping, TypedDict

from visml import notes, research
from visml.address import metric_address
from visml.storage import db


class Binding(TypedDict, total=False):
    """One token position plus conjunctive frozen receipt selectors (see module)."""

    span: list[int]
    ordinal: int
    snapshot_id: str
    run_id: str
    metric_key: str
    statistic: Literal["point", "min", "max", "mean", "count"]
    record_id: int | str
    address: str
    receipt_address: str


JsonObject = dict[str, Any]

MAX_TEXT = 200_000
MAX_TOKENS = 2000
MAX_CANDIDATES = 50_000
NUMBER = re.compile(
    r"(?<![\w.])[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?%?(?![\w.])"
)
EXCLUSIONS = [
    ("code", re.compile(r"```[\s\S]*?(?:```|\Z)|~~~[\s\S]*?(?:~~~|\Z)|`[^`\n]*`")),
    ("link_destination", re.compile(r"\]\([^\n)]*\)")),
    ("url", re.compile(r"(?:https?|vis)://[^\s<>]+")),
    ("date", re.compile(r"\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b")),
    ("version", re.compile(r"\bv?\d+\.\d+\.\d+(?:[-\w.]*)")),
    ("identifier", re.compile(r"\b[A-Za-z_]\w*\d\w*\b|\b[A-Za-z_][\w/]*[/@][\w/@.]+")),
    ("list_marker", re.compile(r"(?m)^\s*\d+[.)](?=\s)")),
]
SELECTORS = {
    "run_id",
    "metric_key",
    "statistic",
    "record_id",
    "address",
    "receipt_address",
}


def _decimal(value: Any) -> Decimal | None:
    if isinstance(value, bool):
        return None
    try:
        if len(str(value)) > 256:
            return None
        number = Decimal(str(value))
        return number if number.is_finite() and abs(number.adjusted()) <= 1000 else None
    except (InvalidOperation, ValueError):
        return None


def _tokens(text: str) -> tuple[list[JsonObject], list[JsonObject]]:
    excluded_ranges = [
        (m.start(), m.end(), kind)
        for kind, regex in EXCLUSIONS
        for m in regex.finditer(text)
    ]
    tokens: list[JsonObject] = []
    excluded: list[JsonObject] = []
    for match in NUMBER.finditer(text):
        item = {"span": [match.start(), match.end()], "text": match.group()}
        kind = next(
            (kind for a, b, kind in excluded_ranges if a <= match.start() < b), None
        )
        if kind:
            excluded.append({**item, "reason": kind})
        else:
            tokens.append({**item, "ordinal": len(tokens)})
        if len(tokens) + len(excluded) > MAX_TOKENS:
            raise ValueError("Too many numeric tokens")
    return tokens, excluded


def _candidates(project: str, snapshot_id: str, frozen: JsonObject) -> list[JsonObject]:
    data = frozen.get("data") or {}
    view = frozen.get("view") or {}
    sources: list[tuple[JsonObject, JsonObject, str]] = [
        (
            data,
            {
                "x_axis": data.get("x_axis"),
                "producer_ids": data.get("producer_ids"),
                "range": view.get("selection") or view.get("range"),
            },
            "main",
        )
    ]
    for ref in frozen.get("references", []):
        if ref.get("project") != project or ref.get("kind") not in (
            "metric",
            "run_metric",
            "group_metric",
        ):
            continue
        selector = ref.get("selector")
        bounds = (
            list(map(int, selector.split("..")))
            if selector and selector[0].isdigit()
            else None
        )
        if bounds and len(bounds) == 1:
            bounds *= 2
        sources.append(
            (
                ref["data"],
                {
                    "x_axis": ref["data"].get("x_axis"),
                    "range": bounds,
                    "selector": selector,
                },
                ref["address"],
            )
        )
    result: list[JsonObject] = []
    for source, query, receipt_address in sources:
        for series in source.get("series", []):
            rid, key = series["run_id"], series["metric_key"]
            common = {
                "snapshot_id": snapshot_id,
                "context_address": f"vis://{project}/context/{snapshot_id}",
                "run_id": rid,
                "metric_key": key,
                "query": query,
                "receipt_address": receipt_address,
                "revision": series.get("revision"),
            }
            for point in series.get("points", []):
                if _decimal(point.get("y")) is not None:
                    result.append(
                        {
                            **common,
                            "statistic": "point",
                            "record_id": point.get("record_id"),
                            "step": point.get("step"),
                            "x": point.get("x"),
                            "value": point["y"],
                            "address": metric_address(
                                project, key, run_id=rid, selector=str(point["step"])
                            ),
                        }
                    )
            if query.get("selector") not in ("final", "min", "max"):
                bounds_ = query.get("range")
                range_selector = None
                if (
                    query.get("x_axis") == "step"
                    and isinstance(bounds_, (list, tuple))
                    and len(bounds_) == 2
                ):
                    limits = [_decimal(v) for v in bounds_]
                    if all(
                        v is not None and v >= 0 and v == v.to_integral_value()
                        for v in limits
                    ):
                        lower, upper = limits
                        assert lower is not None and upper is not None
                        if lower <= upper:
                            range_selector = f"{int(lower)}..{int(upper)}"
                for stat in ("min", "max", "mean", "count"):
                    # count is the frozen exact statistic, never len(sampled points).
                    value = series.get("statistics", {}).get(stat)
                    number = _decimal(value)
                    if number is not None and (
                        stat != "count"
                        or (number >= 0 and number == number.to_integral_value())
                    ):
                        result.append(
                            {
                                **common,
                                "statistic": stat,
                                "value": value,
                                "address": metric_address(
                                    project, key, run_id=rid, selector=range_selector
                                ),
                            }
                        )
            if len(result) > MAX_CANDIDATES:
                raise ValueError("Frozen evidence exceeds candidate budget")
    # Repeated identical receipts are not distinct sources; different query/statistic/record is.
    return list({json.dumps(c, sort_keys=True): c for c in result}.values())


def _metric_claim(text: str, start: int, key: str) -> bool:
    # Only an explicit preceding label and a numeric enumeration, not a metric
    # name elsewhere in a sentence ("3 volunteers discussed score ...").
    prefix = text[text.rfind("\n", 0, start) + 1 : start]
    labels = list(re.finditer(r"(?<![\w/])" + re.escape(key) + r"(?![\w/])", prefix))
    if not labels:
        return False
    tail = NUMBER.sub("", prefix[labels[-1].end() :])
    tail = re.sub(r"\b(?:and|then)\b|和|与", "", tail)
    return not re.search(r"[^\s:,，：、\[\]()%-]", tail)


def _select(
    candidates: list[JsonObject], selector: Mapping[str, Any]
) -> list[JsonObject]:
    return [
        c
        for c in candidates
        if all(c.get(k) == v for k, v in selector.items() if k in SELECTORS)
    ]


def cite_text(
    project: str,
    snapshot_id: str,
    text: str,
    *,
    bindings: list[Binding] | None = None,
    evidence: list[JsonObject] | None = None,
) -> JsonObject:
    """Return {text, complete, report}; never save or consult current metric data.

    ``evidence`` may contain existing analysis evidence; every item is independently
    rechecked against this snapshot before use. It never creates a new authority.
    """
    if not isinstance(text, str) or len(text.encode()) > MAX_TEXT:
        raise ValueError("Expected text of at most 200 KB")
    frozen = research.snapshot(project, snapshot_id)["payload"]
    candidates = _candidates(project, snapshot_id, frozen)
    tokens, excluded = _tokens(text)
    if bindings is None:
        bindings = []
    if not isinstance(bindings, list) or len(bindings) > MAX_TOKENS:
        raise ValueError("Bindings must be a bounded list")
    bound: dict[int, Binding] = {}
    for binding in bindings:
        if not isinstance(binding, dict) or set(binding) - SELECTORS - {
            "span",
            "ordinal",
            "snapshot_id",
        }:
            raise ValueError("Unsupported binding fields")
        if binding.get("snapshot_id", snapshot_id) != snapshot_id:
            raise ValueError("Binding belongs to another snapshot")
        for field in SELECTORS & binding.keys():
            field_value = binding.get(field)
            if field == "record_id":
                if (
                    type(field_value) not in (int, str)
                    or field_value == ""
                    or len(str(field_value)) > 4096
                ):
                    raise ValueError(
                        "Binding record_id must be an integer or nonempty string"
                    )
            elif (
                not isinstance(field_value, str)
                or not field_value
                or len(field_value) > 4096
            ):
                raise ValueError("Binding selectors must be nonempty bounded strings")
        if "statistic" in binding and binding["statistic"] not in (
            "point",
            "min",
            "max",
            "mean",
            "count",
        ):
            raise ValueError("Unsupported binding statistic")
        if ("span" in binding) == ("ordinal" in binding) or not (
            set(binding) & SELECTORS
        ):
            raise ValueError("Binding requires one span/ordinal and source selectors")
        ordinal: int | None
        if "ordinal" in binding:
            ordinal = binding["ordinal"]
            if type(ordinal) is not int or not 0 <= ordinal < len(tokens):
                raise ValueError("Invalid binding ordinal")
        else:
            span = binding["span"]
            if (
                not isinstance(span, list)
                or len(span) != 2
                or any(type(v) is not int for v in span)
            ):
                raise ValueError("Invalid binding span")
            ordinal = next((t["ordinal"] for t in tokens if t["span"] == span), None)
            if ordinal is None:
                raise ValueError(
                    "Binding span must exactly cover a non-excluded numeric token"
                )
        if ordinal in bound:
            raise ValueError("Duplicate binding")
        bound[ordinal] = binding
    verified_evidence: list[JsonObject] = []
    for item in evidence or []:
        if not isinstance(item, dict):
            raise ValueError("Invalid analysis evidence")
        selector = {**item, "statistic": item.get("statistic", "point")}
        matches = _select(candidates, selector)
        if "step" in item:
            matches = [c for c in matches if c.get("step") == item["step"]]
        matches = [
            c
            for c in matches
            if _decimal(c["value"])
            == _decimal(item.get("verified_value", item.get("value")))
        ]
        if not matches:
            raise ValueError("Analysis evidence is not verified in this snapshot")
        verified_evidence.extend(matches)
    results: list[JsonObject] = []
    replacements: list[tuple[int, int, str]] = []
    for token in tokens:
        start, end = token["span"]
        line = text[
            text.rfind("\n", 0, start) + 1 : text.find("\n", end)
            if "\n" in text[end:]
            else len(text)
        ]
        display = token["text"]
        value = _decimal(display.rstrip("%"))
        if display.endswith("%") and value is not None:
            sign, digits, exponent = value.as_tuple()
            assert isinstance(exponent, int)  # _decimal rejects nonfinite values.
            value = Decimal((sign, digits, exponent - 2))
        selected_binding = bound.get(token["ordinal"])
        # Arithmetic is deliberately not represented by a misleading metric URL.
        derived = bool(re.search(r"(?:=|≈|差值|difference|delta)", line, re.I))
        matches = [c for c in candidates if _decimal(c["value"]) == value]
        if selected_binding:
            matches = _select(matches, selected_binding)
        else:
            # Exact numeric coincidence alone does not establish a metric claim.
            matches = [
                c for c in matches if _metric_claim(text, start, c["metric_key"])
            ]
            # Verified evidence can narrow provenance, but cannot give a bare number meaning.
            preferred = [c for c in matches if c in verified_evidence]
            if preferred:
                matches = preferred
        status = (
            "verified"
            if len(matches) == 1 and not derived
            else "ambiguous"
            if len(matches) > 1 and not derived
            else "unverifiable"
        )
        entry: JsonObject = {**token, "status": status}
        if status == "verified":
            entry["receipt"] = matches[0]
            # Link labels already in markdown are unwrapped first by replacing the entire link.
            a, b = start, end
            if start and text[start - 1] == "[" and text[end : end + 2] == "](":
                close = text.find(")", end + 2)
                if close != -1:
                    a, b = start - 1, close + 1
            receipt = matches[0]
            title = (
                f" \"statistic='{receipt['statistic']}'\""
                if receipt["statistic"] != "point"
                else ""
            )
            replacements.append(
                (
                    a,
                    b,
                    f"[{display}]({receipt['address']}{title}) ([冻结来源]({receipt['context_address']}))",
                )
            )
        else:
            entry["reason"] = (
                "derived_arithmetic_not_supported"
                if derived
                else "no_frozen_metric_receipts"
                if not candidates
                else "multiple_frozen_receipts"
                if matches
                else "no_exact_source_or_metric_semantics"
            )
            entry["candidates"] = matches[:20]
            entry["candidate_count"] = len(matches)
        results.append(entry)
    rendered = text
    for start, end, replacement in reversed(replacements):
        rendered = rendered[:start] + replacement + rendered[end:]
    return {
        "text": rendered,
        "complete": all(t["status"] == "verified" for t in results),
        "report": {
            "snapshot_id": snapshot_id,
            "tokens": results,
            "excluded": excluded,
            "frozen_candidate_count": len(candidates),
            "policy": "Exact decimal only; explicit metric key or binding; no derived arithmetic; exclusions are lexical, not verified claims",
        },
    }


def _proposal(
    path: str,
    result: JsonObject,
    *,
    preview: bool,
    require_complete: bool,
    allow_unverified: bool,
    partial: str | None = None,
) -> JsonObject:
    warnings = []
    if not result["complete"]:
        warnings.append("UNVERIFIED NUMBERS / 存在未验证数值：不得视为已引用或已证实。")
    if partial:
        warnings.append(f"PARTIAL AGENT ANSWER / 非完整回答：turn status={partial}")
    text = result["text"]
    if warnings:
        text = "> **WARNING / 警告** " + " ".join(warnings) + "\n\n" + text
    # Persist the full frozen query/statistic/record receipts, not just live metric URLs.
    text += (
        "\n\n## Frozen numeric verification receipt / 冻结数值核验回执\n\nMetric URLs locate CURRENT data, not historical authority. Numeric claims above were checked against the FROZEN context receipts below; current verification may differ and must not overwrite historical values.\nmetric 链接定位当前数据；历史数值以冻结 context 回执为准，当前核验差异不得覆盖历史结论。\n\n```json\n"
        + json.dumps(result["report"], ensure_ascii=False, indent=2)
        + "\n```\n"
    )
    result = {
        **result,
        "text": text,
        "proposal": None,
        "saved": False,
        "partial": partial,
    }
    if len(text.encode()) > 2_000_000:
        raise ValueError("Rendered note/report exceeds 2 MB")
    if preview or (
        not result["complete"] and (require_complete or not allow_unverified)
    ):
        return result
    result["proposal"] = notes.propose(path, text, None)
    result["saved"] = True
    return result


def save_answer_note(
    project: str,
    thread_id: str,
    turn_id: str,
    path: str,
    *,
    bindings: list[Binding] | None = None,
    preview: bool = False,
    require_complete: bool = True,
    allow_unverified: bool = False,
    allow_partial: bool = False,
) -> JsonObject:
    """Create only a pending review proposal from persisted agent text and its turn.

    Incomplete numeric verification requires BOTH require_complete=False and
    allow_unverified=True. Cancelled/interrupted/failed text additionally requires
    allow_partial=True, and always carries a persisted warning. Active turns cannot
    be saved. No caller-supplied answer text or snapshot override is accepted.
    """
    notes.safe_path(path)
    with db(project) as conn:
        turn = conn.execute(
            "SELECT * FROM vis_turns WHERE id=? AND thread_id=?", (turn_id, thread_id)
        ).fetchone()
        if not turn:
            raise ValueError("Turn not found in this thread")
        if turn["status"] in (
            "queued",
            "starting",
            "running",
            "waiting_permission",
            "cancelling",
        ):
            raise ValueError("Cannot save an active turn")
        partial = turn["status"] if turn["status"] != "completed" else None
        if partial and not allow_partial:
            raise ValueError("Partial answer requires allow_partial=True")
        snap_id = turn["snapshot_id"]
        frozen = research.snapshot(project, snap_id)["payload"]
        # Scope is authoritative: never fall back to a page with the same ID.
        scope = frozen.get("scope")
        if scope == "maintenance":
            exists = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='vis_maintenance_sessions'"
            ).fetchone()
            owner = (
                conn.execute(
                    "SELECT thread_id FROM vis_maintenance_sessions WHERE id=?",
                    (frozen.get("page_id"),),
                ).fetchone()
                if exists
                else None
            )
        elif scope is None:
            owner = conn.execute(
                "SELECT thread_id FROM vis_pages WHERE id=?", (frozen.get("page_id"),)
            ).fetchone()
        else:
            raise ValueError("Unsupported snapshot ownership scope")
        if not owner or owner["thread_id"] != thread_id:
            raise ValueError("Snapshot does not belong to this thread")
        rows = conn.execute(
            "SELECT payload FROM vis_thread_events WHERE thread_id=? AND turn_id=? AND type='acp.agent_message_chunk' ORDER BY seq",
            (thread_id, turn_id),
        )
        chunks, size = [], 0
        for row in rows:
            if len(row["payload"].encode()) > 256_000:
                raise ValueError("Agent chunk exceeds budget")
            payload = json.loads(row["payload"])
            content = payload.get("content", {})
            if (
                payload.get("truncated")
                or content.get("type") != "text"
                or not isinstance(content.get("text"), str)
            ):
                raise ValueError("Truncated or non-text agent answer cannot be saved")
            size += len(content["text"].encode())
            if size > MAX_TEXT:
                raise ValueError("Agent answer exceeds 200 KB")
            chunks.append(content["text"])
    if not chunks or not "".join(chunks).strip():
        raise ValueError("No persisted agent text")
    result = cite_text(project, snap_id, "".join(chunks), bindings=bindings)
    result["report"].update(
        thread_id=thread_id, turn_id=turn_id, turn_status=turn["status"]
    )
    return _proposal(
        path,
        result,
        preview=preview,
        require_complete=require_complete,
        allow_unverified=allow_unverified,
        partial=partial,
    )


def save_analysis_note(
    project: str,
    identity: str,
    path: str,
    *,
    bindings: list[Binding] | None = None,
    preview: bool = False,
    require_complete: bool = True,
    allow_unverified: bool = False,
) -> JsonObject:
    """Opt-in replacement helper for research.save_analysis_note's existing signature.

    The original function remains untouched; callers can delegate here. All prose
    fields and evidence values are checked, without consulting current run values.
    """
    with db(project) as conn:
        row = conn.execute(
            "SELECT * FROM vis_analyses WHERE id=?", (identity,)
        ).fetchone()
    if not row:
        raise FileNotFoundError("Analysis not found")
    data = json.loads(row["payload"])
    text = "# " + str(data["conclusion"]) + "\n\n## 依据\n\n"
    text += "\n".join(
        f"- {e['metric_key']}: {e['value']} ({e.get('statistic', 'point')})"
        for e in data["evidence"]
    )
    text += (
        "\n\n## 不确定\n\n"
        + str(data["uncertainty"])
        + "\n\n## 下一步\n\n"
        + str(data["next"])
        + "\n"
    )
    result = cite_text(
        project, row["snapshot_id"], text, bindings=bindings, evidence=data["evidence"]
    )
    return _proposal(
        path,
        result,
        preview=preview,
        require_complete=require_complete,
        allow_unverified=allow_unverified,
    )
