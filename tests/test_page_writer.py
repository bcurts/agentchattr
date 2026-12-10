"""Each page connection has one writer: messages keep their order, a broadcast never
waits on a slow page, and a page that stops reading is closed."""
import asyncio
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import app  # noqa: E402


class FakeSocket:
    def __init__(self, delay=0.0, block=False):
        self.sent, self.delay, self.block, self.closed = [], delay, block, None

    async def send_text(self, data):
        if self.block:
            await asyncio.Event().wait()  # a page that never reads
        await asyncio.sleep(self.delay)
        self.sent.append(data)

    async def close(self, code=1000, reason=""):
        self.closed = code


class PageWriterTests(unittest.IsolatedAsyncioTestCase):
    async def asyncTearDown(self):
        app.ws_clients.clear()

    async def test_messages_keep_their_order(self):
        ws = FakeSocket(delay=0.001)
        app._attach_page_writer(ws)
        for i in range(50):
            await ws.send_text(str(i))
        await asyncio.sleep(0.2)
        self.assertEqual(ws.sent, [str(i) for i in range(50)])

    async def test_a_slow_page_does_not_hold_up_a_broadcast_to_others(self):
        slow, fast = FakeSocket(block=True), FakeSocket()
        for ws in (slow, fast):
            app._attach_page_writer(ws)
            app.ws_clients.add(ws)
        await asyncio.wait_for(app.broadcast({"id": 1, "text": "hi"}), 1)
        await asyncio.sleep(0.05)
        self.assertEqual(len(fast.sent), 1)

    async def test_a_page_that_stops_reading_is_closed(self):
        ws = FakeSocket(block=True)
        app._attach_page_writer(ws)
        app.ws_clients.add(ws)
        limit = app._PAGE_QUEUE_LIMIT
        app._PAGE_QUEUE_LIMIT = 5
        try:
            with self.assertRaises(RuntimeError):
                for i in range(10):
                    await ws.send_text(str(i))
        finally:
            app._PAGE_QUEUE_LIMIT = limit
        self.assertEqual(ws.closed, 1013)
        self.assertNotIn(ws, app.ws_clients)


if __name__ == "__main__":
    unittest.main()
