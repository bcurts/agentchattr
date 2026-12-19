"""Archived channels are only put away: they keep their messages and can come back."""
import asyncio
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from fastapi import WebSocketDisconnect

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import app  # noqa: E402
import mcp_bridge  # noqa: E402
from store import MessageStore  # noqa: E402


class ChannelArchiveTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.file = Path(tmp.name) / "settings.json"
        self.store = MessageStore(str(Path(tmp.name) / "log.jsonl"))
        self.store.add("Ben", "keep me", channel="old")
        empty = Mock()
        empty.list_all.return_value = []
        agents, router = Mock(), Mock()
        agents.get_status.return_value = {}
        router.is_paused.return_value = False
        self.settings = {"channels": ["general", "work", "old"], "history_limit": "all"}
        for name, value in {"store": self.store, "rules": empty, "jobs": empty, "schedules": empty,
                            "registry": None, "config": {}, "agents": agents, "router": router,
                            "room_settings": self.settings, "session_token": "test", "ws_clients": set(),
                            "_settings_path": lambda: self.file}.items():
            p = patch.object(app, name, value)
            p.start()
            self.addCleanup(p.stop)
        if hasattr(app, "agent_hats"):
            p = patch.object(app, "agent_hats", {})
            p.start()
            self.addCleanup(p.stop)
        p = patch.object(mcp_bridge, "room_settings", self.settings)
        p.start()
        self.addCleanup(p.stop)

    def send(self, **event):
        """Send one event the way the page does; returns what the page was sent."""
        frames, todo = [], [json.dumps(event)]

        class Socket:
            query_params = {"token": "test"}
            async def accept(self): pass
            async def send_text(self, raw): frames.append(json.loads(raw))
            async def receive_text(self):
                if not todo:
                    raise WebSocketDisconnect()
                return todo.pop()
        asyncio.run(app.websocket_endpoint(Socket()))
        return frames

    def archive(self, *names):
        return self.send(type="channel_reorder", channels=list(self.settings["channels"]), archived=list(names))

    def test_an_archived_channel_keeps_its_messages_and_comes_back(self):
        self.archive("old")
        self.assertEqual(json.loads(self.file.read_text())["archived_channels"], ["old"])
        frames = self.send(type="none")  # a page opened later
        self.assertIn("keep me", [m["text"] for f in frames if f["type"] == "history" for m in f["messages"]])
        self.assertEqual(json.loads(mcp_bridge.chat_channels()), ["general", "work"])
        self.archive()
        self.assertEqual(self.settings["archived_channels"], [])
        self.assertEqual(json.loads(mcp_bridge.chat_channels()), ["general", "work", "old"])

    def test_reordering_from_a_page_that_knows_nothing_of_archive_keeps_it(self):
        self.archive("old")
        self.send(type="channel_reorder", channels=["work", "general", "old"])
        self.assertEqual(self.settings["channels"], ["work", "general", "old"])
        self.assertEqual(self.settings["archived_channels"], ["old"])

    def test_general_and_unknown_names_cannot_be_archived(self):
        self.archive("general", "nope", "old", "old")
        self.assertEqual(self.settings["archived_channels"], ["old"])
        self.send(type="channel_reorder", channels=["general", "work", "old"], archived="old")
        self.assertEqual(self.settings["archived_channels"], [])

    def test_renaming_and_deleting_follow_through(self):
        self.archive("old", "work")
        self.send(type="channel_rename", old_name="old", new_name="older")
        self.assertEqual(self.settings["archived_channels"], ["older", "work"])
        self.assertEqual([m["text"] for m in self.store.get_recent(9, channel="older")], ["keep me"])
        self.send(type="channel_delete", name="older")
        self.assertEqual(self.settings["archived_channels"], ["work"])

    def test_a_hand_edited_settings_file_is_tidied(self):
        self.file.write_text(json.dumps({"channels": ["general", "work"], "archived_channels": ["gone", 3, "work"]}))
        with patch.object(app, "room_settings", {}):
            app._load_settings()
            self.assertEqual(app.room_settings["archived_channels"], ["work"])


if __name__ == "__main__":
    unittest.main()
