#!/usr/bin/env bash
# One-time setup INSIDE WSL on the laptop. Usage:
#   bash wsl-setup.sh "<your desktop public key line>"
set -euo pipefail
PUBKEY=${1:?pass the desktop public key}

sudo apt-get update -qq
sudo apt-get install -y -qq openssh-server tmux git

# systemd is needed so sshd starts with WSL
if ! grep -qs 'systemd=true' /etc/wsl.conf; then
  printf '[boot]\nsystemd=true\n' | sudo tee -a /etc/wsl.conf >/dev/null
  echo "!! enabled systemd in /etc/wsl.conf — run 'wsl --shutdown' from Windows, then rerun this script"
  exit 0
fi

sudo tee /etc/ssh/sshd_config.d/pa.conf >/dev/null <<'EOF'
Port 2222
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
EOF
sudo systemctl enable --now ssh
sudo systemctl restart ssh

mkdir -p ~/.ssh && chmod 700 ~/.ssh
grep -qxF "$PUBKEY" ~/.ssh/authorized_keys 2>/dev/null || echo "$PUBKEY" >> ~/.ssh/authorized_keys
chmod 600 ~/.ssh/authorized_keys

command -v pi >/dev/null || bash -lc 'command -v pi' >/dev/null || curl -fsSL https://pi.dev/install.sh | sh
echo "WSL user: $(whoami)  — sshd listening on :2222"
