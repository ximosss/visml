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


def _passthrough_summary_values(metrics: dict[str, Any]) -> dict[str, Any]:
    return metrics


@dataclass(frozen=True)
class TrackioSPI:
    """Extension hooks invoked by core Trackio storage and SDK lifecycle."""

    # Storage & lifecycle hooks
    stale_write_cls: type[Exception] = StaleWrite
    admit_connection: Callable[[Path], AbstractContextManager[Any]] = _identity_ctx
    assert_no_pending_run_moves: Callable[..., None] = _noop
    migrate_db: Callable[[sqlite3.Connection], None] = _noop
    validate_writer: Callable[[sqlite3.Connection, str, str], None] = _noop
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
_BOOTSTRAPPED = False
_ENTRY_POINT_GROUP = "trackio.extensions"
_DEFAULT_PROVIDER_SPEC = "visml.trackio_bridge:register"


def register_spi(spi: TrackioSPI) -> None:
    """Register the active extension SPI implementation."""
    global _ACTIVE_SPI, _BOOTSTRAPPED
    with _SPI_LOCK:
        _ACTIVE_SPI = spi
        _BOOTSTRAPPED = True


def reset_spi(*, allow_autodiscovery: bool = False) -> None:
    """Reset the active SPI (primarily for isolated upstream testing)."""
    global _ACTIVE_SPI, _BOOTSTRAPPED
    with _SPI_LOCK:
        _ACTIVE_SPI = None
        _BOOTSTRAPPED = not allow_autodiscovery


def _load_provider_spec(spec: str) -> bool:
    module_name, sep, attr = spec.partition(":")
    if not module_name:
        return False
    try:
        module = importlib.import_module(module_name)
    except ModuleNotFoundError as exc:
        if exc.name == module_name or exc.name == module_name.split(".")[0]:
            return False
        raise
    registrar = getattr(module, attr or "register", None)
    if callable(registrar):
        registrar()
        return _ACTIVE_SPI is not None
    return False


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
            _load_provider_spec(spec)
        return
    if _load_provider_spec(_DEFAULT_PROVIDER_SPEC):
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
    global _BOOTSTRAPPED
    spi = _ACTIVE_SPI
    if spi is not None:
        return spi
    with _SPI_LOCK:
        if _ACTIVE_SPI is not None:
            return _ACTIVE_SPI
        if not _BOOTSTRAPPED:
            _BOOTSTRAPPED = True
            _autodiscover()
        return _ACTIVE_SPI if _ACTIVE_SPI is not None else _DEFAULT_SPI
