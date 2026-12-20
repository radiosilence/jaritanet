import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from netbird import configure, setup


class NetBirdTest(unittest.TestCase):
    @patch("netbird.urlopen")
    def test_owner(self, http):
        owner = Path("owner.json")
        http.side_effect = [io.BytesIO(b'{"extra":1, "setup_required":true}'),
                            io.BytesIO(), io.BytesIO(b'{"setup_required":false}')]
        with patch.object(Path, "read_bytes", return_value=b"{}"):
            setup("http://localhost/api", owner)
        self.assertEqual(http.call_args_list[1].args[0].full_url, "http://localhost/api/setup")
        http.side_effect = [io.BytesIO(b'{"setup_required":false,"extra":42}')]
        setup("http://localhost/api", owner)
        for response in (b'{}', b'{"setup_required":"false"}', b'{"setup_required":null}'):
            http.side_effect = [io.BytesIO(response)]
            with self.assertRaises((KeyError, ValueError)):
                setup("http://localhost/api", owner)
        http.side_effect = [io.BytesIO(b'{"setup_required":true}'), io.BytesIO(),
                            io.BytesIO(b'{"setup_required":true}')]
        with patch.object(Path, "read_bytes", return_value=b"{}"), self.assertRaises(RuntimeError):
            setup("http://localhost/api", owner)

    def test_keys(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            config = directory / "config.yaml"
            configure(directory, {"store": {}, "auth": {}})
            original = json.loads(config.read_text())["server"]
            (directory / "store.db").touch()
            configure(directory, {"store": {}, "auth": {}, "stunPorts": [3479]})
            self.assertEqual(json.loads(config.read_text())["server"], {**original, "stunPorts": [3479]})
            config.unlink()
            with self.assertRaises(RuntimeError):
                configure(directory, {"store": {}, "auth": {}})


if __name__ == "__main__":
    unittest.main()
