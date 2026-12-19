import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from router import Router


class LoopGuardTests(unittest.TestCase):
    def bounce(self, router, times):
        pairs = [("claude", "@codex hi", "codex"), ("codex", "@claude hi", "claude")]
        return sum(router.get_targets(s, t) == [to] for s, t, to in (pairs[i % 2] for i in range(times)))

    def test_pauses_after_the_limit(self):
        router = Router(["claude", "codex"], "none", 4)
        self.assertEqual(self.bounce(router, 10), 4)
        self.assertTrue(router.is_paused())

    def test_zero_never_pauses(self):
        router = Router(["claude", "codex"], "none", 0)
        self.assertEqual(self.bounce(router, 200), 200)
        self.assertFalse(router.is_paused())

    def test_setting_zero_frees_a_paused_channel(self):
        router = Router(["claude", "codex"], "none", 1)
        self.bounce(router, 3)
        self.assertTrue(router.is_paused())
        router.max_hops = 0
        self.assertFalse(router.is_paused())
        self.assertEqual(self.bounce(router, 5), 5)

    def test_turning_it_back_on_starts_counting_afresh(self):
        router = Router(["claude", "codex"], "none", 0)
        self.bounce(router, 20)
        router.set_max_hops(4)
        self.assertEqual(self.bounce(router, 10), 4)


if __name__ == "__main__":
    unittest.main()
