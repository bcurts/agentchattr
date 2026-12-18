"""A message sent while an agent is busy must still reach it on its next read."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import mcp_bridge
from store import MessageStore


class UnreadMessageTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = MessageStore(str(Path(tmp.name) / "log.jsonl"))
        for name, value in {"store": self.store, "registry": None, "router": None, "agents": None,
                            "_cursors": {}, "_CURSORS_FILE": None, "_empty_read_count": {},
                            "_last_read_channel": {}, "_last_read_job_id": {}}.items():
            patcher = patch.object(mcp_bridge, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.post("hello")

    def post(self, text, sender="Ben", channel="dev"):
        return self.store.add(sender, text, channel=channel)

    def read(self, **kwargs):
        raw = mcp_bridge.chat_read(sender="bot", channel="dev", **kwargs)
        if not raw.startswith("["):
            return [], raw
        body, _, note = raw.partition("\n")
        return [m["text"] for m in json.loads(body)], note

    def send(self, text, channel="dev"):
        self.assertIn("Sent", mcp_bridge.chat_send("bot", text, channel=channel))

    def test_a_message_that_arrives_before_the_agent_replies_is_read_next(self):
        self.read()
        self.post("stop, wrong branch")
        self.send("step 1 done")
        self.send("step 2 done")
        self.assertEqual(self.read()[0], ["stop, wrong branch", "step 1 done", "step 2 done"])
        self.assertEqual(self.read()[0], [])

    def test_proposing_a_job_does_not_skip_messages_either(self):
        self.read()
        self.post("wait")
        mcp_bridge.chat_propose_job("bot", "Title", "Body", channel="dev")
        self.assertEqual(self.read()[0][0], "wait")

    def test_an_agent_does_not_read_back_its_own_message(self):
        self.read()
        self.send("done")
        self.assertEqual(self.read()[0], [])

    def test_messages_in_other_channels_do_not_count(self):
        self.read()
        self.post("elsewhere", channel="general")
        self.send("done")
        self.assertEqual(self.read()[0], [])

    def test_posting_before_the_first_read_keeps_the_context(self):
        self.send("hi")
        self.assertEqual(self.read()[0], ["hello", "hi"])

    def test_a_long_backlog_shows_the_newest_and_says_how_to_get_the_rest(self):
        start = self.post("second")["id"]
        self.read()
        for i in range(30):
            self.post(f"m{i}")
        texts, note = self.read()
        self.assertEqual(texts, [f"m{i}" for i in range(10, 30)])
        self.assertIn("10 earlier messages not shown", note)
        self.assertIn(f"since_id={start}, limit=30", note)
        texts, note = self.read(since_id=start, limit=30)
        self.assertEqual((len(texts), note), (30, ""))
        self.assertEqual(self.read()[0], [])


if __name__ == "__main__":
    unittest.main()
