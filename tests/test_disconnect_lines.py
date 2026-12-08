"""Agent disconnect lines are gone: old ones in a saved log are hidden from readers."""
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from store import MessageStore


class LegacyDisconnectLineTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = str(Path(tmp.name) / "messages.jsonl")
        self.store = MessageStore(self.path)

    def _fill(self):
        """One real message, then a run of disconnect lines longer than a default read."""
        first = self.store.add("user", "the actual question", channel="work")
        for _ in range(30):
            self.store.add("claude", "claude disconnected", msg_type="leave", channel="work")
        last = self.store.add("claude", "the answer", channel="work")
        return first, last

    def test_recent_window_holds_real_messages_only(self):
        first, last = self._fill()
        recent = self.store.get_recent(20, channel="work")
        self.assertEqual([m["id"] for m in recent], [first["id"], last["id"]])

    def test_since_skips_disconnect_lines(self):
        first, last = self._fill()
        since = self.store.get_since(first["id"])
        self.assertEqual([m["id"] for m in since], [last["id"]])

    def test_lines_stay_in_the_saved_log(self):
        self._fill()
        reloaded = MessageStore(self.path)
        self.assertEqual(len(reloaded._messages), 32)
        self.assertEqual(len(reloaded.get_recent(100)), 2)


if __name__ == "__main__":
    unittest.main()
