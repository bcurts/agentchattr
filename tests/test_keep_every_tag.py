"""An agent is told about every tag: several at once, while it starts, and while it is renamed."""
import json
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import agents
import wrapper
from agents import AgentTrigger, move_notes, take_notes


class NoteTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.server = AgentTrigger(None, data_dir=tmp.name)
        self.queue = self.dir / "codex_queue.jsonl"

    def tag(self, channel="general", name="codex", **kwargs):
        self.server.trigger_sync(name, message="Ben: look", channel=channel, **kwargs)

    def prompts(self):
        return [text for text, _ in wrapper._prompts_for(take_notes(self.queue))]

    def test_one_tag_reads_as_it_always_did(self):
        self.tag("dev")
        self.tag("dev")
        self.assertEqual(self.prompts(), ["use mcp to read #dev - you're mentioned, take appropriate action and respond"])
        self.tag(job_id=3)
        self.assertEqual(self.prompts(), ["use mcp to read job_id=3 - you're mentioned in a job thread, "
                                          "take appropriate action and respond"])
        self.assertEqual(self.prompts(), [])

    def test_tags_in_several_places_are_all_named(self):
        self.tag("mining")
        self.tag("christmas")
        self.tag(job_id=3)
        prompts = self.prompts()
        self.assertEqual(len(prompts), 1)
        self.assertIn("read #mining, #christmas and job_id=3 -", prompts[0])

    def test_written_prompts_do_not_replace_a_tag_or_each_other(self):
        self.tag("plans", prompt="Your turn")
        self.tag("dev")
        self.tag("news", prompt="Daily summary")
        prompts = self.prompts()
        self.assertEqual([prompts[0], prompts[2]], ["Your turn", "Daily summary"])
        self.assertIn("read #dev", prompts[1])

    def test_nothing_is_lost_while_the_notes_are_being_read(self):
        total, got, stop = 400, [], threading.Event()

        def read():
            while not stop.is_set():
                got.extend(take_notes(self.queue))
            got.extend(take_notes(self.queue))

        with patch.object(agents.log, "info"):
            reader = threading.Thread(target=read)
            reader.start()
            for i in range(total):
                self.tag(f"c{i}")
            stop.set()
            reader.join(10)
        self.assertEqual([n["channel"] for n in got], [f"c{i}" for i in range(total)])

    def test_a_tag_survives_a_crash_while_reading(self):
        self.tag("dev")
        self.queue.rename(self.queue.with_suffix(".taken"))
        self.assertIn("read #dev", self.prompts()[0])

    def test_old_notes_are_dropped(self):
        for age, prompt, raw, kept in ((1800, "", False, 1), (7200, "", False, 0), (300, "/clear", True, 0), (5, "/clear", True, 1)):
            note = {"channel": "dev", "prompt": prompt, "raw": raw, "at": time.time() - age}
            self.queue.write_text(json.dumps(note) + "\nnot json\n", "utf-8")
            self.assertEqual(len(take_notes(self.queue)), kept, note)

    def test_a_renamed_agent_keeps_its_notes(self):
        self.tag("dev")
        self.tag("news", name="codex-cam")
        new = self.dir / "codex-cam_queue.jsonl"
        move_notes(self.queue, new)
        self.assertEqual(sorted(n["channel"] for n in take_notes(new)), ["dev", "news"])
        move_notes(self.queue, new)  # nothing waiting is fine
        self.assertEqual(take_notes(new), [])

    def test_a_tag_sent_while_the_agent_starts_is_typed_once_it_is_up(self):
        self.tag("dev")
        typed, started = [], time.monotonic()
        done = threading.Event()

        def inject(text):
            typed.append((text, time.monotonic() - started))
            done.set()
            raise SystemExit  # ends the watcher thread

        with patch.object(wrapper, "_fetch_role", return_value=""), \
             patch.object(wrapper, "_fetch_active_rules", return_value=None):
            threading.Thread(target=wrapper._queue_watcher, args=(lambda: ("codex", self.queue), inject),
                             kwargs={"start_delay": 1}, daemon=True).start()
            self.assertTrue(done.wait(10))
        self.assertIn("read #dev", typed[0][0])
        self.assertGreater(typed[0][1], 1)


if __name__ == "__main__":
    unittest.main()
