"""A busy agent gets one wake for the mentions that pile up, and never loses one."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import agents
import wrapper


class Done(BaseException):
    """Ends the watcher's endless loop; its own `except Exception` lets this through."""


class Clock:
    """Stands in for the time module: sleeping advances it, and a script runs as it passes."""

    def __init__(self, until, script):
        self.now, self.until, self.script = 0.0, until, sorted(script, key=lambda s: s[0])

    def sleep(self, seconds):
        self.now += seconds
        while self.script and self.script[0][0] <= self.now:
            self.script.pop(0)[1]()
        if self.now >= self.until:
            raise Done

    def time(self):
        return 1_000_000 + self.now

    def monotonic(self):
        return self.now


class WakeGateTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.queue = Path(tmp.name) / "codex_queue.jsonl"
        self.busy = False
        self.wakes = []  # (seconds, prompt)

    def mention(self, channel="general", **extra):
        def send():
            note = {"at": self.clock.time(), "channel": channel, **extra}
            with open(self.queue, "a", encoding="utf-8") as f:
                f.write(json.dumps(note) + "\n")
        return send

    def set_busy(self, value):
        return lambda: setattr(self, "busy", value)

    def run_watcher(self, script, *, until, hold=180):
        self.clock = Clock(until, script)
        with patch.object(wrapper, "time", self.clock), patch.object(agents, "time", self.clock), \
                patch.object(wrapper, "_fetch_role", lambda *a: ""), \
                patch.object(wrapper, "_fetch_active_rules", lambda *a: None):
            with self.assertRaises(Done):
                wrapper._queue_watcher(
                    lambda: ("codex", self.queue),
                    lambda text: self.wakes.append((self.clock.now, text)),
                    is_busy_fn=lambda: self.busy, wake_hold_seconds=hold)
        return self.wakes

    def test_busy_agent_gets_one_wake_when_it_goes_idle(self):
        wakes = self.run_watcher(
            [(0, self.set_busy(True)), (2, self.mention()), (20, self.mention()),
             (40, self.mention("review")), (60, self.mention()), (90, self.set_busy(False))],
            until=150)
        self.assertEqual(len(wakes), 1)
        self.assertGreaterEqual(wakes[0][0], 90)
        self.assertIn("#general and #review", wakes[0][1])

    def test_mention_while_idle_is_typed_within_one_poll(self):
        wakes = self.run_watcher([(5, self.mention())], until=30)
        self.assertEqual(len(wakes), 1)
        self.assertLessEqual(wakes[0][0] - 5, 1.5)  # one poll plus the pause before typing

    def test_mention_during_work_and_one_after_it_are_both_delivered(self):
        wakes = self.run_watcher(
            [(0, self.set_busy(True)), (5, self.mention("during")), (30, self.set_busy(False)),
             (60, self.mention("after"))],
            until=90)
        self.assertEqual(len(wakes), 2)
        self.assertIn("#during", wakes[0][1])
        self.assertIn("#after", wakes[1][1])

    def test_stuck_busy_agent_is_woken_after_the_cap(self):
        wakes = self.run_watcher(
            [(0, self.set_busy(True)), (10, self.mention()), (50, self.mention())], until=600)
        self.assertEqual(len(wakes), 1)
        self.assertTrue(190 <= wakes[0][0] <= 192, wakes)

    def test_cap_of_zero_types_every_mention_at_once(self):
        wakes = self.run_watcher(
            [(0, self.set_busy(True)), (5, self.mention()), (20, self.mention()),
             (40, self.mention())], until=60, hold=0)
        self.assertEqual(len(wakes), 3)

    def test_direct_command_is_not_held_until_it_expires(self):
        wakes = self.run_watcher(
            [(0, self.set_busy(True)), (5, self.mention(prompt="/compact", raw=True))], until=30)
        self.assertEqual([text for _, text in wakes], ["/compact"])
        self.assertLess(wakes[0][0], 10)


if __name__ == "__main__":
    unittest.main()
