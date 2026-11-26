"""Administrator-only ACP configuration; public views never expose process configuration."""

from __future__ import annotations

import copy
import hashlib
import json
import os
import re
import shutil
from pathlib import Path

_KEYS = {
    "argv",
    "allowed_roots",
    "env",
    "inherit_env",
    "readonly_mode",
    "enabled",
    "label",
}
_RESERVED = {"VISML_TOKEN", "VISML_URL", "TRACKIO_DIR", "INITIAL_AGENT_MODE"}


def validate_profiles(profiles):
    if profiles is None:
        return {}
    if not isinstance(profiles, dict):
        raise ValueError("Agent profiles must be an administrator mapping")
    result = copy.deepcopy(profiles)
    for name, profile in result.items():
        if not isinstance(name, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", name):
            raise ValueError("Invalid agent profile id")
        if not isinstance(profile, dict) or set(profile) - _KEYS:
            raise ValueError(f"Invalid configuration keys for agent {name}")
        argv = profile.get("argv")
        if (
            not isinstance(argv, list)
            or not argv
            or not all(isinstance(arg, str) and arg and "\0" not in arg for arg in argv)
        ):
            raise ValueError(f"Invalid argv for agent {name}")
        roots = profile.get("allowed_roots")
        if (
            not isinstance(roots, list)
            or not roots
            or not all(
                isinstance(root, str) and "\0" not in root and Path(root).is_absolute()
                for root in roots
            )
        ):
            raise ValueError(f"Require absolute allowed_roots for agent {name}")
        env = profile.get("env", {})
        if not isinstance(env, dict) or not all(
            isinstance(key, str)
            and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key)
            and key not in _RESERVED
            and isinstance(value, str)
            and "\0" not in value
            for key, value in env.items()
        ):
            raise ValueError(f"Invalid environment for agent {name}")
        inherited = profile.get("inherit_env", [])
        if (
            not isinstance(inherited, list)
            or len(inherited) > 50
            or not all(
                isinstance(key, str)
                and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key)
                and key not in _RESERVED
                for key in inherited
            )
            or len(set(inherited)) != len(inherited)
        ):
            raise ValueError(f"Invalid inherit_env for agent {name}")
        # Resolve once into private configuration. Local config files need names,
        # not literal secrets, and account/credential changes alter provenance.
        profile["env"] = {
            **{key: os.environ[key] for key in inherited if key in os.environ},
            **env,
        }
        mode = profile.get("readonly_mode", "read-only")
        if not isinstance(mode, str) or not mode.strip() or "\0" in mode:
            raise ValueError(f"Invalid readonly_mode for agent {name}")
        if type(profile.get("enabled", True)) is not bool:
            raise ValueError(f"Invalid enabled flag for agent {name}")
        if not isinstance(profile.get("label", name), str):
            raise ValueError(f"Invalid label for agent {name}")
    return result


def profile_source(profile):
    """Private provenance, including env changes; never return this as a capability."""
    return hashlib.sha256(
        json.dumps(profile, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


def public_profiles(profiles):
    """Static availability only: no spawning, login, or unsupported capability guesses."""
    profiles = validate_profiles(profiles)
    result = []
    for name, profile in profiles.items():
        enabled = profile.get("enabled", True)
        executable = shutil.which(
            profile["argv"][0],
            path=profile.get("env", {}).get("PATH", os.environ.get("PATH", os.defpath)),
        )
        result.append(
            {
                "id": name,
                "label": profile.get("label", name),
                "enabled": enabled,
                "available": enabled and executable is not None,
                "reason": "disabled"
                if not enabled
                else ("executable_found" if executable else "executable_not_found"),
                "capabilities": {
                    "native_resume": "not_probed",
                    "usage": "agent_reported_only",
                },
            }
        )
    return result
