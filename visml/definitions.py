"""Pure metric definition matching and config persistence shared across SDK, shared, tracking, and comparison."""

from __future__ import annotations

import fnmatch

from visml.storage import dumps, sanitize_json_value


def persist_config(conn, run) -> None:
    conn.execute(
        "INSERT INTO configs(run_id,run_name,config,created_at) VALUES(?,?,?,?) "
        "ON CONFLICT(run_id) DO UPDATE SET config=excluded.config,run_name=excluded.run_name",
        (
            run.id,
            run.name,
            dumps(sanitize_json_value(dict(run.config))),
            run.config["_Created"],
        ),
    )


def compile_definitions(definitions):
    """Split exact metric definitions from wildcard patterns while preserving precedence."""
    exact = {}
    wildcards = []
    for idx, (pattern, value) in enumerate(definitions.items()):
        if "*" in pattern or "?" in pattern or "[" in pattern:
            wildcards.append((len(pattern), idx, pattern, value))
        else:
            exact[pattern] = (len(pattern), idx, value)
    wildcards.sort()
    return exact, wildcards


def resolve_compiled_definition(compiled, key):
    exact, wildcards = compiled
    hit = exact.get(key)
    if not wildcards:
        if hit is None:
            return {}
        return {k: v for k, v in hit[2].items() if v is not None}
    matches = [
        (length, idx, value)
        for length, idx, pattern, value in wildcards
        if fnmatch.fnmatchcase(key, pattern)
    ]
    if hit is not None:
        matches.append(hit)
    if not matches:
        return {}
    matches.sort(key=lambda item: (item[0], item[1]))
    result = {}
    for _, _, definition in matches:
        result.update({k: v for k, v in definition.items() if v is not None})
    return result


def resolve_definition(definitions, key):
    if not definitions:
        return {}
    return resolve_compiled_definition(compile_definitions(definitions), key)
