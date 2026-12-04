"""Check portable packages without executing their code or touching user data."""

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MODULE = ROOT / "backend/portability.py"
if not MODULE.exists():
    MODULE = ROOT / "scripts/check_portability.py"
spec = importlib.util.spec_from_file_location("package_portability", MODULE)
portability = importlib.util.module_from_spec(spec)
spec.loader.exec_module(portability)


class PortabilityTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / "app.json").write_text('{"name":"example"}')

    def test_detects_developer_homes_in_agent_and_mcp_config(self):
        (self.root / "agents").mkdir()
        (self.root / "agents/worker.json").write_text(
            json.dumps(
                {
                    "prompt": "file:///Users/another-person/private/prompt.md",
                    "mcpServers": {"service": {"args": [r"C:\Users\someone\server.py"]}},
                }
            )
        )
        findings = portability.scan_app(self.root)
        self.assertEqual(len(findings), 1)
        self.assertIn("agents/worker.json", findings[0])
        self.assertNotIn("another-person", findings[0])

    def test_all_unix_home_shapes_are_rejected(self):
        for value in ["/Users/someone/source", "/home/colleague/source"]:
            (self.root / "app.json").write_text(json.dumps({"config": {"source": value}}))
            self.assertTrue(portability.scan_app(self.root), value)

    def test_user_relative_paths_and_web_urls_are_allowed(self):
        (self.root / "app.json").write_text(
            json.dumps(
                {
                    "prompt": "file://~/.kiro/crew/apps/example/prompt.md",
                    "source": "~/projects/example",
                    "endpoint": "https://teams.microsoft.com/api/users/ME/messages",
                }
            )
        )
        self.assertEqual(portability.scan_app(self.root), [])

    def test_does_not_scan_saved_user_data_or_test_fixtures(self):
        for directory in ["data", "tests"]:
            (self.root / directory).mkdir()
            (self.root / directory / "fixture.json").write_text('"/Users/someone/fixture"')
        self.assertEqual(portability.scan_app(self.root), [])

    def test_missing_manifest_fails(self):
        self.assertTrue(portability.scan_app(self.root / "missing"))

    def registry(self, **overrides):
        app = {"name": "example", "repo": "https://github.com/example/app.git", "branch": "latest"}
        app.update(overrides)
        path = self.root / "app-registry.json"
        path.write_text(json.dumps([app]))
        return portability.check_registry(path)

    def test_remote_registry_with_matching_url_aliases_passes(self):
        self.assertEqual(self.registry(gitUrl="https://github.com/example/app"), [])

    def test_shared_registry_rejects_local_repos_and_credentials(self):
        for value in [
            "/Users/someone/repo",
            "~/repo",
            "file:///home/someone/repo",
            "https://" + ":".join(("fixture-user", "fixture-value")) + "@github.com/example/app",
        ]:
            self.assertTrue(self.registry(repo=value), value)

    def test_conflicting_repository_aliases_fail(self):
        self.assertTrue(self.registry(gitUrl="https://github.com/example/other"))


if __name__ == "__main__":
    unittest.main()
