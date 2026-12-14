"""Thin Service Provider Interface (SPI) decoupling upstream Trackio from extensions.

Leaf module with zero imports from any extension package. Core Trackio modules
(`trackio/__init__.py`, `trackio/run.py`, `trackio/sqlite_storage.py`,
`trackio/fragments.py`) depend only on this contract so upstream syncs stay
isolated from domain-layer implementations.
"""

from __future__ import annotations

import contextlib
import importlib
import importlib.metadata
import os
import sqlite3
import threading
from collections.abc import Callable, Sequence
from contextlib import AbstractContextManager
from dataclasses import dataclass
from pathlib import Path
from typing import Any


class StaleWrite(ValueError):
    """A queued local batch no longer belongs to this database or run."""


class DefaultSettings:
    """Minimal fallback Settings when no extension SPI is registered."""

    def __init__(self, mode: str | None = None, **options: Any) -> None:
        self.mode = mode
        self.options = dict(options)


def _noop(*_args: Any, **_kwargs: Any) -> Any:
    return None


def _identity_ctx(*_args: Any, **_kwargs: Any) -> AbstractContextManager[None]:
    return contextlib.nullcontext()


def _safe_default(fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
    try:
        return fn(*args, **kwargs)
    except Exception:
        return None


def _empty_dict(*_args: Any, **_kwargs: Any) -> dict[str, Any]:
    return {}


def _zero_int(*_args: Any, **_kwargs: Any) -> int:
    return 0


def _passthrough_summary_values(metrics: dict[str, Any]) -> dict[str, Any]:
    return metrics


@dataclass(frozen=True)
class TrackioSPI:
    """Extension hooks invoked by core Trackio storage and SDK lifecycle.

    Hooks fall into two explicit failure policies:
    - Required write/admission hooks (`admit_connection`, `assert_no_pending_run_moves`,
      `validate_writer`, `validate_producers`, `record_metric_producers`,
      `delete_run_extensions`, `preflight_shared`, `check_nonshared_run`,
      `register_run`) propagate errors so integrity/ownership invariants never silently
      degrade.
    - Discardable projection/telemetry hooks (`on_metrics_inserted`, `persist_state`,
      `record_origins`, `refresh_metric_definitions`) isolate failures so committed
      training facts are never rolled back.
    """

    # Extension capability flag
    supports_shared_mode: bool = False

    # Storage & lifecycle hooks (required write/admission vs discardable projection)
    stale_write_cls: type[Exception] = StaleWrite
    admit_connection: Callable[[Path], AbstractContextManager[Any]] = _identity_ctx
    assert_no_pending_run_moves: Callable[..., None] = _noop
    migrate_db: Callable[[sqlite3.Connection], None] = _noop
    validate_writer: Callable[[sqlite3.Connection, str, str], None] = _noop
    validate_producers: Callable[[sqlite3.Cursor, str, list[str | None]], None] = _noop
    record_metric_producers: Callable[
        [sqlite3.Cursor, str, list[str | None], list[str | None]], None
    ] = _noop
    read_run_revision: Callable[[sqlite3.Cursor, str], int] = _zero_int
    on_metrics_inserted: Callable[..., None] = _noop
    delete_run_extensions: Callable[[sqlite3.Cursor, str], None] = _noop
    delete_run_files: Callable[[str, str], None] = _noop
    before_move_run: Callable[[sqlite3.Connection, str | None, str | None], None] = (
        _noop
    )
    project_deletion: Callable[[str], AbstractContextManager[Any]] = _identity_ctx
    open_project_db: Callable[[str], AbstractContextManager[Any]] | None = None

    # SDK & Run lifecycle hooks
    config_cls: type[Any] = dict
    settings_cls: type[Any] = DefaultSettings
    tracked_summary_cls: type[Any] = dict
    disabled_run_cls: type[Any] | None = None
    preflight_shared: Callable[..., Any] = _noop
    check_nonshared_run: Callable[[sqlite3.Connection, str], None] = _noop
    register_run: Callable[[Any], None] = _noop
    register_run_nonshared: Callable[[Any], None] | None = None
    persist_state: Callable[..., None] = _noop
    safe: Callable[..., Any] = _safe_default
    metric_definition: Callable[..., Any] = _noop
    record_origins: Callable[[Any, dict[str, Any]], None] = _noop
    defined_axis: Callable[[Any, str], dict[str, Any]] = _empty_dict
    refresh_metric_definitions: Callable[[Any], None] = _noop
    summary_values: Callable[[dict[str, Any]], dict[str, Any]] = (
        _passthrough_summary_values
    )


_DEFAULT_SPI = TrackioSPI()
_SPI_LOCK = threading.RLock()
_ACTIVE_SPI: TrackioSPI | None = None
_STATE = "uninitialized"  # uninitialized | loading | loaded | unconfigured | failed
_LOAD_ERROR: BaseException | None = None
_ENTRY_POINT_GROUP = "trackio.extensions"
_DEFAULT_PROVIDER_SPEC = "visml.trackio_bridge:register"


def spi_bootstrap_state() -> str:
    """Return current SPI bootstrap state for diagnostics and tests."""
    return _STATE


def register_spi(spi: TrackioSPI) -> None:
    """Register the active extension SPI implementation."""
    global _ACTIVE_SPI, _STATE, _LOAD_ERROR
    with _SPI_LOCK:
        _ACTIVE_SPI = spi
        _LOAD_ERROR = None
        _STATE = "loaded"


def reset_spi(*, allow_autodiscovery: bool = False) -> None:
    """Reset the active SPI (primarily for isolated upstream testing)."""
    global _ACTIVE_SPI, _STATE, _LOAD_ERROR
    with _SPI_LOCK:
        _ACTIVE_SPI = None
        _LOAD_ERROR = None
        _STATE = "uninitialized" if allow_autodiscovery else "unconfigured"


def _load_provider_spec(spec: str, *, required: bool) -> bool:
    module_name, _sep, attr = spec.partition(":")
    if not module_name:
        if required:
            raise ValueError(f"Invalid TRACKIO_EXTENSION_PROVIDER spec: {spec!r}")
        return False
    try:
        module = importlib.import_module(module_name)
    except ModuleNotFoundError as exc:
        if not required and (
            exc.name == module_name or exc.name == module_name.split(".")[0]
        ):
            return False
        raise
    registrar = getattr(module, attr or "register", None)
    if not callable(registrar):
        if required:
            raise ImportError(
                f"Trackio extension provider {spec!r} has no callable registrar"
            )
        return False
    registrar()
    if _ACTIVE_SPI is None:
        if required:
            raise RuntimeError(
                f"Trackio extension provider {spec!r} did not register an SPI"
            )
        return False
    return True


def _autodiscover() -> None:
    if os.environ.get("TRACKIO_DISABLE_EXTENSIONS", "").strip().lower() in (
        "1",
        "true",
        "yes",
    ):
        return
    # Explicit provider override or co-installed default provider resolves directly
    # without paying a ~25ms importlib.metadata.entry_points() scan on every worker start.
    explicit = os.environ.get("TRACKIO_EXTENSION_PROVIDER")
    if explicit is not None:
        spec = explicit.strip()
        if spec:
            _load_provider_spec(spec, required=True)
        return
    if _load_provider_spec(_DEFAULT_PROVIDER_SPEC, required=False):
        return
    try:
        eps: Sequence[Any] = tuple(
            importlib.metadata.entry_points(group=_ENTRY_POINT_GROUP)
        )
    except Exception:
        eps = ()
    for ep in eps:
        registrar = ep.load()
        if callable(registrar):
            registrar()
        if _ACTIVE_SPI is not None:
            return


def get_spi() -> TrackioSPI:
    """Return the active Trackio extension SPI, auto-discovering once if enabled."""
    global _ACTIVE_SPI, _STATE, _LOAD_ERROR
    spi = _ACTIVE_SPI
    if spi is not None and _STATE == "loaded":
        return spi
    with _SPI_LOCK:
        if _STATE == "failed" and _LOAD_ERROR is not None:
            raise _LOAD_ERROR
        if _ACTIVE_SPI is not None and _STATE == "loaded":
            return _ACTIVE_SPI
        if _STATE == "loading":
            return _DEFAULT_SPI
        if _STATE == "uninitialized":
            _STATE = "loading"
            try:
                _autodiscover()
            except BaseException as exc:
                _ACTIVE_SPI = None
                _STATE = "failed"
                _LOAD_ERROR = exc
                raise
            _STATE = "loaded" if _ACTIVE_SPI is not None else "unconfigured"
        return _ACTIVE_SPI if _ACTIVE_SPI is not None else _DEFAULT_SPI
