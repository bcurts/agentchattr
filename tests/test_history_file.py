"""Changing a message adds a line to the log; a crash never costs older messages."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from rules import RuleStore  # noqa: E402
from store import MessageStore  # noqa: E402


class HistoryFileTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "log.jsonl"
        self.store = MessageStore(str(self.path))
        for i in range(5):
            self.store.add("Ben", f"message {i} é")

    def texts(self):
        return [m["text"] for m in MessageStore(str(self.path)).get_recent(99)]

    def test_a_change_is_added_to_the_end_and_wins_after_a_restart(self):
        before = self.path.read_bytes()
        self.store.update_message(1, {"text": "changed"})
        self.store.update_message(1, {"text": "changed twice"})
        after = self.path.read_bytes()
        self.assertTrue(after.startswith(before))
        self.assertEqual(after[len(before):].count(b"\n"), 2)
        self.assertEqual(self.texts(), ["message 0 é", "changed twice", "message 2 é", "message 3 é", "message 4 é"])
        # Opening it dropped the older copies and kept the order and the ids
        self.assertEqual([json.loads(l)["id"] for l in self.path.read_text("utf-8").splitlines()], [0, 1, 2, 3, 4])

    def test_a_deleted_message_does_not_come_back(self):
        self.store.update_message(1, {"text": "changed"})
        self.store.delete([1])
        self.assertEqual(self.texts(), ["message 0 é", "message 2 é", "message 3 é", "message 4 é"])

    def test_a_crash_while_replacing_the_file_keeps_everything(self):
        before = self.path.read_bytes()
        with patch("store.os.replace", side_effect=OSError("power cut")), self.assertRaises(OSError):
            self.store.delete([1])
        self.assertEqual(self.path.read_bytes(), before)

    def test_a_line_cut_short_costs_only_itself(self):
        full = self.path.read_bytes()
        cut = full.rindex("é".encode()) + 1  # in the middle of the é in the last message
        self.path.write_bytes(full[:cut])
        again = MessageStore(str(self.path))
        self.assertEqual(len(again.get_recent(99)), 4)
        again.add("Ben", "after the crash")
        again.update_message(0, {"text": "changed"})
        self.assertEqual(self.texts(), ["changed", "message 1 é", "message 2 é", "message 3 é", "after the crash"])
        self.assertIn(full[:cut], self.path.read_bytes())  # the cut line is not thrown away

    def test_a_busy_file_is_tried_again(self):
        real, calls = os.replace, []
        def busy(a, b):
            calls.append(1)
            if len(calls) < 3:
                raise PermissionError("in use")
            real(a, b)
        with patch("store.os.replace", busy), patch("store.time.sleep"):
            self.store.delete([1])
        self.assertEqual(len(self.texts()), 4)

    def test_old_lines_without_ids_can_be_changed(self):
        self.path.write_text('{"sender": "Ben", "text": "one"}\n{"sender": "Ben", "text": "two"}\n')
        MessageStore(str(self.path)).update_message(1, {"text": "changed"})
        self.assertEqual(self.texts(), ["one", "changed"])


class LongRuleTests(unittest.TestCase):
    def test_rules_are_kept_whole(self):
        with tempfile.TemporaryDirectory() as tmp:
            path, text = str(Path(tmp) / "rules.json"), "word " * 200 + "end"
            rule = RuleStore(path).propose(text, "claude", text)
            self.assertEqual((rule["text"], rule["reason"]), (text, text))
            rules = RuleStore(path)
            rules.edit(rule["id"], text=text + " more")
            rules.activate(rule["id"])
            self.assertEqual(RuleStore(path).active_list()["rules"], [text + " more"])


if __name__ == "__main__":
    unittest.main()
