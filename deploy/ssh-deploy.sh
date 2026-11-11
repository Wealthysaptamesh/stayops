#!/usr/bin/env bash
# The only thing the GitHub Actions key may do on the server: deploy one commit of main. In
# /home/deploy/.ssh/authorized_keys the CI key's line starts with:
#   restrict,command="/opt/stayops/deploy/ssh-deploy.sh" ssh-ed25519 AAAA... github-actions
# so whatever command the key asks for arrives here in SSH_ORIGINAL_COMMAND and is refused unless it is "deploy <sha>".
set -euo pipefail
requested="${SSH_ORIGINAL_COMMAND:-}"
if [[ "$requested" =~ ^deploy\ ([0-9a-f]{40})$ ]]; then
  exec /opt/stayops/deploy/deploy.sh "${BASH_REMATCH[1]}"
fi
echo "Refused: this key can only run 'deploy <commit>'." >&2
exit 1
