# pihole

Drive pi agents that run on another machine (e.g. WSL on a work laptop) from the pi on your desktop.

- `/remote` → pick a running agent or a project → a terminal window opens attached to it
- `/remote add` → add a target · `/remote ls` → status of all agents
- Agents live in an invisible tmux on the target: closing the window never kills them
- Footer shows remote agent states; desktop notification when an agent finishes or needs input
- "New agent in a fresh git worktree" for parallel agents on the same repo

## Install (desktop)

```bash
pi install git:github.com/nervous-fish/pihole
```

Then `/remote` in pi. The first time, it asks for the target's ssh host and project folders and copies its helper to the target by itself.

Config: `~/.pi/agent/pi-remote.json`. Optional keys: `terminal` (default `["ghostty","--title={title}","--gtk-single-instance=false","-e"]`), `watchInterval` (seconds, 0 = off), and per-target `ntfy` (URL for phone push).

## Target requirements

Reachable over ssh with key auth, plus `tmux` and `pi` installed. For a Windows laptop with WSL, there are two one-time scripts in `remote/`:

1. Admin PowerShell: `laptop-setup.ps1` (mirrored networking, firewall rule for port 2222, keeps WSL running)
2. In WSL: `bash wsl-setup.sh "$(cat ~/.ssh/id_ed25519.pub)"` with the *desktop's* public key (sshd on 2222, tmux, pi)
3. Desktop `~/.ssh/config`:
   ```
   Host laptop-wsl
     Hostname <laptop LAN ip>
     Port 2222
     User <wsl user>
   ```
