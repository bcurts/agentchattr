"""tmux matches a bare session name by prefix. The wrapper must name its own session
exactly, or with 'agentchattr-claude' gone it acts on 'agentchattr-claude-2'."""
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import wrapper_unix  # noqa: E402


@unittest.skipUnless(shutil.which("tmux"), "tmux not installed")
class ExactSessionNameTests(unittest.TestCase):
    def setUp(self):
        # A private tmux server: nothing here can see or touch real sessions.
        self.saved = {k: os.environ.get(k) for k in ("TMUX", "TMUX_PANE", "TMUX_TMPDIR")}
        os.environ.pop("TMUX", None)
        os.environ.pop("TMUX_PANE", None)
        self.tmp = tempfile.mkdtemp(prefix="tmux-exact-")
        os.environ["TMUX_TMPDIR"] = self.tmp
        subprocess.run(["tmux", "new-session", "-d", "-s", "agentchattr-x-2", "sleep 60"], check=True)

    def tearDown(self):
        subprocess.run(["tmux", "kill-server"], capture_output=True)
        for k, v in self.saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_a_name_never_matches_a_longer_session(self):
        self.assertTrue(wrapper_unix._session_exists("agentchattr-x-2"))
        self.assertFalse(wrapper_unix._session_exists("agentchattr-x"))
        self.assertIsNone(wrapper_unix._pane_id("agentchattr-x"), "a wake must not be typed into another session")
        self.assertIsNotNone(wrapper_unix._pane_id("agentchattr-x-2"))


if __name__ == "__main__":
    unittest.main()
