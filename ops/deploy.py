# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""
Deploy the helper: push HEAD to the fork, then have the seedbox check out
exactly that commit and restart its systemd user services.

    uv run ops/deploy.py            # or: python3 ops/deploy.py

Host comes from $ATOR_SEEDBOX (default: the ssh alias "ator-seedbox"), so the
seedbox's address stays in ~/.ssh/config and out of this public repo.
"""

import os
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
PUSH_REMOTE = os.environ.get("ATOR_PUSH_REMOTE", "github")
PULL_URL = os.environ.get("ATOR_PULL_URL", "https://github.com/MatrixManAtYrService/ATor.git")
SEEDBOX = os.environ.get("ATOR_SEEDBOX", "ator-seedbox")


def git(*args):
    return subprocess.run(["git", "-C", str(REPO), *args], capture_output=True,
                          text=True, check=True).stdout.strip()


def main():
    if git("status", "--porcelain"):
        sys.exit("working tree has uncommitted changes; commit first so the seedbox runs what you see")

    branch = git("rev-parse", "--abbrev-ref", "HEAD")
    if branch == "HEAD":
        sys.exit("detached HEAD; check out a branch to deploy")
    sha = git("rev-parse", "HEAD")

    print(f"pushing {branch} ({sha[:7]}) to {PUSH_REMOTE}")
    subprocess.run(["git", "-C", str(REPO), "push", PUSH_REMOTE, f"HEAD:refs/heads/{branch}"], check=True)

    print(f"deploying to {SEEDBOX}")
    script = (REPO / "ops" / "remote_deploy.sh").read_bytes()
    r = subprocess.run(["ssh", SEEDBOX, "bash", "-s", "--", PULL_URL, sha], input=script)
    sys.exit(r.returncode)


if __name__ == "__main__":
    main()
