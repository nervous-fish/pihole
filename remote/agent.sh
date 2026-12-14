#!/usr/bin/env bash
# pi-remote target helper. Pushed automatically to ~/.cache/pi-remote/ by the desktop extension.
# Manages pi agents in a private, invisible tmux server (socket "pi-remote").
#   agent.sh list <root>...                          run\tname\tstatus\tsince\tattached\tdir / new\tdir
#   agent.sh new <dir> [worktree|resume|continue] [ntfy-url]   -> prints agent name
#   agent.sh attach <name> | kill <name> | peek <name> | check
set -euo pipefail
export PATH="$HOME/.local/bin:$HOME/.pi/agent/bin:$HOME/.nix-profile/bin:$PATH"

HERE="$(cd "$(dirname "$0")" && pwd)"
STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/pi-remote"
TMUX_CONF="$HERE/tmux.conf"

die() { printf 'pi-remote: %s\n' "$*" >&2; exit 1; }

write_tmux_conf() {
  local csiu=""
  case "$(tmux -V | grep -oE '[0-9]+\.[0-9]+' | head -1)" in
    3.[5-9]|[4-9].*) csiu="set -gq extended-keys-format csi-u" ;;
  esac
  cat >"$TMUX_CONF" <<EOF
set -g prefix None
unbind C-b
set -g status off
set -g set-titles off
set -s escape-time 0
set -g history-limit 100000
set -g mouse on
set -g focus-events on
set -g window-size latest
set -g default-terminal tmux-256color
set -as terminal-features ',*:RGB'
set -gq allow-passthrough on
set -g set-clipboard on
set -s extended-keys on
$csiu
if-shell 'test -f ~/.config/pi-remote/tmux.conf' 'source-file ~/.config/pi-remote/tmux.conf'
EOF
}

T() { tmux -L pi-remote -f "$TMUX_CONF" "$@"; }

cmd_check() {
  command -v tmux >/dev/null || die "tmux not installed on target (sudo apt install tmux)"
  bash -lic 'command -v pi' >/dev/null 2>&1 || die "pi not installed on target (curl -fsSL https://pi.dev/install.sh | sh)"
  [ -f "$TMUX_CONF" ] || write_tmux_conf
  [ -f "$HERE/terminfo.src" ] && tic -x -o "$HOME/.terminfo" "$HERE/terminfo.src" >/dev/null 2>&1 || true
  echo ok
}

cmd_list() {
  local name dir attached created st since root d s
  while IFS='|' read -r name attached created dir; do
    [ -n "$name" ] || continue
    st=starting; since=$created
    if [ -f "$STATE_DIR/$name" ]; then read -r st since <"$STATE_DIR/$name" || true; fi
    printf 'run\t%s\t%s\t%s\t%s\t%s\n' "$name" "$st" "${since:-$created}" "$attached" "$dir"
  done < <(T list-sessions -F '#{session_name}|#{session_attached}|#{session_created}|#{@pr_dir}' 2>/dev/null || true)
  local -A seen=()
  emit() { [ -n "${seen[$1]:-}" ] && return; seen[$1]=1; printf 'new\t%s\n' "$1"; }
  for root in "$@"; do
    root="${root/#\~/$HOME}"
    root="${root%/}"
    [ -d "$root" ] || continue
    if [ -e "$root/.git" ]; then emit "$root"; continue; fi
    # subfolders are projects; a non-repo subfolder that groups repos (client/project) is expanded
    for d in "$root"/*/; do
      d="${d%/}"; [ -d "$d" ] || continue
      if [ ! -e "$d/.git" ] && compgen -G "$d/*/.git" >/dev/null; then
        for s in "$d"/*/; do [ -e "$s/.git" ] && emit "${s%/}"; done
      else
        emit "$d"
      fi
    done
  done
}

# find git repos (and the folders containing them) under $HOME and Windows user profiles
cmd_scan() {
  local -a bases=("$HOME")
  local u
  if [ -d /mnt/c/Users ]; then
    for u in /mnt/c/Users/*/; do
      case "$(basename "$u")" in Public|Default|"Default User"|"All Users"|desktop.ini) continue ;; esac
      [ -r "$u" ] && bases+=("${u%/}")
    done
  fi
  {
  for u in "${bases[@]}"; do
    # skip hidden dirs (except .git itself), build output, deps, Windows junk
    timeout 20 find "$u" -maxdepth 5 \( -name '.*' ! -name .git -o -name node_modules -o -name venv -o -name obj \
      -o -name bin -o -name AppData -o -name 'OneDrive*' -o -name snap -o -name packages -o -name target \
      -o -name dist -o -name build -o -name Music -o -name Pictures -o -name Videos -o -name Downloads \
      -o -name 'Application Data' -o -name 'Local Settings' -o -name 'NTUSER*' \) -prune \
      -o -name .git -print 2>/dev/null | sed 's#/\.git$##' &
  done
  wait
  } | sort -u
}

cmd_new() {
  local dir=${1:?dir} mode=${2:-} ntfy=${3:-}
  dir="${dir/#\~/$HOME}"
  [ -d "$dir" ] || die "no such dir: $dir"
  dir=$(cd "$dir" && pwd)
  local -a piargs=(-e "$HERE/status.ts")
  case $mode in
    resume) piargs+=(--resume) ;; continue) piargs+=(--continue) ;; worktree|"") ;;
    *) die "unknown mode $mode" ;;
  esac

  local base name i=2
  base=$(basename -- "$dir"); base=${base//[^A-Za-z0-9_-]/_}
  name=$base
  while T has-session -t "=$name" 2>/dev/null; do name="$base-$i"; i=$((i + 1)); done

  if [ "$mode" = worktree ]; then
    git -C "$dir" rev-parse --git-dir >/dev/null 2>&1 || die "$dir is not a git repo"
    local stamp wtdir
    stamp=$(date +%m%d-%H%M%S)
    wtdir="$(dirname -- "$dir")/.pi-worktrees/$name-$stamp"
    mkdir -p "$(dirname -- "$wtdir")"
    git -C "$dir" worktree add -q -b "pi/$name-$stamp" "$wtdir" >&2
    dir=$wtdir
  fi

  mkdir -p "$STATE_DIR"; rm -f "$STATE_DIR/$name"
  T new-session -d -s "$name" -c "$dir" -x 200 -y 50 \
    -e "PI_REMOTE_SESSION=$name" -e "PI_REMOTE_NTFY=$ntfy" \
    bash -lic 'pi "$@"; s=$?; if [ $s -ne 0 ]; then echo "pi exited with $s, press enter"; read -r _; fi' pi "${piargs[@]}"
  T set-option -t "=$name:" @pr_dir "$dir"
  printf '%s\n' "$name"
}

cmd_attach() {
  local name=${1:?name}
  # the desktop terminal's terminfo (e.g. xterm-ghostty) may be unknown here; tmux refuses to run then
  if [ -n "${TERM:-}" ] && ! infocmp "$TERM" >/dev/null 2>&1; then
    if [ -f "$HERE/terminfo.src" ] && tic -x -o "$HOME/.terminfo" "$HERE/terminfo.src" >/dev/null 2>&1 && infocmp "$TERM" >/dev/null 2>&1; then :
    else export TERM=xterm-256color; fi
  fi
  T has-session -t "=$name" 2>/dev/null || { echo "agent '$name' is gone"; sleep 3; exit 1; }
  exec tmux -L pi-remote -f "$TMUX_CONF" attach-session -t "=$name"
}

case "${1:-}" in
  check) cmd_check ;;
  scan) cmd_scan ;;
  list) shift; cmd_list "$@" ;;
  new) shift; cmd_new "$@" ;;
  attach) shift; cmd_attach "$@" ;;
  kill) T kill-session -t "=${2:?name}"; rm -f "$STATE_DIR/$2" ;;
  peek) T capture-pane -p -t "=${2:?name}:" 2>/dev/null | sed -e :a -e '/^\n*$/{$d;N;ba' -e '}' | tail -n "${3:-15}" ;;
  *) die "usage: agent.sh check|list|new|attach|kill|peek" ;;
esac
