"""Maintainer smoke tests. Run on a host with Python, Node, Bash and a C compiler."""
from pathlib import Path
import subprocess
import tempfile
import unittest


class Recipes(unittest.TestCase):
    def test_positive_and_negative_controls(self):
        cases = [
            ("example.py", "assert 2 + 2 == EXPECTED", ["python3", "example.py"], "AssertionError"),
            ("example.cjs", 'require("node:assert/strict").equal(2+2,EXPECTED)',
             ["node", "example.cjs"], "ERR_ASSERTION"),
            ("example.sh", "test $((2+2)) -eq EXPECTED", ["bash", "example.sh"], ""),
            ("migration.py", """import sqlite3
db = sqlite3.connect(':memory:')
db.execute('create table data(i integer unique)')
db.execute('insert into data values (5),(EXPECTED)')
""", ["python3", "migration.py"], "UNIQUE constraint failed"),
            ("example.c", "int main(void){return 2+2!=EXPECTED;}", ["./example"], ""),
        ]
        with tempfile.TemporaryDirectory() as work:
            for name, source, command, diagnostic in cases:
                for value, status in [(4, 0), (5, 1)]:
                    with self.subTest(name=name, value=value):
                        Path(work, name).write_text(source.replace("EXPECTED", str(value)))
                        if name.endswith(".c"):
                            subprocess.run(["cc", "-Wall", "-Werror", name, "-o", "example"],
                                           cwd=work, check=True)
                        result = subprocess.run(command, cwd=work, capture_output=True, text=True)
                        self.assertEqual(result.returncode, status, result.stderr)
                        if status and diagnostic:
                            self.assertIn(diagnostic, result.stderr)


if __name__ == "__main__":
    unittest.main()
