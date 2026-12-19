"""'@codex //compact' types /compact into that agent's terminal, and nothing else ever does."""
import json
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

import app
import wrapper
from agents import AgentTrigger
from test_unclear_tags import RoomTestCase


class DirectCommandTests(RoomTestCase):
    def typed_by(self, text, sender="Ben"):
        """(agent, text typed into its terminal) for each agent that gets a raw command."""
        self.woken_by(text, sender)
        return [(c.args[0], c.kwargs["prompt"]) for c in app.agents.trigger.await_args_list if c.kwargs.get("raw")]

    def test_a_command_goes_to_that_agent_exactly_as_written(self):
        self.start("claude", "claude", "codex")
        self.assertEqual(self.typed_by("@codex //compact"), [("codex", "/compact")])
        self.assertEqual(self.typed_by("@claude-2 //goal finish the page "), [("claude-2", "/goal finish the page")])

    def test_ordinary_messages_are_never_typed_in(self):
        self.start("claude", "claude", "codex")
        for text in ("@codex can you look at this?\n//todo fix this later", "@codex what does //clear do?",
                     "@codex //todo one\nreturn x", "@codex // a comment", "@codex see https://a.com/b",
                     "@codex /compact", "//compact"):
            self.assertEqual(self.typed_by(text), [], text)

    def test_never_to_several_agents(self):
        self.start("claude", "claude", "codex")
        for text in ("@claude //clear", "@all //clear", "@claude-1 @codex //clear"):
            self.assertEqual(self.typed_by(text), [], text)

    def test_agents_cannot_do_it_to_each_other(self):
        self.start("claude", "codex")
        self.assertEqual(self.typed_by("@codex //clear", sender="claude"), [])


class WrapperTests(unittest.TestCase):
    def test_typed_without_role_rules_or_hints_and_without_losing_other_messages(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        trigger = AgentTrigger(None, data_dir=tmp.name)
        trigger.trigger_sync("codex", message="Ben: look", channel="dev")
        trigger.trigger_sync("codex", message="Ben: @codex //compact", channel="dev", prompt="/compact", raw=True)
        queue = Path(tmp.name) / "codex_queue.jsonl"
        self.assertTrue(json.loads(queue.read_text().splitlines()[1])["raw"])
        typed, done = [], threading.Event()

        def inject(text):
            typed.append(text)
            if len(typed) == 2:
                done.set()
                raise SystemExit  # ends the watcher thread

        with patch.object(wrapper, "_fetch_role", return_value="Reviewer"), \
             patch.object(wrapper, "_fetch_active_rules", return_value={"epoch": 1, "rules": ["Be kind"]}), \
             patch.object(wrapper, "_report_rule_sync"):
            watcher = threading.Thread(target=wrapper._queue_watcher, args=(lambda: ("codex", queue), inject),
                                       kwargs={"agent_name": "codex", "is_multi_instance": True}, daemon=True)
            watcher.start()
            self.assertTrue(done.wait(10))
            watcher.join(5)
        self.assertEqual(typed[0], "/compact")
        self.assertIn("read #dev", typed[1])
        self.assertIn("Be kind", typed[1])


if __name__ == "__main__":
    unittest.main()
