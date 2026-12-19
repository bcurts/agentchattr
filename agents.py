"""Agent trigger — writes to queue files picked up by visible worker terminals."""

import json
import logging
import os
import time
from pathlib import Path

log = logging.getLogger(__name__)

# A note nobody picked up in this long is out of date, e.g. left by an agent closed last week.
NOTE_MAX_AGE = 60 * 60
COMMAND_MAX_AGE = 60  # "//clear" was meant for the session that was open then, not a later one


def take_notes(queue_file: Path) -> list[dict]:
    """The notes waiting for an agent, oldest first. Each note is handed out once."""
    taken = queue_file.with_suffix(".taken")  # still there only if a wrapper died while reading it
    if not taken.exists():
        if not queue_file.exists() or queue_file.stat().st_size == 0:
            return []
        # Move the file first, so a note written while we read starts a new file instead of being wiped.
        os.replace(queue_file, taken)
        time.sleep(0.05)  # the server may be finishing a line
    written = taken.stat().st_mtime
    lines = taken.read_text("utf-8", errors="replace").splitlines()
    taken.unlink()
    notes = []
    for line in lines:
        try:
            note = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(note, dict):
            continue
        max_age = COMMAND_MAX_AGE if note.get("raw") else NOTE_MAX_AGE
        if time.time() - note.get("at", written) < max_age:
            notes.append(note)
    return notes


def move_notes(old_file: Path, new_file: Path):
    """Keep the notes of an agent that was renamed before it read them."""
    try:
        notes = take_notes(old_file)
        if notes:
            with open(new_file, "a", encoding="utf-8") as f:
                f.writelines(json.dumps(note) + "\n" for note in notes)
    except OSError as exc:  # the agent's own watcher got there first, or the disk refused
        log.warning("Could not move notes from %s: %s", old_file.name, exc)


class AgentTrigger:
    def __init__(self, registry, data_dir: str = "./data"):
        self._registry = registry
        self._data_dir = Path(data_dir)

    def is_available(self, name: str) -> bool:
        return self._registry.is_registered(name)

    def get_status(self) -> dict:
        from mcp_bridge import is_online, is_active, get_role
        instances = self._registry.get_all()
        return {
            name: {
                "available": is_online(name),
                "busy": is_active(name),
                "label": info["label"],
                "color": info["color"],
                "role": get_role(name),
            }
            for name, info in instances.items()
        }

    async def trigger(self, agent_name: str, message: str = "", channel: str = "general",
                      job_id: int | None = None, **kwargs):
        """Write to the agent's queue file. The worker terminal picks it up."""
        queue_file = self._data_dir / f"{agent_name}_queue.jsonl"
        self._data_dir.mkdir(parents=True, exist_ok=True)

        entry = {
            "at": time.time(),
            "sender": message.split(":")[0].strip() if ":" in message else "?",
            "text": message,
            "time": time.strftime("%H:%M:%S"),
            "channel": channel,
        }
        custom_prompt = kwargs.get("prompt", "")
        if isinstance(custom_prompt, str) and custom_prompt.strip():
            entry["prompt"] = custom_prompt.strip()
            if kwargs.get("raw"):
                entry["raw"] = True  # typed exactly as it is: no role, rules or hints added
        if job_id is not None:
            entry["job_id"] = job_id

        with open(queue_file, "a", encoding="utf-8") as f:
            f.write(json.dumps(entry) + "\n")

        log.info("Queued @%s trigger (ch=%s, job=%s): %s", agent_name, channel, job_id, message[:80])

    def trigger_sync(self, agent_name: str, message: str = "", channel: str = "general",
                     job_id: int | None = None, **kwargs):
        """Synchronous version of trigger — writes to queue file without async."""
        queue_file = self._data_dir / f"{agent_name}_queue.jsonl"
        self._data_dir.mkdir(parents=True, exist_ok=True)

        entry = {
            "at": time.time(),
            "sender": message.split(":")[0].strip() if ":" in message else "?",
            "text": message,
            "time": time.strftime("%H:%M:%S"),
            "channel": channel,
        }
        custom_prompt = kwargs.get("prompt", "")
        if isinstance(custom_prompt, str) and custom_prompt.strip():
            entry["prompt"] = custom_prompt.strip()
            if kwargs.get("raw"):
                entry["raw"] = True  # typed exactly as it is: no role, rules or hints added
        if job_id is not None:
            entry["job_id"] = job_id

        with open(queue_file, "a", encoding="utf-8") as f:
            f.write(json.dumps(entry) + "\n")

        log.info("Queued @%s trigger (ch=%s, job=%s): %s", agent_name, channel, job_id, message[:80])
