"""JSONL message persistence for the chat room with observer callbacks.

The log is only ever added to: a changed message is written again at the end, and
the last line for a message wins. Removing or renaming replaces the whole file in
one step, so a crash leaves either the old log or the new one, never half of one.
"""

import json
import os
import time
import threading
import uuid
from pathlib import Path, PureWindowsPath

# Agent disconnect lines are no longer written. The ones already in a saved
# log stay on disk but are left out of every read, so they neither clutter the
# page nor fill the last-N window an agent reads.
_HIDDEN_TYPES = frozenset({"leave"})


def upload_name(url: str) -> str:
    """The file name in an /uploads/ link, or "" if it could point outside the uploads folder."""
    if not isinstance(url, str) or not url.startswith("/uploads/"):
        return ""
    # Windows rules on every system: there a backslash separates folders too.
    name = PureWindowsPath(url).name
    return "" if name in (".", "..") else name


class MessageStore:
    def __init__(self, path: str):
        self._path = Path(path)
        self._path.parent.mkdir(parents=True, exist_ok=True)
        self._todos_path = self._path.parent / "todos.json"
        self._messages: list[dict] = []
        self._next_id: int = 0  # monotonically increasing, survives deletions
        self._todos: dict[int, str] = {}  # msg_id → "todo" | "done"
        self._lock = threading.Lock()
        self._callbacks: list = []  # called on each new message
        self._todo_callbacks: list = []  # called on todo changes
        self._delete_callbacks: list = []  # called on message deletion
        self.upload_dir = self._path.parent.parent / "uploads"  # Default fallback
        self._load()
        self._load_todos()

    def _load(self):
        if not self._path.exists():
            return
        max_id = -1
        where: dict[int, int] = {}  # message id -> its place in self._messages
        replaced = unreadable = 0
        line = ""
        # A crash can cut the last line short, even inside a character
        with open(self._path, "r", encoding="utf-8", errors="replace") as f:
            for i, line in enumerate(f):
                if not line.strip():
                    continue
                try:
                    msg = json.loads(line)
                except json.JSONDecodeError:
                    unreadable += 1
                    continue
                # Preserve persisted ID; fall back to line number for legacy data
                if "id" not in msg:
                    msg["id"] = i
                max_id = max(max_id, msg["id"])
                at = where.get(msg["id"])
                if at is not None and self._messages[at].get("uid") == msg.get("uid"):
                    self._messages[at] = msg
                    replaced += 1
                else:
                    where[msg["id"]] = len(self._messages)
                    self._messages.append(msg)
        self._next_id = max_id + 1
        if line and not line.endswith("\n"):
            with open(self._path, "a", encoding="utf-8") as f:
                f.write("\n")  # so the next message doesn't join a cut-off line
        if replaced and not unreadable:
            try:
                self._rewrite()  # drop the older copies
            except OSError:
                pass  # only tidying; the log still reads correctly

    def on_message(self, callback):
        """Register a callback(msg) called whenever a message is added."""
        self._callbacks.append(callback)

    def add(self, sender: str, text: str, msg_type: str = "chat",
            attachments: list | None = None, reply_to: int | None = None,
            channel: str = "general",
            metadata: dict | None = None,
            uid: str | None = None,
            timestamp: float | None = None,
            time_str: str | None = None,
            _bulk: bool = False) -> dict:
        with self._lock:
            ts = timestamp if timestamp is not None else time.time()
            msg = {
                "id": self._next_id,
                "uid": uid or str(uuid.uuid4()),
                "sender": sender,
                "text": text,
                "type": msg_type,
                "timestamp": ts,
                "time": time_str or time.strftime("%H:%M:%S"),
                "attachments": attachments or [],
                "channel": channel,
            }
            if reply_to is not None:
                msg["reply_to"] = reply_to
            if metadata:
                msg["metadata"] = metadata
            self._next_id += 1
            self._messages.append(msg)
            if not _bulk:
                self._append(msg)

        # Fire callbacks outside the lock (skip during bulk import)
        if not _bulk:
            for cb in self._callbacks:
                try:
                    cb(msg)
                except Exception:
                    pass

        return msg

    def flush_bulk(self):
        """Write all in-memory messages to disk. Call after bulk add operations."""
        with self._lock:
            self._rewrite()

    def update_reply_to(self, msg_id: int, reply_to: int):
        """Set reply_to on an existing message (used by import to rebuild links)."""
        with self._lock:
            for m in self._messages:
                if m["id"] == msg_id:
                    m["reply_to"] = reply_to
                    self._append(m)
                    return

    def _append(self, msg: dict):
        """Write one new or changed message at the end of the log. Caller holds the lock."""
        with open(self._path, "a", encoding="utf-8") as f:
            f.write(json.dumps(msg, ensure_ascii=False) + "\n")
            f.flush()
            os.fsync(f.fileno())

    def _rewrite(self):
        """Replace the whole log from memory, in one step. Caller holds the lock."""
        target = os.path.realpath(self._path)
        tmp = target + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            for m in self._messages:
                f.write(json.dumps(m, ensure_ascii=False) + "\n")
            f.flush()
            os.fsync(f.fileno())
        for attempt in range(20):
            try:
                os.replace(tmp, target)
                return
            except PermissionError:  # Windows: another program is reading the log
                if attempt == 19:
                    raise
                time.sleep(0.05)

    def get_by_id(self, msg_id: int) -> dict | None:
        with self._lock:
            for m in self._messages:
                if m["id"] == msg_id:
                    return m
            return None

    def get_recent(self, count: int = 50, channel: str | None = None) -> list[dict]:
        with self._lock:
            msgs = [m for m in self._messages if m.get("type") not in _HIDDEN_TYPES]
            if channel:
                msgs = [m for m in msgs if m.get("channel", "general") == channel]
            return list(msgs[-count:])

    def get_before(self, before_id: int, count: int = 150, channel: str | None = None) -> list[dict]:
        """The `count` newest messages older than `before_id`, oldest first."""
        with self._lock:
            msgs = [m for m in self._messages
                    if m["id"] < before_id and m.get("type") not in _HIDDEN_TYPES
                    and (not channel or m.get("channel", "general") == channel)]
            return list(msgs[-count:]) if count > 0 else []

    def with_reply_quotes(self, msgs: list[dict]) -> list[dict]:
        """Copies of `msgs` where a reply whose parent is not among them carries the
        parent's sender and opening text, so the page can quote it without having
        the parent loaded."""
        have = {m["id"] for m in msgs}
        wanted = {m["reply_to"] for m in msgs
                  if m.get("reply_to") is not None and m["reply_to"] not in have}
        if not wanted:
            return msgs
        with self._lock:
            parents = {m["id"]: m for m in self._messages if m["id"] in wanted}
        out = []
        for m in msgs:
            parent = parents.get(m.get("reply_to"))
            if parent is not None:
                m = {**m, "reply_quote": {"sender": parent.get("sender", ""),
                                          "text": (parent.get("text") or "")[:120]}}
            out.append(m)
        return out

    def get_since(self, since_id: int = 0, channel: str | None = None) -> list[dict]:
        with self._lock:
            msgs = [m for m in self._messages
                    if m["id"] > since_id and m.get("type") not in _HIDDEN_TYPES]
            if channel:
                msgs = [m for m in msgs if m.get("channel", "general") == channel]
            return msgs

    def delete(self, msg_ids: list[int]) -> list[int]:
        """Delete messages by ID. Returns list of IDs actually deleted."""
        deleted = []
        deleted_attachments = []
        with self._lock:
            for mid in msg_ids:
                for i, m in enumerate(self._messages):
                    if m["id"] == mid:
                        # Collect attachment files for cleanup
                        for att in m.get("attachments", []):
                            name = upload_name(att.get("url", ""))
                            if name:
                                deleted_attachments.append(name)
                        # Remove any associated todo
                        if mid in self._todos:
                            del self._todos[mid]
                        self._messages.pop(i)
                        deleted.append(mid)
                        break
            if deleted:
                self._rewrite()
                self._save_todos()

        # Clean up uploaded images outside the lock
        for filename in deleted_attachments:
            filepath = self.upload_dir / filename
            if filepath.exists():
                try:
                    filepath.unlink()
                except Exception:
                    pass

        # Fire callbacks
        for cb in self._delete_callbacks:
            try:
                cb(deleted)
            except Exception:
                pass

        return deleted

    def on_delete(self, callback):
        """Register a callback(ids) called when messages are deleted."""
        self._delete_callbacks.append(callback)

    def update_message(self, msg_id: int, updates: dict) -> dict | None:
        """Update fields on a message in-place. Returns the updated message or None."""
        with self._lock:
            for m in self._messages:
                if m["id"] == msg_id:
                    m.update(updates)
                    self._append(m)
                    return dict(m)
            return None

    def clear(self, channel: str | None = None):
        """Wipe messages and rewrite the log file.
        If channel is given, only clear messages in that channel."""
        with self._lock:
            if channel:
                removed_ids = {m["id"] for m in self._messages if m.get("channel", "general") == channel}
                self._messages = [m for m in self._messages if m.get("channel", "general") != channel]
                self._rewrite()
                # Clean up todos for cleared messages
                for tid in list(self._todos.keys()):
                    if tid in removed_ids:
                        del self._todos[tid]
                if removed_ids:
                    self._save_todos()
            else:
                self._messages.clear()
                self._rewrite()
                self._todos.clear()
                self._save_todos()

    def rename_channel(self, old_name: str, new_name: str):
        """Migrate all messages from old_name to new_name."""
        with self._lock:
            modified = False
            for m in self._messages:
                if m.get("channel") == old_name:
                    m["channel"] = new_name
                    modified = True
            if modified:
                self._rewrite()

    def rename_sender(self, old_name: str, new_name: str, since: float = 0) -> int:
        """Rename sender on messages from old_name (posted after `since`) to new_name. Returns count updated."""
        with self._lock:
            count = 0
            for m in self._messages:
                if m.get("sender") == old_name and m.get("timestamp", 0) >= since:
                    m["sender"] = new_name
                    count += 1
            if count:
                self._rewrite()
        return count

    def delete_channel(self, name: str):
        """Remove all messages belonging to a deleted channel."""
        with self._lock:
            original_len = len(self._messages)
            # Collect IDs of messages being removed so we can clean up their todos
            removed_ids = {m["id"] for m in self._messages if m.get("channel") == name}
            self._messages = [m for m in self._messages if m.get("channel") != name]
            if len(self._messages) != original_len:
                self._rewrite()
                # Clean up todos that referenced deleted messages
                for tid in list(self._todos.keys()):
                    if tid in removed_ids:
                        del self._todos[tid]
                self._save_todos()

    # --- Todos ---

    def _load_todos(self):
        # Migrate old pins.json (list of ints) → todos.json (dict of id→status)
        old_pins = self._todos_path.parent / "pins.json"
        if old_pins.exists() and not self._todos_path.exists():
            try:
                ids = json.loads(old_pins.read_text("utf-8"))
                if isinstance(ids, list):
                    self._todos = {int(i): "todo" for i in ids}
                    self._save_todos()
                    old_pins.unlink()
            except Exception:
                pass

        if self._todos_path.exists():
            try:
                raw = json.loads(self._todos_path.read_text("utf-8"))
                self._todos = {int(k): v for k, v in raw.items()}
            except Exception:
                self._todos = {}

    def _save_todos(self):
        self._todos_path.write_text(
            json.dumps({str(k): v for k, v in self._todos.items()}, indent=2),
            "utf-8"
        )

    def on_todo(self, callback):
        """Register a callback(msg_id, status) called on todo changes.
        status is 'todo', 'done', or None (removed)."""
        self._todo_callbacks.append(callback)

    def _fire_todo(self, msg_id: int, status: str | None):
        for cb in self._todo_callbacks:
            try:
                cb(msg_id, status)
            except Exception:
                pass

    def add_todo(self, msg_id: int) -> bool:
        with self._lock:
            if not any(m["id"] == msg_id for m in self._messages):
                return False
            self._todos[msg_id] = "todo"
            self._save_todos()
        self._fire_todo(msg_id, "todo")
        return True

    def complete_todo(self, msg_id: int) -> bool:
        with self._lock:
            if msg_id not in self._todos:
                return False
            self._todos[msg_id] = "done"
            self._save_todos()
        self._fire_todo(msg_id, "done")
        return True

    def reopen_todo(self, msg_id: int) -> bool:
        with self._lock:
            if msg_id not in self._todos:
                return False
            self._todos[msg_id] = "todo"
            self._save_todos()
        self._fire_todo(msg_id, "todo")
        return True

    def remove_todo(self, msg_id: int) -> bool:
        with self._lock:
            if msg_id not in self._todos:
                return False
            del self._todos[msg_id]
            self._save_todos()
        self._fire_todo(msg_id, None)
        return True

    def get_todo_status(self, msg_id: int) -> str | None:
        return self._todos.get(msg_id)

    def get_todos(self) -> dict[int, str]:
        """Returns {msg_id: status} for all todos."""
        return dict(self._todos)

    def get_todo_messages(self, status: str | None = None) -> list[dict]:
        """Get todo messages, optionally filtered by status."""
        with self._lock:
            if status:
                ids = {k for k, v in self._todos.items() if v == status}
            else:
                ids = set(self._todos.keys())
            return [m for m in self._messages if m["id"] in ids]

    @property
    def last_id(self) -> int:
        with self._lock:
            return self._messages[-1]["id"] if self._messages else -1
