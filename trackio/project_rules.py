"""Pure project identity, reserved-name, and database path rules.

Leaf module with no dependency on SQLiteStorage or visml so both Trackio and
Vis-ML admission/storage layers share one canonical source of project naming
and path calculation without circular imports.
"""

from __future__ import annotations

from pathlib import Path

from trackio.utils import REGISTRY_PROJECT_PREFIX, canonical_project_name

DB_EXT = ".db"

ARTIFACT_PARQUET_TABLE_NAMES: tuple[str, ...] = (
    "artifacts",
    "artifact_versions",
    "artifact_aliases",
    "run_artifact_links",
    "external_run_artifact_links",
)

RESERVED_PROJECT_SUFFIXES: tuple[str, ...] = tuple(
    f"_{table}"
    for table in (
        "system",
        "configs",
        "traces",
        *ARTIFACT_PARQUET_TABLE_NAMES,
    )
)


def get_project_db_filename(project: str) -> str:
    """Return the database filename for a project."""
    return f"{canonical_project_name(project)}{DB_EXT}"


def get_project_db_path(project: str, *, data_dir: Path | None = None) -> Path:
    """Return the database path for a project under TRACKIO_DIR (or data_dir)."""
    if data_dir is None:
        from trackio import utils as _trackio_utils

        data_dir = _trackio_utils.TRACKIO_DIR
    return data_dir / get_project_db_filename(project)


def validate_project_name(project: str) -> None:
    """Reject project names whose canonical on-disk identity would collide
    with another project's files: the ``registry-`` prefix is reserved for
    registry databases (see `Api.create_registry`), and a name ending
    with a reserved suffix would share a parquet sidecar file with another
    project's metrics/artifact tables (e.g. a project ``model_artifacts``
    shares the file ``model_artifacts.parquet`` with project ``model``'s
    artifacts sidecar)."""
    canonical = canonical_project_name(project)
    if canonical.startswith(REGISTRY_PROJECT_PREFIX):
        raise ValueError(
            f"Project name {project!r} is not allowed: names beginning "
            f"with {REGISTRY_PROJECT_PREFIX!r} are reserved for trackio "
            "registries (see trackio.Api().create_registry and "
            "Run.link_artifact)."
        )
    for suffix in RESERVED_PROJECT_SUFFIXES:
        if len(canonical) > len(suffix) and canonical.endswith(suffix):
            sibling = canonical[: -len(suffix)]
            raise ValueError(
                f"Project name {project!r} is not allowed: its on-disk name "
                f"{canonical!r} ends with the reserved suffix {suffix!r}, which "
                f"collides with the parquet sidecar files trackio writes for a "
                f"project named {sibling!r}. Choose a different project name."
            )
