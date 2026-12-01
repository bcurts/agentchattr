"""Room model preferences. Only IDs from the agent's local config are selectable."""
import json
from pathlib import Path


def model_options(agent_cfg: dict) -> list[str]:
    options = agent_cfg.get("model_options")
    if not isinstance(options, list):
        return []
    return list(dict.fromkeys(value for value in options
                              if isinstance(value, str) and value and value == value.strip()
                              and value.isprintable() and not value.startswith("-")))


def saved_model(data_dir: Path, agent: str, options: list[str]) -> str:
    if not options:
        return ""
    try:
        settings = json.loads((data_dir / "settings.json").read_text("utf-8"))
        preferences = settings.get("model_preferences", {})
        value = preferences.get(agent) if isinstance(preferences, dict) else None
    except (OSError, ValueError, AttributeError):
        return ""
    return value if value in options else ""


def explicit_model_arg(args: list[str]) -> bool:
    # These CLIs accept --model VALUE, --model=VALUE, -m VALUE and -mVALUE.
    return any(arg == "--model" or arg.startswith(("--model=", "-m")) for arg in args)
