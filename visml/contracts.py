"""Versioned request contracts; reject misspelled/unknown fields."""

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StrictFloat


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
    run_ids: list[str] = Field(min_length=1, max_length=200)
    metric_keys: list[str] = Field(min_length=1, max_length=200)
    x_axis: Literal["step", "timestamp", "record", "defined"] = "step"
    range: tuple[float, float] | None = None
    max_points: int = Field(default=1000, ge=2, le=10000)
    smooth: float = Field(default=0, ge=0, lt=1)
    after: int = Field(default=0, ge=0)
    raw: bool = False
    producer_ids: list[str] | None = Field(default=None, min_length=1, max_length=200)


class GroupSave(RequestModel):
    name: str = Field(min_length=1, max_length=200)
    id: str | None = None
    objective_metric: str | None = None
    goal: Literal["min", "max"] | None = None
    replicate_key: str | None = None
    meta: dict = Field(default_factory=dict)


class PageOpen(RequestModel):
    metric_key: str
    run_ids: list[str] = Field(min_length=1, max_length=200)
    choice: Literal["new", "restore"] | None = None
    view: dict = Field(default_factory=dict)


class PagePatch(RequestModel):
    expected_revision: int = Field(ge=1)
    view: dict | None = None
    position: int | None = Field(default=None, ge=0)
    status: Literal["open", "closed"] | None = None


class ContextCompile(RequestModel):
    page_id: str
    message: str = Field(min_length=1, max_length=32000)
    agent: str = "codex"
    references: list[str] = Field(default_factory=list, max_length=30)
    removed: list[str] = Field(default_factory=list, max_length=30)


class TurnStart(RequestModel):
    snapshot_id: str
    request_key: str = Field(min_length=1, max_length=200)


class PermissionDecision(RequestModel):
    option_id: str | None = None


class Resolve(RequestModel):
    address: str = Field(max_length=4096)
    run_ids: list[str] | None = None
    max_points: int = Field(default=200, ge=2, le=10000)


class NoteWrite(RequestModel):
    text: str = Field(max_length=2_000_000)
    expected_hash: str | None


class NoteProposal(RequestModel):
    path: str
    text: str = Field(max_length=2_000_000)
    base_hash: str | None


class IdeaCreate(RequestModel):
    title: str = Field(min_length=1, max_length=500)
    hypothesis: str = ""
    groups: list[str] = Field(default_factory=list)
    parent: str | None = None
    runs: list[str] = Field(default_factory=list, max_length=200)
    target_steps: int | None = Field(default=None, gt=0)


class IdeaPatch(RequestModel):
    path: str
    expected_hash: str
    patch: dict


class IdeaProposal(RequestModel):
    path: str
    base_hash: str
    patch: dict


class IdeaStatus(RequestModel):
    path: str
    status: Literal["idea", "doing", "done", "dropped"]
    expected_hash: str


class AnalysisSaveNote(RequestModel):
    path: str
    bindings: list[dict] = Field(default_factory=list, max_length=2000)
    preview: bool = False
    require_complete: bool = True
    allow_unverified: bool = False


class AnswerSaveNote(AnalysisSaveNote):
    allow_partial: bool = False


class NoteVerify(RequestModel):
    path: str
    requests: list[dict] | None = Field(default=None, max_length=200)


class CommentCreate(RequestModel):
    target: str = Field(max_length=4096)
    body: str = Field(min_length=1, max_length=20000)


class CommentPatch(RequestModel):
    expected_revision: int = Field(ge=1)
    body: str = Field(min_length=1, max_length=20000)


class Revision(RequestModel):
    expected_revision: int = Field(ge=1)


class LayoutSave(RequestModel):
    payload: dict
    expected_revision: int = Field(ge=0)


class RunCompare(RequestModel):
    left_run_id: str
    right_run_id: str
    metric_keys: list[str] = Field(min_length=1, max_length=30)
    x_axis: Literal["step", "timestamp", "defined"] = "step"
    max_points: int = Field(default=1000, ge=1, le=10000)
    include_code: bool = False
    max_diff_bytes: int = Field(default=65536, ge=1, le=262144)


class GroupAggregate(RequestModel):
    metric_keys: list[str] = Field(min_length=1, max_length=30)
    x_axis: Literal["step", "timestamp", "defined"] = "step"
    max_points: int = Field(default=1000, ge=1, le=10000)


class ChainResolve(RequestModel):
    run_id: str
    step: int | None = Field(default=None, ge=0, strict=True)


class Proposal(RequestModel):
    payload: dict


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
    run_id: str | None = None
    run_ids: list[str] | None = Field(default=None, min_length=1, max_length=100)
    step: int | None = Field(default=None, ge=0, strict=True)
    step_min: int | None = Field(default=None, ge=0, strict=True)
    step_max: int | None = Field(default=None, ge=0, strict=True)
    sample_id: str | None = None
    split: str | None = None
    sampling_group: str | None = None
    status: Literal["normal", "error", "timeout", "truncated"] | None = None
    reward_min: StrictFloat | None = None
    reward_max: StrictFloat | None = None
    search: str | None = Field(default=None, max_length=500)
    filters: list[dict[str, Any]] | None = Field(default=None, max_length=30)
    sort_by: str = "step"
    descending: bool = False
    limit: int = Field(default=100, ge=1, le=500)
    offset: int = Field(default=0, ge=0)


class TableQuery(RequestModel):
    run_ids: list[str] | None = Field(default=None, min_length=1, max_length=200)
    keys: list[str] | None = Field(default=None, min_length=1, max_length=100)
    step: int | None = Field(default=None, ge=0, strict=True)
    step_min: int | None = Field(default=None, ge=0, strict=True)
    step_max: int | None = Field(default=None, ge=0, strict=True)
    search: str | None = Field(default=None, max_length=500)
    filters: list[dict[str, Any]] | None = Field(default=None, max_length=30)
    sort_by: str = "step"
    descending: bool = True
    limit: int = Field(default=200, ge=1, le=500)
    offset: int = Field(default=0, ge=0)


class CardSelection(RequestModel):
    metric_key: str = Field(min_length=1)
    run_ids: list[str] = Field(min_length=1, max_length=200)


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
                "thread",
            ]
        ]
        | None
    ) = None
    limit: int = Field(default=50, ge=1, le=200)


class MaintenanceCreate(RequestModel):
    title: str = Field(default="Research maintenance", min_length=1, max_length=500)
    idea_path: str | None = None


class MaintenancePatch(RequestModel):
    expected_revision: int = Field(ge=1)
    status: Literal["open", "closed"]


class MaintenanceCompile(RequestModel):
    session_id: str
    message: str = Field(min_length=1, max_length=32000)
    agent: str = "codex"
    references: list[str] = Field(default_factory=list, max_length=30)
