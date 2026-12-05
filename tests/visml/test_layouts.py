from concurrent.futures import ThreadPoolExecutor

import pytest

from visml import layouts
from visml.notes import Conflict


def test_layout_multi_metric_order_pins_and_restart_read(experiment):
    initial = layouts.get_layout("test-project")
    assert initial["generated"] and initial["revision"] == 0
    payload = {
        "panels": [
            {
                "id": "combined",
                "metric_keys": ["train/loss", "eval/avg@1"],
                "pinned": True,
                "log_y": False,
                "x_axis": "defined",
            },
            {"id": "future", "metric_keys": ["future/metric"], "section": "custom"},
        ],
        "global_smooth": 0.9,
        "collapsed_sections": ["eval"],
        "section_order": ["custom", "train", "eval"],
        "pinned_sections": ["custom"],
        "filter_regex": "loss|avg",
    }
    saved = layouts.save_layout("test-project", payload, 0)
    assert saved["revision"] == 1 and not saved["generated"]
    assert saved["payload"] == payload
    assert saved["missing_metrics"] == ["future/metric"]
    assert layouts.get_layout("test-project")["payload"] == payload
    with pytest.raises(Conflict):
        layouts.save_layout("test-project", payload, 0)


def test_unassigned_metrics_and_concurrent_cas(experiment):
    payload = {"panels": [{"id": "loss", "metric_keys": ["train/loss"]}]}
    saved = layouts.save_layout("test-project", payload, 0)
    assert saved["new_metrics"] == ["eval/avg@1"]

    def update(_):
        try:
            return layouts.save_layout("test-project", payload, 1)["revision"]
        except Conflict:
            return "conflict"

    with ThreadPoolExecutor(2) as executor:
        results = list(executor.map(update, range(2)))
    assert results.count(2) == 1 and results.count("conflict") == 1


@pytest.mark.parametrize(
    "payload",
    [
        {},
        {"panels": [], "unknown": 1},
        {"panels": [{"id": "a", "metric_keys": []}]},
        {"panels": [{"id": "a", "metric_keys": ["loss"], "pinned": 1}]},
        {"panels": [], "global_smooth": True},
        {"panels": [], "global_smooth": float("nan")},
        {"panels": [], "filter_regex": "["},
        {
            "panels": [
                {"id": "same", "metric_keys": ["a"]},
                {"id": "same", "metric_keys": ["b"]},
            ]
        },
    ],
)
def test_bad_layout_is_rejected(experiment, payload):
    with pytest.raises(ValueError):
        layouts.save_layout("test-project", payload, 0)
