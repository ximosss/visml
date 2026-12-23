import os
import shutil
import subprocess
import sys
from pathlib import Path

from hatchling.builders.hooks.plugin.interface import BuildHookInterface


def _run_npm(args: list[str], cwd: str) -> None:
    if sys.platform == "win32":
        subprocess.run(["cmd", "/c", "npm", *args], cwd=cwd, check=True)
    else:
        subprocess.run(["npm", *args], cwd=cwd, check=True)


class CustomBuildHook(BuildHookInterface):
    PLUGIN_NAME = "custom"

    def _build_frontend_dir(
        self,
        frontend: Path,
        *,
        force_env: str,
        label: str,
        build_hint: str,
        prebuilt_index: Path | None = None,
    ) -> Path | None:
        if not (frontend / "package.json").is_file():
            return None
        dist_dir = frontend / "dist"
        dist_index = dist_dir / "index.html"
        force_rebuild = os.environ.get(force_env) == "1"
        has_prebuilt = prebuilt_index is not None and prebuilt_index.is_file()
        if (not dist_index.is_file() and not has_prebuilt) or force_rebuild:
            if os.environ.get("SKIP_FRONTEND_BUILD") != "1":
                if not shutil.which("npm"):
                    raise RuntimeError(
                        f"The {label} frontend is not built ({dist_index} is missing) "
                        f"and npm is not available. Install Node.js and npm, then run "
                        f"`{build_hint}`, or set SKIP_FRONTEND_BUILD=1 only if dist/ "
                        "was produced another way."
                    )
                _run_npm(["ci", "--include=dev"], str(frontend))
                _run_npm(["run", "build"], str(frontend))
        return dist_dir if dist_index.is_file() else None

    def initialize(self, version: str, build_data: dict) -> None:
        root = Path(self.root)
        # Skip the upstream Trackio Svelte frontend by default; Vis-ML serves `web/`.
        if (
            os.environ.get("BUILD_TRACKIO_FRONTEND") == "1"
            or os.environ.get("TRACKIO_FRONTEND_FORCE_REBUILD") == "1"
        ):
            self._build_frontend_dir(
                root / "trackio" / "frontend",
                force_env="TRACKIO_FRONTEND_FORCE_REBUILD",
                label="Trackio dashboard",
                build_hint="cd trackio/frontend && npm ci && npm run build",
            )
        packaged_web = root / "visml" / "_web_dist"
        force_web_rebuild = os.environ.get("VISML_WEB_FORCE_REBUILD") == "1"
        web_dist = self._build_frontend_dir(
            root / "web",
            force_env="VISML_WEB_FORCE_REBUILD",
            label="Vis-ML Web UI",
            build_hint="cd web && npm ci && npm run build",
            prebuilt_index=packaged_web / "index.html",
        )
        # Never inject a static snapshot into editable installs (they serve `web/dist`
        # live from the source checkout), and never duplicate `visml/_web_dist` when
        # building a wheel from an sdist that already bundles it inside `visml/`
        # unless VISML_WEB_FORCE_REBUILD=1 explicitly requests overriding it.
        if (
            version != "editable"
            and web_dist is not None
            and (force_web_rebuild or not (packaged_web / "index.html").is_file())
        ):
            build_data.setdefault("force_include", {})[str(web_dist)] = (
                "visml/_web_dist"
            )
