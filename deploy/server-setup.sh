#!/usr/bin/env bash
# One-time setup of a fresh Ubuntu 24.04 server (Oracle Cloud Ampere A1) for StayOps. Run as root:
#   sudo bash deploy/server-setup.sh
# It can be run again safely. It prints no secret. What it does:
#   - security updates now and automatically afterwards; fail2ban; SSH with keys only, no root login
#   - opens ports 80 and 443 in the firewall that Oracle's Ubuntu image ships (only SSH is open by default)
#   - Docker with log limits; a 2 GB swap file; a `deploy` user that owns /opt/stayops
#   - a read-only GitHub deploy key for the deploy user, printed so the owner can add it to the repository
#   - nightly backup and monthly restore-drill timers
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run as root: sudo bash $0" >&2; exit 1; }
export DEBIAN_FRONTEND=noninteractive

apt-get update -q
apt-get upgrade -yq
apt-get install -yq ca-certificates curl git openssl fail2ban unattended-upgrades docker.io docker-compose-v2 iptables-persistent
dpkg-reconfigure -f noninteractive unattended-upgrades

# Oracle's Ubuntu images reject everything except SSH in iptables. Open the web ports and keep the rules.
for rule in "tcp 80" "tcp 443" "udp 443"; do
  set -- $rule
  iptables -C INPUT -p "$1" --dport "$2" -m state --state NEW -j ACCEPT 2>/dev/null ||
    iptables -I INPUT 5 -p "$1" --dport "$2" -m state --state NEW -j ACCEPT
done
netfilter-persistent save

cat > /etc/ssh/sshd_config.d/10-stayops.conf <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
EOF
systemctl reload ssh

mkdir -p /etc/docker
cat > /etc/docker/daemon.json <<'EOF'
{ "log-driver": "json-file", "log-opts": { "max-size": "10m", "max-file": "5" } }
EOF
systemctl enable --now docker
systemctl restart docker

if ! swapon --show | grep -q /swapfile; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile > /dev/null && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

id deploy > /dev/null 2>&1 || useradd -m -s /bin/bash deploy
usermod -aG docker deploy
install -d -o deploy -g deploy -m 750 /opt/stayops
sudo -u deploy mkdir -p /home/deploy/.ssh && chmod 700 /home/deploy/.ssh
if [ ! -f /home/deploy/.ssh/github_stayops ]; then
  sudo -u deploy ssh-keygen -q -t ed25519 -N '' -C 'stayops-server (read-only)' -f /home/deploy/.ssh/github_stayops
fi
sudo -u deploy tee /home/deploy/.ssh/config > /dev/null <<'EOF'
Host github.com
  IdentityFile ~/.ssh/github_stayops
  IdentitiesOnly yes
EOF

cat > /etc/systemd/system/stayops-backup.service <<'EOF'
[Unit]
Description=StayOps nightly database backup
[Service]
Type=oneshot
User=deploy
ExecStart=/opt/stayops/deploy/backup.sh
EOF
cat > /etc/systemd/system/stayops-backup.timer <<'EOF'
[Unit]
Description=StayOps backup at 02:30 India time
[Timer]
OnCalendar=*-*-* 21:00:00 UTC
Persistent=true
[Install]
WantedBy=timers.target
EOF
cat > /etc/systemd/system/stayops-restore-drill.service <<'EOF'
[Unit]
Description=StayOps monthly restore drill
[Service]
Type=oneshot
User=deploy
ExecStart=/opt/stayops/deploy/restore-drill.sh
EOF
cat > /etc/systemd/system/stayops-restore-drill.timer <<'EOF'
[Unit]
Description=StayOps restore drill, first Sunday of the month
[Timer]
OnCalendar=Sun *-*-01..07 22:00:00 UTC
Persistent=true
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now stayops-backup.timer stayops-restore-drill.timer

echo
echo "Server ready. Add this READ-ONLY deploy key to GitHub (repository Settings, Deploy keys, without write access):"
cat /home/deploy/.ssh/github_stayops.pub
echo
echo "Then, as the deploy user: git clone git@github.com:Wealthysaptamesh/stayops.git /opt/stayops"
