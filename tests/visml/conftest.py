import pytest

import trackio
from trackio import context_vars


@pytest.fixture(autouse=True)
def isolated_storage(temp_dir, monkeypatch):
    monkeypatch.setenv("TRACKIO_DIR", temp_dir)
    monkeypatch.setenv("TRACKIO_STORAGE_MODE", "sqlite")
    monkeypatch.delenv("VISML_RUN_ID", raising=False)
    monkeypatch.delenv("VISML_PROJECT_ID", raising=False)
    yield temp_dir
    current = context_vars.current_run.get()
    if current is not None:
        current.finish()
    context_vars.current_run.set(None)


@pytest.fixture
def experiment():
    run = trackio.init(
        project="test-project",
        id="r1",
        name="first",
        group="seeds",
        config={"optimizer": {"lr": 1e-5}, "seed": 1},
        auto_log_cpu=False,
        auto_log_gpu=False,
    )
    for step in range(50):
        run.log({"train/loss": 1 / (step + 1), "eval/avg@1": step / 100}, step=step)
    run.finish()
    return run
