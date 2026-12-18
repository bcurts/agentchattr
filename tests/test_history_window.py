"""The page gets only the newest messages per channel and asks for older pages."""

import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from store import MessageStore  # noqa: E402


class HistoryWindowTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.store = MessageStore(os.path.join(self.dir.name, "log.jsonl"))
        for i in range(10):
            self.store.add("a", f"m{i}", channel="x" if i % 2 == 0 else "y")

    def tearDown(self):
        self.dir.cleanup()

    def test_before_returns_newest_older_messages_of_the_channel_oldest_first(self):
        got = self.store.get_before(8, 2, channel="x")
        self.assertEqual([m["id"] for m in got], [4, 6])

    def test_before_the_first_message_is_empty(self):
        self.assertEqual(self.store.get_before(0, 5, channel="x"), [])

    def test_reply_to_an_unloaded_parent_carries_its_opening(self):
        reply = self.store.add("Ben", "agreed", channel="x", reply_to=0)
        window = self.store.get_recent(2, channel="x")
        quoted = self.store.with_reply_quotes(window)
        self.assertEqual(quoted[-1]["id"], reply["id"])
        self.assertEqual(quoted[-1]["reply_quote"], {"sender": "a", "text": "m0"})
        self.assertNotIn("reply_quote", self.store.get_by_id(reply["id"]))  # copies, not the saved message

    def test_reply_to_a_loaded_parent_is_left_alone(self):
        self.store.add("Ben", "agreed", channel="x", reply_to=8)
        window = self.store.get_recent(2, channel="x")
        self.assertNotIn("reply_quote", self.store.with_reply_quotes(window)[-1])


if __name__ == "__main__":
    unittest.main()
