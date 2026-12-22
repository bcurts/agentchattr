"""An agent named after a channel (claude-dev, #dev) gets that channel's plain tags, and no other's."""
import asyncio
import unittest
from unittest.mock import AsyncMock, Mock, patch

import app
import mcp_bridge
from test_unclear_tags import RoomTestCase


class ChannelAgentTests(RoomTestCase):
    def setUp(self):
        super().setUp()
        self.swap(app, "room_settings", {"channels": ["general", "dev", "docs"]})

    def connect(self, *names):
        """Start one Claude per name and rename it on its pill."""
        for name in names:
            self.start("claude")
            newest = max((i for i in app.registry.get_all().values() if i["base"] == "claude"),
                         key=lambda i: i["registered_at"])["name"]
            app.registry.rename(newest, name)
        app.router.update_agents(["claude", "codex", *app.registry.get_all_names()])

    def woken_in(self, channel, text, sender="Ben"):
        app.agents.trigger.reset_mock()
        asyncio.run(app._handle_new_message(app.store.add(sender, text, channel=channel)))
        return sorted(call.args[0] for call in app.agents.trigger.await_args_list)

    def test_a_plain_tag_reaches_the_agent_named_for_the_channel(self):
        self.connect("claude-dev", "claude-docs")
        self.assertEqual(self.woken_in("dev", "@claude look"), ["claude-dev"])
        self.assertEqual(self.woken_in("docs", "@claude look", sender="codex"), ["claude-docs"])
        self.assertEqual(self.notes(), [])

    def test_its_full_name_works_in_every_channel(self):
        self.connect("claude-dev", "claude-docs")
        self.assertEqual(self.woken_in("dev", "@claude-docs come over"), ["claude-docs"])

    def test_all_leaves_out_agents_of_other_channels(self):
        self.connect("claude-dev", "claude-docs", "claude-review")
        self.start("codex")
        self.assertEqual(self.woken_in("dev", "@all look"), ["claude-dev", "claude-review", "codex"])

    def test_a_plain_tag_does_not_wake_the_agent_of_another_channel(self):
        self.connect("claude-docs")
        self.assertEqual(self.woken_in("dev", "@claude look"), [])
        self.assertEqual(self.notes(), ['No claude is connected for #dev, so "claude" tagged nobody. '
                                        "Use a full name: claude-docs."])

    def test_an_agent_without_a_channel_covers_the_rest(self):
        self.connect("claude-dev", "claude-review")
        self.assertEqual(self.woken_in("general", "@claude look"), ["claude-review"])

    def test_a_name_that_matches_no_channel_changes_nothing(self):
        self.connect("claude-review", "claude-cam")
        self.assertEqual(self.woken_in("dev", "@claude look"), [])
        self.assertIn("fits 2 agents", self.notes()[0])
        self.assertEqual(self.woken_in("dev", "@all look"), ["claude-cam", "claude-review"])

    def test_jobs_and_chat_send_follow_the_same_rule(self):
        self.start("codex")
        self.connect("claude-dev", "claude-docs")
        job = app.jobs.create(title="T", job_type="job", channel="dev", created_by="Ben")
        body = Mock(json=AsyncMock(return_value={"text": "@claude look", "sender": "Ben"}))
        app.agents.trigger.reset_mock()
        asyncio.run(app.post_job_message(job["id"], body))
        self.assertEqual([call.args[0] for call in app.agents.trigger.await_args_list], ["claude-dev"])
        with patch.object(mcp_bridge, "_resolve_tool_identity", return_value=("codex", None)):
            self.assertNotIn("Note", mcp_bridge.chat_send("codex", "@claude hi", channel="dev"))
            self.assertIn("No claude is connected for #general",
                          mcp_bridge.chat_send("codex", "@claude hi", channel="general"))


if __name__ == "__main__":
    unittest.main()
