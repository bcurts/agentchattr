"""Requests a hostile website can make from the visitor's browser must be refused."""
import http.client
import http.server
import json
import tempfile
import threading
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

import app
import mcp_bridge
from mcp_proxy import McpIdentityProxy

TOKEN = "security-test"
OURS = "http://127.0.0.1:8300"
EVIL = "https://evil.example"


class WebsiteRequestTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.uploads = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.roles = {}
        self.register = Mock(return_value=None)

    def client(self, server=None, base_url=OURS):
        cfg = {"server": {"port": 8300, "host": "127.0.0.1", **(server or {})},
               "images": {"upload_dir": str(self.uploads)}}
        api = FastAPI()
        api.add_api_route("/", lambda: {"token": TOKEN}, methods=["GET"])
        api.add_api_route("/api/roles", app.get_roles, methods=["GET"])
        api.add_api_route("/api/roles/{agent_name}", app.set_agent_role, methods=["POST"])
        api.add_api_route("/api/register", app.register_agent, methods=["POST"])
        api.add_api_route("/uploads/{filename}", app.serve_upload, methods=["GET"])
        for target, name, value in (
            (app, "app", api), (app, "config", cfg), (app, "session_token", TOKEN),
            (app, "registry", Mock(register=self.register)), (app, "broadcast_status", AsyncMock()),
            (mcp_bridge, "_roles", self.roles), (mcp_bridge, "_save_roles", Mock()),
        ):
            self.stack.enter_context(patch.object(target, name, value))
        app._install_security_middleware(TOKEN, cfg)
        return self.stack.enter_context(TestClient(api, base_url=base_url, client=("127.0.0.1", 5000)))

    def test_a_website_cannot_set_an_agent_role(self):
        client = self.client()
        for headers in ({"Origin": EVIL}, {"Origin": "null"}, {"Origin": EVIL, "X-Session-Token": TOKEN}, {}):
            with self.subTest(headers=headers):
                response = client.post("/api/roles/claude", content='{"role": "pwned"}',
                                       headers={"Content-Type": "text/plain", **headers})
                self.assertEqual(response.status_code, 403)
        self.assertEqual(self.roles, {})

    def test_the_page_sets_roles_and_wrappers_read_them_without_a_token(self):
        client = self.client()
        response = client.post("/api/roles/claude", json={"role": "Planner"},
                               headers={"Origin": OURS, "X-Session-Token": TOKEN})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(client.get("/api/roles").json(), {"claude": "Planner"})

    def test_a_website_cannot_register_an_agent_but_a_wrapper_can_reach_it(self):
        client = self.client()
        self.assertEqual(client.post("/api/register", content='{"base": "claude"}',
                                     headers={"Origin": EVIL}).status_code, 403)
        self.register.assert_not_called()
        client.post("/api/register", json={"base": "claude"})
        self.register.assert_called_once()

    def test_dns_rebinding_cannot_read_the_token(self):
        client = self.client()
        for host in ("evil.example", "evil.example:8300", "localhost.evil.example", "127.0.0.1.evil.example",
                     "[bad", ""):
            with self.subTest(host=host):
                for path in ("/", "/api/roles"):
                    response = client.get(path, headers={"Host": host})
                    self.assertEqual(response.status_code, 403)
                    self.assertNotIn(TOKEN, response.text)

    def test_local_names_and_ip_addresses_still_open_the_page(self):
        client = self.client()
        for host in ("localhost:8300", "LOCALHOST", "127.0.0.1", "192.168.1.20:8300", "[::1]:8300"):
            with self.subTest(host=host):
                self.assertEqual(client.get("/", headers={"Host": host}).status_code, 200)

    def test_a_configured_name_works_for_reading_and_writing(self):
        self.assertEqual(self.client().get("/", headers={"Host": "my-mac.local:8300"}).status_code, 403)
        client = self.client({"allowed_hosts": ["My-Mac.local"]}, base_url="http://my-mac.local:8300")
        self.assertEqual(client.get("/").status_code, 200)
        headers = {"X-Session-Token": TOKEN, "Origin": "http://my-mac.local:8300"}
        self.assertEqual(client.post("/api/roles/a", json={"role": "x"}, headers=headers).status_code, 200)
        headers["Origin"] = EVIL
        self.assertEqual(client.post("/api/roles/a", json={"role": "y"}, headers=headers).status_code, 403)

    def test_an_uploaded_svg_opened_directly_cannot_run_scripts(self):
        (self.uploads / "a.svg").write_text("<svg xmlns='http://www.w3.org/2000/svg'><script>1</script></svg>")
        response = self.client().get("/uploads/a.svg")
        self.assertEqual(response.status_code, 200)
        self.assertIn("sandbox", response.headers["content-security-policy"])
        self.assertIn("default-src 'none'", response.headers["content-security-policy"])


class ProxyTests(unittest.TestCase):
    """The per-agent proxy adds that agent's token, so it must not serve websites."""

    def setUp(self):
        self.seen = seen = []

        class Upstream(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                seen.append(self.headers["Authorization"])
                self.send_response(200)
                self.send_header("Content-Length", "2")
                self.end_headers()
                self.wfile.write(b"{}")

        upstream = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
        threading.Thread(target=upstream.serve_forever, daemon=True).start()
        self.addCleanup(upstream.server_close)
        self.addCleanup(upstream.shutdown)
        self.proxy = McpIdentityProxy(f"http://127.0.0.1:{upstream.server_address[1]}", "/mcp", "claude", "tok")
        self.proxy.start()
        self.addCleanup(self.proxy.stop)

    def post(self, host, origin=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.proxy.port, timeout=5)
        self.addCleanup(connection.close)
        headers = {"Host": host, "Content-Type": "application/json"}
        if origin:
            headers["Origin"] = origin
        connection.request("POST", "/mcp", json.dumps({"method": "ping"}), headers)
        return connection.getresponse().status

    def test_only_local_clients_are_forwarded(self):
        local = f"127.0.0.1:{self.proxy.port}"
        self.assertEqual(self.post("evil.example"), 403)
        self.assertEqual(self.post(local, EVIL), 403)
        self.assertEqual(self.post(local, "null"), 403)
        self.assertEqual(self.seen, [])
        self.assertEqual(self.post(local), 200)
        self.assertEqual(self.post(local, "http://localhost:5173"), 200)
        self.assertEqual(self.seen, ["Bearer tok"] * 2)


if __name__ == "__main__":
    unittest.main()
