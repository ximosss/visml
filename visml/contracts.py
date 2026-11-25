"""Versioned request contracts; reject misspelled/unknown fields."""

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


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


class IdeaStatus(RequestModel):
    path: str
    status: Literal["idea", "doing", "done", "dropped"]
    expected_hash: str


class AnalysisSaveNote(RequestModel):
    path: str


class Proposal(RequestModel):
    payload: dict
