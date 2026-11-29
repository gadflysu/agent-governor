"""Regression tests for source preservation and multi-agent installation."""

import contextlib
import io
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock


SCRIPTS_DIR = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS_DIR))
import install as installer


class InstallSkillTests(unittest.TestCase):
    def setUp(self):
        self.workspace = tempfile.TemporaryDirectory(
            prefix=".install-test-", dir=Path(__file__).resolve().parent
        )
        self.addCleanup(self.workspace.cleanup)
        self.root = Path(self.workspace.name).resolve()
        for method in ("home", "cwd"):
            patcher = mock.patch.object(Path, method, return_value=self.root)
            patcher.start()
            self.addCleanup(patcher.stop)

    def make_skill(self, parent):
        source = parent / "sample-skill"
        source.mkdir(parents=True)
        (source / "SKILL.md").write_text(
            "---\nname: sample-skill\ndescription: Test skill installation.\n---\n"
            "# Sample Skill\n\nUse this skill to test installation.\n",
            encoding="utf-8",
        )
        (source / "assets").mkdir()
        (source / "assets" / "payload.bin").write_bytes(b"\x00preserve-source\xff")
        return source

    def snapshot(self, root):
        result = {}
        for path in root.rglob("*"):
            if path.is_symlink():
                value = ("symlink", str(path.readlink()))
            elif path.is_dir():
                value = ("directory",)
            else:
                value = ("file", path.read_bytes())
            result[str(path.relative_to(root))] = value
        return result

    def install(self, source, **options):
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertTrue(installer.install_skill(str(source), **options))

    def assert_adapters(self, scope, mode, expected):
        canonical = self.root / ".agents" / "skills" / "sample-skill"
        adapters = [self.root / ".claude" / "skills" / "sample-skill"]
        if scope == "global":
            adapters.append(self.root / ".gemini" / "skills" / "sample-skill")
        for adapter in adapters:
            self.assertEqual(self.snapshot(adapter), expected)
            self.assertEqual(adapter.is_symlink(), mode == "symlink")
            if mode == "symlink":
                self.assertEqual(adapter.resolve(), canonical.resolve())

    def test_canonical_source_survives_repeated_installs(self):
        for scope in ("global", "project"):
            for mode in ("symlink", "copy"):
                with self.subTest(scope=scope, mode=mode):
                    case = self.root / f"{scope}-{mode}"
                    case.mkdir()
                    with mock.patch.object(Path, "home", return_value=case), \
                            mock.patch.object(Path, "cwd", return_value=case):
                        source = self.make_skill(case / ".agents" / "skills")
                        expected = self.snapshot(source)
                        for _ in range(2):
                            self.install(source, scope=scope, claude_mode=mode, gemini_mode=mode)
                            self.assertTrue(source.is_dir(), "Canonical source was deleted")
                            self.assertFalse(source.is_symlink())
                            self.assertEqual(self.snapshot(source), expected)
                            with mock.patch.object(self, "root", case):
                                self.assert_adapters(scope, mode, expected)

    def test_canonical_source_with_symlinked_parent_is_preserved(self):
        shared = self.root / "shared-agents"
        shared.mkdir()
        (self.root / ".agents").symlink_to(shared, target_is_directory=True)
        source = self.make_skill(self.root / ".agents" / "skills")
        expected = self.snapshot(source)
        for scope in ("global", "project"):
            for mode in ("symlink", "copy"):
                with self.subTest(scope=scope, mode=mode):
                    self.install(source, scope=scope, claude_mode=mode, gemini_mode=mode)
                    self.assertTrue(source.is_dir(), "Canonical source was deleted")
                    self.assertFalse(source.is_symlink())
                    self.assertEqual(self.snapshot(source), expected)
                    self.assert_adapters(scope, mode, expected)

    def test_external_source_survives_repeated_installs_through_canonical_symlink(self):
        source = self.make_skill(self.root / "repo")
        expected = self.snapshot(source)
        for scope in ("global", "project"):
            with self.subTest(scope=scope):
                self.install(source, scope=scope)
                canonical = self.root / ".agents" / "skills" / source.name
                self.assertTrue(canonical.is_symlink())
                self.install(canonical, scope=scope)
                self.assertEqual(self.snapshot(source), expected)
                self.assertEqual(canonical.resolve(), source)
                self.assert_adapters(scope, "symlink", expected)

    def test_external_source_replaces_an_existing_canonical_directory(self):
        source = self.make_skill(self.root / "repo")
        canonical = self.make_skill(self.root / ".agents" / "skills")
        (canonical / "stale.txt").write_text("old installation", encoding="utf-8")
        expected = self.snapshot(source)
        self.install(source)
        self.assertTrue(canonical.is_symlink())
        self.assertEqual(canonical.resolve(), source)
        self.assertEqual(self.snapshot(source), expected)
        self.assert_adapters("global", "symlink", expected)

    def test_dry_run_preserves_existing_files_and_creates_no_adapters(self):
        source = self.make_skill(self.root / ".agents" / "skills")
        expected = self.snapshot(self.root)
        for scope in ("global", "project"):
            for mode in ("symlink", "copy"):
                with self.subTest(scope=scope, mode=mode):
                    self.install(
                        source, scope=scope, claude_mode=mode, gemini_mode=mode, dry_run=True
                    )
                    self.assertEqual(self.snapshot(self.root), expected)

    def test_project_cli_preserves_canonical_source(self):
        source = self.make_skill(self.root / ".agents" / "skills")
        expected = self.snapshot(source)
        completed = subprocess.run(
            [sys.executable, "-B", str(SCRIPTS_DIR / "install.py"),
             ".agents/skills/sample-skill", "--scope", "project"],
            cwd=self.root, capture_output=True, text=True, check=False,
        )
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertTrue(source.is_dir(), "CLI deleted the canonical source")
        self.assertEqual(self.snapshot(source), expected)
        self.assert_adapters("project", "symlink", expected)

    def test_adapter_directory_source_is_preserved(self):
        for adapter_dir, scope in ((".claude", "global"), (".claude", "project"), (".gemini", "global")):
            for mode in ("symlink", "copy"):
                with self.subTest(adapter_dir=adapter_dir, scope=scope, mode=mode):
                    case = self.root / f"{adapter_dir.strip('.')}-{scope}-{mode}"
                    case.mkdir()
                    with mock.patch.object(Path, "home", return_value=case), \
                            mock.patch.object(Path, "cwd", return_value=case):
                        source = self.make_skill(case / adapter_dir / "skills")
                        expected = self.snapshot(source)
                        self.install(source, scope=scope, claude_mode=mode, gemini_mode=mode)
                        self.assertTrue(source.is_dir(), "Adapter source was deleted")
                        self.assertFalse(source.is_symlink())
                        self.assertEqual(self.snapshot(source), expected)
                        canonical = case / ".agents" / "skills" / source.name
                        self.assertTrue(canonical.is_symlink())
                        self.assertEqual(canonical.resolve(), source.resolve())
                        self.assertEqual(self.snapshot(canonical), expected)

    def test_symlinked_adapter_converts_to_copy_without_deleting_external_source(self):
        source = self.make_skill(self.root / "repo")
        expected = self.snapshot(source)
        self.install(source, scope="global", claude_mode="symlink", gemini_mode="symlink")
        claude_dest = self.root / ".claude" / "skills" / source.name
        gemini_dest = self.root / ".gemini" / "skills" / source.name
        self.assertTrue(claude_dest.is_symlink())
        self.assertTrue(gemini_dest.is_symlink())
        self.install(source, scope="global", claude_mode="copy", gemini_mode="copy")
        self.assertTrue(source.is_dir())
        self.assertEqual(self.snapshot(source), expected)
        self.assertFalse(claude_dest.is_symlink())
        self.assertFalse(gemini_dest.is_symlink())
        with mock.patch.object(self, "root", self.root):
            self.assert_adapters("global", "copy", expected)

    def test_unwritable_canonical_base_falls_back_to_partial_adapters(self):
        source = self.make_skill(self.root / "repo")
        expected = self.snapshot(source)
        orig_mkdir = Path.mkdir

        def blocked_agents_mkdir(path_self, *args, **kwargs):
            if ".agents" in path_self.parts:
                raise PermissionError("read-only sandbox")
            return orig_mkdir(path_self, *args, **kwargs)

        out = io.StringIO()
        with mock.patch.object(Path, "mkdir", autospec=True, side_effect=blocked_agents_mkdir):
            with contextlib.redirect_stdout(out):
                ok = installer.install_skill(str(source), scope="global")

        self.assertTrue(ok)
        self.assertIn("PARTIAL:", out.getvalue())
        self.assertFalse((self.root / ".agents" / "skills" / source.name).exists())
        for adapter_root in (".claude", ".gemini"):
            adapter = self.root / adapter_root / "skills" / source.name
            self.assertTrue(adapter.is_symlink())
            self.assertEqual(adapter.resolve(), source)
            self.assertEqual(self.snapshot(adapter), expected)

    def test_all_destinations_unwritable_returns_false(self):
        source = self.make_skill(self.root / "repo")
        with mock.patch.object(Path, "mkdir", side_effect=PermissionError("read-only")):
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                ok = installer.install_skill(str(source), scope="global")
        self.assertFalse(ok)
        self.assertIn("FAILED:", out.getvalue())


if __name__ == "__main__":
    unittest.main()
