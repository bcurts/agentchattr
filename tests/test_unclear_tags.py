"""Tagging a family name ("claude") must never wake every agent of that family."""
import asyncio
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

import app
import mcp_bridge


class RoomTestCase(unittest.TestCase):
    """A room with real routing, where waking an agent is only recorded."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        for name in ("store", "rules", "summaries", "jobs", "schedules", "router", "agents", "registry",
                     "session_store", "session_engine", "config", "_event_loop"):
            self.swap(app, name, getattr(app, name))
        with patch.object(app, "_install_security_middleware"), patch.object(app, "_load_settings"), \
             patch.object(app, "_load_hats"), patch.object(app.threading, "Thread"):
            app.configure({"server": {"data_dir": str(Path(tmp.name))},
                           "agents": {"claude": {}, "codex": {}}})
        self.swap(app, "_event_loop", None)
        self.swap(app, "ws_clients", set())
        self.swap(app, "agents", Mock(is_available=Mock(return_value=True), trigger=AsyncMock()))
        for name in ("store", "router", "registry", "jobs"):
            self.swap(mcp_bridge, name, getattr(app, name))
        self.swap(mcp_bridge, "agents", None)
        self.swap(mcp_bridge, "is_online", lambda name: True)

    def swap(self, target, name, value):
        patcher = patch.object(target, name, value)
        patcher.start()
        self.addCleanup(patcher.stop)

    def start(self, *bases):
        for base in bases:
            app.registry.confirm_pending(app.registry.register(base)["name"])
        app.router.update_agents(["claude", "codex", *app.registry.get_all_names()])

    def woken_by(self, text, sender="Ben"):
        app.agents.trigger.reset_mock()
        msg = app.store.add(sender, text, channel="dev")
        asyncio.run(app._handle_new_message(msg))
        return sorted(call.args[0] for call in app.agents.trigger.await_args_list)

    def notes(self):
        return [m["text"] for m in app.store.get_recent(50) if m["sender"] == "system"]


class UnclearTagTests(RoomTestCase):
    def test_a_family_name_wakes_nobody_and_says_which_names_to_use(self):
        self.start("claude", "claude", "codex")
        self.assertEqual(self.woken_by("@claude hello"), [])
        self.assertEqual(self.notes(), ['"claude" fits 2 agents, so it tagged nobody. '
                                        "Use a full name: claude-1, claude-2."])

    def test_a_family_name_still_works_when_only_one_is_running(self):
        self.start("claude", "codex")
        app.registry.rename("claude", "claude-prime", "Prime")
        app.router.update_agents(["claude", "codex", *app.registry.get_all_names()])
        self.assertEqual(self.woken_by("@claude hello"), ["claude-prime"])
        self.assertEqual(self.notes(), [])

    def test_full_names_and_all_still_work(self):
        self.start("claude", "claude", "codex")
        self.assertEqual(self.woken_by("@claude-2 hello"), ["claude-2"])
        self.assertEqual(self.woken_by("@all hello"), ["claude-1", "claude-2", "codex"])
        self.assertEqual(self.woken_by("@claude-1 and not every @claude"), ["claude-1"])
        self.assertEqual(self.notes(), [])

    def test_an_agent_is_told_in_its_own_reply_and_not_in_the_channel(self):
        self.start("claude", "claude", "codex")
        self.assertEqual(self.woken_by('say "@claude //compact"', sender="codex"), [])
        self.assertEqual(self.notes(), [])
        with patch.object(mcp_bridge, "_resolve_tool_identity", return_value=("codex", None)):
            self.assertIn("Use a full name: claude-1, claude-2.", mcp_bridge.chat_send("codex", "@claude hi", channel="dev"))
            self.assertNotIn("Note", mcp_bridge.chat_send("codex", "@claude-1 hi", channel="dev"))

    def test_jobs_follow_the_same_rule(self):
        self.start("claude", "claude")
        job = app.jobs.create(title="T", job_type="job", channel="dev", created_by="Ben")
        body = Mock(json=AsyncMock(return_value={"text": "@claude look", "sender": "Ben"}))
        asyncio.run(app.post_job_message(job["id"], body))
        app.agents.trigger.assert_not_awaited()
        self.assertIn("fits 2 agents", self.notes()[0])


if __name__ == "__main__":
    unittest.main()
