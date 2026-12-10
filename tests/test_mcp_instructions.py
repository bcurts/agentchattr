"""Claude Code keeps only the first 4,096 characters of an MCP server's instructions.
Anything past that never reaches Claude agents, so the whole text must fit."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import mcp_bridge  # noqa: E402

CLAUDE_CODE_LIMIT = 4096


class InstructionsFitTests(unittest.TestCase):
    def test_whole_text_fits_what_claude_code_keeps(self):
        self.assertLessEqual(len(mcp_bridge._MCP_INSTRUCTIONS), CLAUDE_CODE_LIMIT)

    def test_still_covers_every_tool_it_explains(self):
        text = mcp_bridge._MCP_INSTRUCTIONS
        for name in ("chat_send", "chat_read", "chat_join", "chat_rules", "chat_claim",
                     "chat_summary", "chat_propose_job", "job_id", "[suggestion]"):
            self.assertIn(name, text)


if __name__ == "__main__":
    unittest.main()
