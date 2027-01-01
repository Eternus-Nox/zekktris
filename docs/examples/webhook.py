#!/usr/bin/env python3
"""Writes into a Zekktris channel: ZEKKTRIS_WEBHOOK=… python3 webhook.py "Hello" """
import json
import os
import sys
import time
import urllib.error
import urllib.request


def say(content, **more):
    """`more`: username, avatar_url, embeds."""
    request = urllib.request.Request(
        os.environ["ZEKKTRIS_WEBHOOK"],
        data=json.dumps({"content": content, **more}).encode(),
        # Without a name of its own, Python is turned away by some servers.
        headers={"Content-Type": "application/json", "User-Agent": "my-script/1.0"},
    )
    for attempt in range(3):
        try:
            urllib.request.urlopen(request, timeout=20).close()
            return
        except urllib.error.HTTPError as error:
            if error.code != 429 or attempt == 2:
                sys.exit(f"Not sent: {error.code} {error.read().decode()}")
            time.sleep(int(error.headers.get("Retry-After", 5)))


if __name__ == "__main__":
    say(" ".join(sys.argv[1:]), username="Python")
