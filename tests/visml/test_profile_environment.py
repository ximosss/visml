import json
import sys

import pytest

from visml.agent_profiles import profile_source, public_profiles, validate_profiles


def test_inherited_credentials_are_explicit_private_and_part_of_provenance(
    tmp_path, monkeypatch
):
    config = {
        "test": {
            "argv": [sys.executable],
            "allowed_roots": [str(tmp_path)],
            "inherit_env": ["EXAMPLE_AGENT_AUTH"],
            "readonly_mode": "read-only",
        }
    }
    monkeypatch.setenv("EXAMPLE_AGENT_AUTH", "private-first")
    first = validate_profiles(config)
    assert first["test"]["env"]["EXAMPLE_AGENT_AUTH"] == "private-first"
    assert "env" not in config["test"]
    assert "private-first" not in json.dumps(public_profiles(first))
    monkeypatch.setenv("EXAMPLE_AGENT_AUTH", "private-second")
    second = validate_profiles(config)
    assert profile_source(first["test"]) != profile_source(second["test"])
    assert "private-second" not in json.dumps(public_profiles(second))


@pytest.mark.parametrize(
    "names", [["VISML_TOKEN"], [["bad"]], ["OK", "OK"], "NOT_A_LIST", ["BAD=KEY"]]
)
def test_invalid_or_service_environment_cannot_be_inherited(tmp_path, names):
    with pytest.raises(ValueError):
        validate_profiles(
            {
                "test": {
                    "argv": [sys.executable],
                    "allowed_roots": [str(tmp_path)],
                    "inherit_env": names,
                }
            }
        )
