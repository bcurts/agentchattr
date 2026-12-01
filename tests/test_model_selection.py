import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import app
from model_selection import explicit_model_arg, model_options, saved_model


class ModelSelectionTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.options = ["model-a", "vendor/model-b"]
        agents = {
            "codex": {"model_options": self.options},
            "worker": {"type": "api", "model": "initial", "model_options": self.options},
            "other": {},
        }
        self.config = {"server": {"data_dir": str(self.root)}, "agents": agents}
        for key, value in (("config", self.config), ("room_settings", {"font": "sans"})):
            handle = patch.object(app, key, value)
            handle.start()
            self.addCleanup(handle.stop)

    def test_room_and_wrappers_share_choices_without_overwriting_other_agents(self):
        self.assertEqual(saved_model(self.root, "codex", self.options), "")
        self.assertTrue(app.set_model_preference("worker", "vendor/model-b"))
        self.assertTrue(app.set_model_preference("codex", "model-a"))
        controls = app._public_settings()["model_controls"]
        self.assertNotIn("other", controls)
        self.assertFalse(controls["codex"]["api"])
        self.assertTrue(controls["worker"]["api"])
        self.assertEqual(controls["worker"]["default"], "initial")
        self.assertEqual(controls["codex"]["selected"], "model-a")
        app.room_settings.clear()
        app._load_settings()
        self.assertEqual(app.room_settings["font"], "sans")
        self.assertTrue(app.set_model_preference("codex", ""))
        self.assertEqual(saved_model(self.root, "codex", self.options), "")
        self.assertEqual(saved_model(self.root, "worker", self.options), "vendor/model-b")

    def test_unconfigured_or_removed_options_are_ignored(self):
        for name, value in (("other", ""), ("unknown", "model-a"), ("codex", "custom"),
                            ("codex", []), (None, "model-a")):
            self.assertFalse(app.set_model_preference(name, value))
        self.assertTrue(app.set_model_preference("codex", "model-a"))
        self.options.remove("model-a")
        self.assertEqual(app._public_settings()["model_controls"]["codex"]["selected"], "")
        self.assertEqual(saved_model(self.root, "codex", self.options), "")

    def test_malformed_config_and_settings(self):
        self.assertEqual(model_options({"model_options": "not-an-array"}), [])
        self.assertEqual(model_options({"model_options": [None, "a", "a", {}, "--flag", ""]}), ["a"])
        (self.root / "settings.json").write_text(json.dumps({"model_preferences": []}))
        self.assertEqual(saved_model(self.root, "codex", self.options), "")

    def test_explicit_model_flags_override_room_selection(self):
        for args in (["-m", "id"], ["--model", "id"], ["--model=id"], ["-mid"]):
            self.assertTrue(explicit_model_arg(args))
        self.assertFalse(explicit_model_arg(["--verbose", "--model-provider", "local"]))
