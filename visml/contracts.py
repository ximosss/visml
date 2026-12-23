"""Versioned request contracts; reject misspelled/unknown fields."""

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StrictFloat

# Canonical query & workspace synchronization limits shared across HTTP, CLI,
# domain validation, and the frontend planner (guarded by architecture tests).
MAX_METRIC_QUERY_RUNS = 200
MAX_METRIC_QUERY_KEYS = 200
MIN_METRIC_QUERY_POINTS = 2
MAX_METRIC_QUERY_POINTS = 10_000
MAX_METRIC_QUERY_BUDGET = 200_000
MAX_METRIC_QUERY_PRODUCERS = 200

WORKSPACE_SECTION_KEYS: tuple[str, ...] = (
    "project",
    "runs",
    "groups",
    "episodes",
    "samples",
    "imports",
    "layouts",
    "resources",
    "notes",
    "ideas",
)


class RequestModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ProjectCreate(RequestModel):
    id: str
    name: str | None = None
    brief: str = ""
    repo: str | None = None
    primary_metric: str | None = None
    target: float | None = None
    baseline_run: str | None = None


class ProjectPatch(RequestModel):
    name: str | None = None
    brief: str | None = None
    repo: str | None = None
    primary_metric: str | None = None
    target: float | None = None
    baseline_run: str | None = None


class RunQuery(RequestModel):
    filters: list[dict[str, Any]] = Field(default_factory=list, max_length=30)
    sort_by: str = "name"
    descending: bool = False
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=50, ge=1, le=500)
    group_id: str | None = None
    group_by: str | None = None


class MetricQuery(RequestModel):
    run_ids: list[str] = Field(min_length=1, max_length=MAX_METRIC_QUERY_RUNS)
    metric_keys: list[str] = Field(min_length=1, max_length=MAX_METRIC_QUERY_KEYS)
    x_axis: Literal["step", "timestamp", "record", "defined"] = "step"
    range: tuple[float, float] | None = None
    max_points: int = Field(
        default=1000, ge=MIN_METRIC_QUERY_POINTS, le=MAX_METRIC_QUERY_POINTS
    )
    smooth: float = Field(default=0, ge=0, lt=1)
    after: int = Field(default=0, ge=0)
    raw: bool = False
    producer_ids: list[str] | None = Field(
        default=None, min_length=1, max_length=MAX_METRIC_QUERY_PRODUCERS
    )


class GroupSave(RequestModel):
    name: str = Field(min_length=1, max_length=200)
    id: str | None = None
    objective_metric: str | None = None
    goal: Literal["min", "max"] | None = None
    replicate_key: str | None = None
    meta: dict = Field(default_factory=dict)


class GroupPatch(RequestModel):
    name: str | None = Field(default=None, min_length=1, max_length=200)
    objective_metric: str | None = None
    goal: Literal["min", "max"] | None = None
    replicate_key: str | None = None
    meta: dict | None = None


class GroupRunsUpdate(RequestModel):
    add: list[str] = Field(default_factory=list, max_length=500)
    remove: list[str] = Field(default_factory=list, max_length=500)


class Resolve(RequestModel):
    address: str = Field(max_length=4096)
    run_ids: list[str] | None = None
    max_points: int = Field(default=200, ge=2, le=10000)


class NoteWrite(RequestModel):
    text: str = Field(max_length=2_000_000)
    expected_hash: str | None = None
    force: bool = False


class NoteRename(RequestModel):
    old_path: str = Field(min_length=1, max_length=1024)
    new_path: str = Field(min_length=1, max_length=1024)


class NoteAssetRename(RequestModel):
    old_path: str = Field(min_length=1, max_length=1024)
    new_path: str = Field(min_length=1, max_length=1024)
    update_references: bool = True


class IdeaCreate(RequestModel):
    title: str = Field(min_length=1, max_length=500)
    hypothesis: str = ""
    groups: list[str] = Field(default_factory=list)
    parent: str | None = None
    runs: list[str] = Field(default_factory=list, max_length=200)
    related_cards: list[str] = Field(default_factory=list, max_length=200)
    related_notes: list[str] = Field(default_factory=list, max_length=200)
    target_steps: int | None = Field(default=None, gt=0)


class IdeaPatch(RequestModel):
    path: str
    patch: dict
    body: str | None = None
    expected_hash: str | None = None
    force: bool = False


class IdeaStatus(RequestModel):
    path: str
    status: Literal["idea", "doing", "done", "dropped"]
    expected_hash: str | None = None
    force: bool = False


class LayoutSave(RequestModel):
    payload: dict
    expected_revision: int = Field(ge=0)


class RunCompare(RequestModel):
    left_run_id: str
    right_run_id: str
    metric_keys: list[str] = Field(min_length=1, max_length=30)
    x_axis: Literal["step", "timestamp", "defined"] = "step"
    max_points: int = Field(default=1000, ge=1, le=10000)
    x_range: tuple[float, float] | None = None
    include_code: bool = False
    max_diff_bytes: int = Field(default=65536, ge=1, le=262144)


class GroupAggregate(RequestModel):
    metric_keys: list[str] = Field(min_length=1, max_length=30)
    x_axis: Literal["step", "timestamp", "defined"] = "step"
    max_points: int = Field(default=1000, ge=1, le=10000)
    x_range: tuple[float, float] | None = None
    partial_metrics: bool = False
    replicate_key: str | None = None


class EpisodeWrite(RequestModel):
    step: int = Field(ge=0, strict=True)
    sample_id: str = Field(min_length=1, max_length=512)
    episode_id: str | None = None
    split: str = "train"
    sampling_group: str | None = None
    sample_index: int = Field(default=0, ge=0, strict=True)
    reward: StrictFloat | None = None
    reward_components: dict[str, StrictFloat] = Field(default_factory=dict)
    scores: dict[str, Any] | None = None
    status: Literal["normal", "error", "timeout", "truncated"] = "normal"
    num_turns: int | None = Field(default=None, ge=0, strict=True)
    num_tokens: int | None = Field(default=None, ge=0, strict=True)
    messages: list[dict] | None = Field(default=None, max_length=10000)
    tool_events: list[dict] | None = Field(default=None, max_length=10000)
    tokens: list[str] | None = Field(default=None, max_length=100000)
    streams: dict[str, list[StrictFloat]] = Field(default_factory=dict)


class EpisodeQuery(RequestModel):
    live: bool = False
    snapshot: str | None = Field(default=None, max_length=64)
    include_native: bool = False
    search_content: bool = False
    run_id: str | None = None
    run_ids: list[str] | None = Field(default=None, min_length=1, max_length=2000)
    step: int | None = Field(default=None, ge=0, strict=True)
    step_min: int | None = Field(default=None, ge=0, strict=True)
    step_max: int | None = Field(default=None, ge=0, strict=True)
    sample_id: str | None = None
    split: str | None = None
    sampling_group: str | None = None
    status: Literal["normal", "error", "timeout", "truncated", "unknown"] | None = None
    reward_min: StrictFloat | None = None
    reward_max: StrictFloat | None = None
    search: str | None = Field(default=None, max_length=500)
    filters: list[dict[str, Any]] | None = Field(default=None, max_length=30)
    sort_by: str = "step"
    descending: bool = False
    limit: int = Field(default=100, ge=1, le=500)
    offset: int = Field(default=0, ge=0)


class TableQuery(RequestModel):
    live: bool = False
    snapshot: str | None = Field(default=None, max_length=64)
    compact: bool = False
    run_ids: list[str] | None = Field(default=None, min_length=1, max_length=2000)
    keys: list[str] | None = Field(default=None, min_length=1, max_length=100)
    row_ids: list[str] | None = Field(default=None, min_length=1, max_length=100)
    record_id: int | None = Field(default=None, ge=1, strict=True)
    step: int | None = Field(default=None, ge=0, strict=True)
    step_min: int | None = Field(default=None, ge=0, strict=True)
    step_max: int | None = Field(default=None, ge=0, strict=True)
    search: str | None = Field(default=None, max_length=500)
    filters: list[dict[str, Any]] | None = Field(default=None, max_length=30)
    sort_by: str = "step"
    sort_scope: Literal["cell", "meta"] | None = None
    descending: bool = True
    limit: int = Field(default=200, ge=1, le=500)
    offset: int = Field(default=0, ge=0)


class ContextSearch(RequestModel):
    query: str = Field(default="", max_length=500)
    kinds: (
        list[
            Literal[
                "run",
                "group",
                "metric",
                "note",
                "idea",
                "config",
                "code",
                "episode",
                "table",
            ]
        ]
        | None
    ) = None
    limit: int = Field(default=50, ge=1, le=200)
