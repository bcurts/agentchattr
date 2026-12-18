"""The server console is quiet by default and AGENTCHATTR_LOG_LEVEL changes that."""
import os
import unittest
from unittest.mock import patch

import run


class LogLevelTests(unittest.TestCase):
    def level(self, value=None):
        with patch.dict(os.environ):
            os.environ.pop("AGENTCHATTR_LOG_LEVEL", None)
            if value is not None:
                os.environ["AGENTCHATTR_LOG_LEVEL"] = value
            return run._log_level()

    def test_quiet_by_default_and_the_variable_overrides_it(self):
        self.assertEqual(self.level(), "warning")
        self.assertEqual(self.level("info"), "info")
        self.assertEqual(self.level(" DEBUG "), "debug")

    def test_an_unknown_level_falls_back_to_quiet(self):
        self.assertEqual(self.level("nonsense"), "warning")
        self.assertEqual(self.level("notset"), "warning")


if __name__ == "__main__":
    unittest.main()
