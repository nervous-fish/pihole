# pihole

Drive pi agents that run on another machine (e.g. WSL on a work laptop) from the pi on your desktop.

- `/remote` → pick a running agent or a project (type to filter) → a terminal window opens attached to it
- `/remote add` → pick an ssh host from `~/.ssh/config`, then pick project folders from a scan of the target
- `/remote edit [target]` → change project folders, host, name, or phone notifications · `/remote rm [target]`
- `/remote ls` → status of all agents
- Agents live in an invisible tmux on the target, so closing the window never kills them
- Footer shows remote agent states; desktop notification when an agent finishes or needs input
- "New agent in a fresh git worktree" for parallel agents on the same repo

### Picking project folders

`/remote add` and `/remote edit` scan the target for git repos (`$HOME` and, on WSL, `C:\Users\*`) and show them in a filterable list:

- type to fuzzy-filter (`efob`, `cda/`), **space**/**tab** to tick, **enter** to save
- folder rows (`C:~/source/repos/fob/  8 repos`) add every repo inside; repo rows add one project
- type a path (`~/code/new`) + enter to add something the scan didn't find

## Install (desktop)

```bash
pi install git:github.com/nervous-fish/pihole
```

Then `/remote` in pi. The first time, it asks for the target's ssh host and project folders and copies its helper to the target by itself.

Config: `~/.pi/agent/pi-remote.json`. Optional keys: `terminal` (default `["ghostty","--title={title}","--gtk-single-instance=false","-e"]`), `watchInterval` (seconds, 0 = off), and per-target `ntfy` (URL for phone push).

## Target requirements

Reachable over ssh with key auth, plus `tmux` and `pi` installed.

### Windows laptop with WSL (no admin, no firewall changes)

If Windows OpenSSH server already works (`ssh laptop`), tunnel through it into WSL:

1. In WSL: `sudo apt install openssh-server tmux`, then make sshd listen on localhost only:
   ```
   # /etc/ssh/sshd_config.d/pihole.conf
   Port 2222
   ListenAddress 127.0.0.1
   PasswordAuthentication no
   ```
   `sudo systemctl enable --now ssh` (needs `systemd=true` in `/etc/wsl.conf`). Add your desktop key to WSL `~/.ssh/authorized_keys`.
2. Install pi natively in WSL (`curl -fsSL https://pi.dev/install.sh | sh`). The Windows pi under `/mnt/c` won't run there.
3. Desktop `~/.ssh/config`:
   ```
   Host laptop-wsl
     User <wsl user>
     ProxyCommand ssh laptop wsl -d Ubuntu -e nc 127.0.0.1 2222
   ```
   This also starts WSL if it is stopped.

`remote/laptop-setup.ps1` + `remote/wsl-setup.sh` are an alternative that exposes WSL sshd directly on the LAN (mirrored networking + firewall rule, needs admin).
