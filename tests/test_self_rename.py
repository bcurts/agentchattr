"""An agent that picks its own name (chat_claim) stays the same agent everywhere, as when a human renames it."""
import asyncio
import json
from unittest.mock import AsyncMock, Mock, patch

import app
import mcp_bridge
from test_unclear_tags import RoomTestCase


class SelfRenameTests(RoomTestCase):
    def setUp(self):
        super().setUp()
        for name in ("_cursors", "_roles"):
            self.swap(mcp_bridge, name, {})
        for name in ("_save_cursors", "_save_roles"):
            self.swap(mcp_bridge, name, Mock())
        self.swap(mcp_bridge, "_resolve_tool_identity", lambda sender, ctx, **kw: (sender, None))  # signed in
        self.start("claude", "claude")
        app.registry.rename("claude-2", "claude-eco")

    def claim(self, sender, name):
        return json.loads(mcp_bridge.chat_claim(sender, name))["confirmed_name"]

    def test_its_posts_place_and_role_follow(self):
        old_post = app.store.add("claude-eco", "ducks are in", channel="dev")
        others = app.store.add("claude-1", "nice", channel="dev")
        mcp_bridge._cursors["claude-eco"] = {"dev": 7}
        mcp_bridge._roles["claude-eco"] = "Builder"
        self.assertEqual(self.claim("claude-eco", "claude-dipper"), "claude-dipper")
        self.assertEqual(app.store.get_by_id(old_post["id"])["sender"], "claude-dipper")
        self.assertEqual(app.store.get_by_id(others["id"])["sender"], "claude-1")
        self.assertEqual(mcp_bridge._cursors, {"claude-dipper": {"dev": 7}})
        self.assertEqual(mcp_bridge._roles, {"claude-dipper": "Builder"})

    def test_a_button_on_an_older_post_reaches_it(self):
        card = app.store.add("claude-eco", "Ship it?", msg_type="decision", channel="dev",
                             metadata={"choices": ["Yes", "No"]})
        self.claim("claude-eco", "claude-dipper")
        asyncio.run(app.resolve_decision(card["id"], Mock(json=AsyncMock(return_value={"choice": "Yes"}))))
        self.assertEqual(app.store.get_recent(1)[0]["text"], "@claude-dipper Yes")

    def test_a_plain_name_only_takes_the_posts_of_this_session(self):
        # "claude-3" goes to whoever starts next, so its older posts were another agent's.
        before = app.store.add("claude-3", "from last week", channel="dev")
        app.store._messages[-1]["timestamp"] -= 7 * 86400
        self.assertEqual(app.registry.register("claude")["name"], "claude-3")
        now = app.store.add("claude-3", "hello", channel="dev")
        self.claim("claude-3", "claude-wren")
        self.assertEqual(app.store.get_by_id(before["id"])["sender"], "claude-3")
        self.assertEqual(app.store.get_by_id(now["id"])["sender"], "claude-wren")

    def test_the_page_hears_of_the_new_name_before_the_new_agent_list(self):
        # The list rebuilds the tag buttons, which would forget what belonged to the old name.
        page = Mock(send_text=AsyncMock())

        async def run():
            with patch.object(app, "_event_loop", asyncio.get_running_loop()), \
                 patch.object(app, "ws_clients", {page}):
                await asyncio.to_thread(self.claim, "claude-eco", "claude-dipper")
                await asyncio.sleep(0.05)
        asyncio.run(run())
        sent = [json.loads(call.args[0]) for call in page.send_text.await_args_list]
        self.assertEqual([e["type"] for e in sent][:2], ["agent_renamed", "agents"])
        self.assertEqual((sent[0]["old_name"], sent[0]["new_name"]), ("claude-eco", "claude-dipper"))
        self.assertIn("claude-dipper", sent[1]["data"])

    def test_keeping_the_same_name_or_a_refused_one_changes_nothing(self):
        post = app.store.add("claude-eco", "hi", channel="dev")
        self.claim("claude-eco", "claude-eco")
        self.assertIn("Error", mcp_bridge.chat_claim("claude-eco", "claude-1"))
        self.assertEqual(app.store.get_by_id(post["id"])["sender"], "claude-eco")
