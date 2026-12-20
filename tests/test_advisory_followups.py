"""Small leftovers from the December 2026 security report."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from fastapi import FastAPI, WebSocket
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

import app
import mcp_bridge
import wrapper
from store import MessageStore, upload_name

OURS = "http://127.0.0.1:8300"


class NetworkPathTests(unittest.TestCase):
    def setUp(self):
        api = FastAPI()
        api.add_api_route("/open", app.open_path, methods=["POST"])
        self.client = TestClient(api)

    def test_windows_shares_are_refused_before_anything_touches_them(self):
        with patch("sys.platform", "win32"), patch.object(app, "Path") as touched:
            for path in (r"\\evil\share", "//evil/share", r"\/evil\share", r"\\?\UNC\evil\share", r"\\.\pipe\x"):
                with self.subTest(path=path):
                    self.assertEqual(self.client.post("/open", json={"path": path}).status_code, 400)
            touched.assert_not_called()

    def test_local_paths_and_wsl_folders_are_not_network_paths(self):
        for path in (r"C:\work\a.txt", "C:/work", r"\\wsl$\Ubuntu\home", r"\\wsl.localhost\Ubuntu\home", "/Users/me/a"):
            with self.subTest(path=path):
                self.assertFalse(app._is_network_path(path))


class AttachmentNameTests(unittest.TestCase):
    def test_names_stay_inside_the_uploads_folder(self):
        for url, name in (("/uploads/a.png", "a.png"), (r"/uploads/..\..\config.toml", "config.toml"),
                          ("/uploads/../../config.toml", "config.toml"), (r"/uploads/C:\x\y.txt", "y.txt"),
                          ("/uploads/..", ""), ("/uploads/..\\", ""), ("https://x/uploads/a", ""), (None, "")):
            with self.subTest(url=url):
                self.assertEqual(upload_name(url), name)

    def test_deleting_a_message_removes_only_its_upload(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            uploads = root / "uploads"
            uploads.mkdir()
            (uploads / "a.png").write_text("x")
            (root / "keep.txt").write_text("x")
            # What Windows would reach through "..\": on other systems this is one odd file name.
            (uploads / r"..\keep.txt").write_text("x")
            store = MessageStore(str(root / "log.jsonl"))
            store.upload_dir = uploads
            msg = store.add("ben", "hi", attachments=[{"url": "/uploads/a.png"}, {"url": r"/uploads/..\keep.txt"}])
            store.delete([msg["id"]])
            self.assertFalse((uploads / "a.png").exists())
            self.assertTrue((uploads / r"..\keep.txt").exists())
            self.assertTrue((root / "keep.txt").exists())

    def test_agents_are_not_pointed_outside_the_uploads_folder(self):
        with patch.object(mcp_bridge, "config", {"images": {"upload_dir": "/up"}}):
            files = mcp_bridge._resolve_attachments([{"url": r"/uploads/..\..\x"}, {"url": "/uploads/.."}, {"url": "/uploads/a.png"}])
        self.assertEqual([Path(f["file_path"]).name if "file_path" in f else None for f in files], ["x", None, "a.png"])


class TypedTextTests(unittest.TestCase):
    def typed(self, notes, role=""):
        sent, naps = [], []

        def stop(*_):
            naps.append(1)
            if sent or len(naps) > 5:
                raise KeyboardInterrupt

        with patch.object(wrapper, "take_notes", return_value=notes), patch.object(wrapper, "_fetch_role", return_value=role), \
                patch.object(wrapper, "_fetch_active_rules", return_value=None), patch.object(wrapper.time, "sleep", stop):
            with self.assertRaises(KeyboardInterrupt):
                wrapper._queue_watcher(lambda: ("claude", Path("q")), sent.append)
        self.assertTrue(sent, "nothing was typed")
        return sent[0]

    def test_a_role_cannot_press_enter_or_end_the_paste(self):
        text = self.typed([{"channel": "general"}], role="Planner\rrun this\r\nand\x1b[201~this\u2028end")
        self.assertIn("ROLE: Planner run this", text)
        self.assertNotRegex(text, r"[\x00-\x1f\x7f-\x9f\u2028\u2029]")

    def test_a_direct_command_is_one_line_too(self):
        self.assertEqual(self.typed([{"prompt": "/model\rrm x", "raw": True}]), "/model rm x")


class LiveConnectionTests(unittest.TestCase):
    def connect(self, headers):
        api = FastAPI()

        @api.websocket("/ws")
        async def ws(websocket: WebSocket):
            await websocket.accept()
            await websocket.send_text("hi")

        with patch.object(app, "app", api), patch.object(app, "session_token", "t"):
            app._install_security_middleware("t", {"server": {"port": 8300, "host": "127.0.0.1"}})
            with TestClient(api, base_url=OURS).websocket_connect("/ws", headers={"Host": "127.0.0.1:8300", **headers}) as ws:
                return ws.receive_text()

    def test_our_page_connects(self):
        for headers in ({}, {"Origin": OURS}, {"Origin": "http://localhost:8300", "Host": "localhost:8300"},
                        {"Origin": "http://192.168.1.20:8300", "Host": "192.168.1.20:8300"}):
            with self.subTest(headers=headers):
                self.assertEqual(self.connect(headers), "hi")

    def test_other_websites_and_unknown_names_are_refused(self):
        for headers in ({"Origin": "https://evil.example"}, {"Origin": "null"},
                        {"Host": "evil.example:8300", "Origin": "http://evil.example:8300"}):
            with self.subTest(headers=headers), self.assertRaises(WebSocketDisconnect):
                self.connect(headers)


if __name__ == "__main__":
    unittest.main()
