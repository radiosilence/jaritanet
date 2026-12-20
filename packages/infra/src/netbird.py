"""Initialise NetBird's on-disk keys and its loopback-only first owner."""

import base64
import json
import os
from pathlib import Path
import secrets
import sys
from urllib.request import Request, urlopen


def configure(directory, server):
    config = directory / "config.yaml"
    if config.exists():
        previous = json.loads(config.read_text())["server"]
        server["authSecret"] = previous["authSecret"]
        server["auth"]["sessionCookieEncryptionKey"] = previous["auth"]["sessionCookieEncryptionKey"]
        server["store"]["encryptionKey"] = previous["store"]["encryptionKey"]
    else:
        if any(directory.iterdir()):
            raise RuntimeError("Missing NetBird keys on a non-empty volume")
        server["authSecret"] = base64.b64encode(secrets.token_bytes(32)).decode()
        server["auth"]["sessionCookieEncryptionKey"] = secrets.token_hex(16)
        server["store"]["encryptionKey"] = base64.b64encode(secrets.token_bytes(32)).decode()
    temporary = directory / "config.tmp"
    temporary.write_text(json.dumps({"server": server}))
    temporary.replace(config)


def setup(api, owner):
    def required():
        with urlopen(api + "/instance", timeout=10) as response:
            value = json.load(response)["setup_required"]
        if not isinstance(value, bool):
            raise ValueError("Invalid NetBird setup status")
        return value

    if required():
        request = Request(api + "/setup", data=owner.read_bytes(),
                          headers={"Content-Type": "application/json"})
        with urlopen(request, timeout=30):
            pass
        if required():
            raise RuntimeError("NetBird still requires an owner")


if __name__ == "__main__":
    os.umask(0o077)
    if sys.argv[1] == "configure":
        configure(Path("/var/lib/netbird"), json.loads(sys.argv[2]))
    elif sys.argv[1] == "owner":
        setup(sys.argv[2], Path("/setup/owner.json"))
    else:
        sys.exit("Unknown NetBird init step")
