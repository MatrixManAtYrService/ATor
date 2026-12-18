#!/usr/bin/env bash
# Runs ON the seedbox (piped over ssh by ops/deploy.py).
# Usage: bash -s -- <repo-url> <sha>
set -euo pipefail

REPO_URL=$1
SHA=$2
DIR="$HOME/ATor"
BIN="$HOME/.local/bin"
UNITS="$HOME/.config/systemd/user"
ENVFILE="$HOME/.config/ator/r2.env"
SERVICE=ator-live.service

say() { printf '\033[1;34m[seedbox]\033[0m %s\n' "$*"; }

# Tooling (no root needed)
if [ ! -x "$BIN/uv" ]; then
  say "installing uv"
  curl -LsSf https://astral.sh/uv/install.sh | env UV_NO_MODIFY_PATH=1 sh
fi

# Code. Cycles write swarm_triage.{csv,json} into the checkout, as the Action
# does; --force lets a deploy overwrite them.
if [ ! -d "$DIR/.git" ]; then
  say "cloning $REPO_URL"
  git clone --quiet "$REPO_URL" "$DIR"
fi
git -C "$DIR" fetch --quiet origin
git -C "$DIR" checkout --quiet --force --detach "$SHA"
say "checked out $(git -C "$DIR" log -1 --format='%h %s')"

# Units (also removes units this repo no longer ships)
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
mkdir -p "$UNITS"
for old in ator-helper.service ator-tunnel.service; do
  if [ -f "$UNITS/$old" ]; then
    systemctl --user disable --now "$old" 2>/dev/null || true
    rm -f "$UNITS/$old"
  fi
done
cp "$DIR"/ops/systemd/*.service "$UNITS/"
systemctl --user daemon-reload

if [ ! -s "$ENVFILE" ]; then
  say "no $ENVFILE yet, so $SERVICE was installed but not started."
  say "create it (chmod 600) with R2_ENDPOINT, R2_BUCKET, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, then deploy again."
  exit 0
fi
if [ "$(stat -c %U "$ENVFILE")" != "$(id -un)" ]; then
  say "WARNING: $ENVFILE is owned by $(stat -c %U "$ENVFILE"); fix with:"
  say "         sudo chown $(id -un): $ENVFILE && chmod 600 $ENVFILE"
elif [ "$(stat -c %a "$ENVFILE")" != 600 ]; then
  chmod 600 "$ENVFILE"
fi

systemctl --user enable --quiet "$SERVICE"
systemctl --user restart "$SERVICE"

# It should log "publishing to bucket ..." once uv has Python 3.12 and boto3
# and the bucket has accepted the credentials (slow on first deploy).
since=$(date '+%Y-%m-%d %H:%M:%S')
for i in $(seq 1 60); do
  if ! systemctl --user is-active --quiet "$SERVICE"; then
    say "$SERVICE stopped:"
    journalctl --user -u "$SERVICE" --since "$since" --no-pager -n 30 2>/dev/null \
      || systemctl --user status "$SERVICE" --no-pager -n 30 || true
    exit 1
  fi
  if journalctl --user -u "$SERVICE" --since "$since" --no-pager 2>/dev/null | grep -q "publishing to bucket"; then
    say "$SERVICE is running; first cycle under way (about 2 min). Watch it with:"
    say "  journalctl --user -u $SERVICE -f"
    break
  fi
  if [ "$i" = 60 ]; then
    say "$SERVICE is active but has not confirmed the bucket after 2 min (journald may be unavailable here):"
    systemctl --user status "$SERVICE" --no-pager -n 20 || true
  fi
  sleep 2
done

if [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" != "yes" ]; then
  say "WARNING: lingering is off, so $SERVICE stops when you have no ssh session open."
  say "         fix once with: sudo loginctl enable-linger $(id -un)"
fi
