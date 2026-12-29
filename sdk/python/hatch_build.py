from pathlib import Path

from hatchling.builders.hooks.plugin.interface import BuildHookInterface


class PackageFiles(BuildHookInterface):
    def initialize(self, version, build_data):
        # A parent project's ignore files do not belong in this distribution.
        root = Path(self.root).resolve()
        forced = build_data["force_include"]
        for path, target in list(forced.items()):
            if target not in {"pyproject.toml", "README.md", "hatch_build.py"} or Path(path).resolve() != root / target:
                del forced[path]
