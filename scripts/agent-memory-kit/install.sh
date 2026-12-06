#!/usr/bin/env bash
# Install agent-memory-kit into a project for one agent.
#
#   install.sh <project-dir> <agent-name> [--provider claude|codex] [--agent-id <maestro-uuid>]
#              [--no-cue] [--no-claude-local] [--heartbeat HH:MM[,HH:MM...]] [--dream HH:MM]
#              [--apply-session-message]
#
# Idempotent: never overwrites memory files; re-running updates the kit (bin, templates, rules block).
#  - .maestro/memory/RULES.md (generic rules) + CLAUDE.local.md block (claude)
#  - each agent's own memory at .maestro/memory/agents/<agent>/{bank/,MEMORY.md,daily/}
#  - .git/info/exclude entries for the kit's own files (memory, CLAUDE.local.md)
#  - .maestro/cue.yaml heartbeat + dream subscriptions (Maestro Cue), unless --no-cue
#  - the agent's New Session Message (names the agent); applied with maestro-cli when
#    --agent-id and --apply-session-message are given, otherwise printed
# Refuses to follow symlinks inside the project and never writes outside it.
#
# Exit status: 0 done; 3 the installer stopped on a failure of its own (nothing of it is
# still running, so a caller may undo a reservation); 128+N a step was killed by signal N.
set -Eeuo pipefail
# errtrace: a failure inside a function exits 3 too, not with the failing step's status.
# Keep this silent and free of side effects: bash 3.2 also runs it inside the $(...) of a
# conditional capture (each lock-contention retry), where it only sets that subshell's
# status. Above 128 only: 128 itself is git's fatal error, not a signal.
on_err() { local rc=$?; if [ "$rc" -gt 128 ]; then exit "$rc"; fi; exit 3; }
trap on_err ERR
unset CDPATH

KIT="$(cd "$(dirname "$0")" && pwd -P)"
PROJECT_ARG="${1:?project dir required}"; AGENT="${2:?agent name required}"; shift 2
PROVIDER=claude; AGENT_ID=""; CUE=1; CLAUDE_LOCAL=1; APPLY_NSM=0; HEARTBEAT="09:00,13:00,17:00"; DREAM="02:30"
while [ $# -gt 0 ]; do
	case "$1" in
		--provider) PROVIDER="${2:?}"; shift 2 ;;
		--agent-id) AGENT_ID="${2:?}"; shift 2 ;;
		--no-cue) CUE=0; shift ;;
		--no-claude-local) CLAUDE_LOCAL=0; shift ;;
		--heartbeat) HEARTBEAT="${2:?}"; shift 2 ;;
		--dream) DREAM="${2:?}"; shift 2 ;;
		--apply-session-message) APPLY_NSM=1; shift ;;
		*) echo "unknown option: $1" >&2; exit 3 ;;
	esac
done
die() { echo "install: $*" >&2; exit 3; }
case "$AGENT" in ""|.|..|*[!A-Za-z0-9._-]*) die "agent name: use letters, digits, . _ - only" ;; esac
case "$PROVIDER" in claude|codex) ;; *) die "--provider must be claude or codex" ;; esac
case "$AGENT_ID" in *[!A-Za-z0-9._-]*) die "--agent-id: letters, digits, . _ - only" ;; esac
case "$HEARTBEAT" in ""|,*|*,|*,,*) die "invalid --heartbeat '$HEARTBEAT' (use HH:MM[,HH:MM...])" ;; esac
for t in ${HEARTBEAT//,/ } $DREAM; do
	[[ "$t" =~ ^([01][0-9]|2[0-3]):[0-5][0-9]$ ]] || die "invalid time '$t' (use HH:MM)"
done

# Preflight: fail before any write.
command -v sed >/dev/null || die "sed is required"
WRITE_CLAUDE_LOCAL=0; [ "$PROVIDER" = claude ] && [ "$CLAUDE_LOCAL" -eq 1 ] && WRITE_CLAUDE_LOCAL=1
[ "$WRITE_CLAUDE_LOCAL" -eq 0 ] || python3 -c "" 2>/dev/null || die "python3 is required for Claude Code agents (CLAUDE.local.md)"
[ -d "$PROJECT_ARG" ] || die "project dir does not exist: $PROJECT_ARG"
LOCK_TRIES="${MEMORY_KIT_LOCK_TRIES:-60}"   # x 1s
case "$LOCK_TRIES" in ""|*[!0-9]*) die "MEMORY_KIT_LOCK_TRIES must be a whole number from 1 to 9999" ;; esac
[ "${#LOCK_TRIES}" -le 4 ] && [ "$((10#$LOCK_TRIES))" -ge 1 ] || die "MEMORY_KIT_LOCK_TRIES must be a whole number from 1 to 9999"
LOCK_TRIES=$((10#$LOCK_TRIES))
PROJECT="$(cd "$PROJECT_ARG" && pwd -P)"
MAESTRO="$PROJECT/.maestro"
MEM="$MAESTRO/memory"
for p in "$MAESTRO" "$MEM" "$MEM/.kit" "$MEM/bin" "$MEM/prompts" "$MEM/agents" "$MEM/agents/$AGENT" \
	"$MEM/RULES.md" "$MEM/bin/mem" "$MEM/agents/$AGENT/.agent-id" "$MEM/prompts/$AGENT-heartbeat.md" \
	"$MEM/prompts/$AGENT-dream.md" "$MAESTRO/cue.yaml" "$PROJECT/CLAUDE.local.md"; do
	[ ! -L "$p" ] || die "refusing to follow symlink: $p"
done
# Git's exclude file, found now so a symlink there stops the install before any write, like
# every destination above. Its folder may lie outside the project (a worktree's git dir), but
# neither the file nor its folder may be a link.
EXCL=""
if command -v git >/dev/null && git -C "$PROJECT" rev-parse --git-dir >/dev/null 2>&1; then
	EXCL="$(git -C "$PROJECT" rev-parse --git-path info/exclude)"
	case "$EXCL" in /*) ;; *) EXCL="$PROJECT/$EXCL" ;; esac
	for p in "$EXCL" "$(dirname "$EXCL")"; do
		[ ! -L "$p" ] || die "refusing to follow symlink: $p"
	done
fi
if [ "$WRITE_CLAUDE_LOCAL" -eq 1 ] && [ -f "$PROJECT/CLAUDE.local.md" ]; then
	nb="$(grep -c 'agent-memory-kit:begin' "$PROJECT/CLAUDE.local.md" || true)"
	ne="$(grep -c 'agent-memory-kit:end' "$PROJECT/CLAUDE.local.md" || true)"
	[ "$nb" = "$ne" ] && [ "$nb" -le 1 ] || die "$PROJECT/CLAUDE.local.md has a damaged agent-memory-kit block ($nb begin, $ne end markers); fix it by hand"
fi
sub() { sed "s/{{AGENT_NAME}}/$AGENT/g" "$1"; }

# One installer at a time per project (several agents may be installed at once).
mkdir -p "$MAESTRO"
ILOCK="$MAESTRO/.memory-install.lock"
HOST="$(uname -n)"; ILOCK_VALUE="pid=$$,host=$HOST,token=${RANDOM}${RANDOM}"
HAVE_ILOCK=0; STAGE=""; OLDKIT=""
# Runs on every exit and keeps its status. Every step is non-fatal and silent: a failed
# cleanup must not turn a finished install into a failure, and after a timeout the
# caller has closed our pipes, so any output here would kill the shell before the lock goes.
cleanup() {
	local rc=$?
	trap - ERR; set +e
	[ -z "$STAGE" ] || rm -rf "$STAGE" 2>/dev/null || true
	if [ -n "$OLDKIT" ]; then
		# Stopped between the two renames of the .kit swap: put the previous templates back.
		# The backup goes only once .kit is in place, so a failed restore stays recoverable.
		if [ ! -e "$MEM/.kit" ] && [ ! -L "$MEM/.kit" ] && [ -d "$OLDKIT/kit" ]; then
			mv "$OLDKIT/kit" "$MEM/.kit" 2>/dev/null
		fi
		if [ -e "$MEM/.kit" ] || [ -L "$MEM/.kit" ]; then rm -rf "$OLDKIT" 2>/dev/null || true; fi
	fi
	if [ "$HAVE_ILOCK" -eq 1 ] && [ "$(readlink "$ILOCK" 2>/dev/null)" = "$ILOCK_VALUE" ]; then
		rm -f "$ILOCK" 2>/dev/null || true
	fi
	return "$rc"
}
trap cleanup EXIT
# The lock is a symlink naming its holder (pid, host), made in one atomic step. It is cleared
# only once that process is gone (never by age), one clearer at a time, the owner re-read
# under $ILOCK.break, so a live installer's lock is never taken from it.
owner_field() { printf '%s\n' "$1" | tr ',' '\n' | sed -n "s/^$2=//p"; }
pid_alive() { local e; e="$(LC_ALL=C kill -0 "$1" 2>&1)" && return 0; case "$e" in *ermitted*) return 0 ;; esac; return 1; }
# 0: taken, $ILOCK itself is now our link (-n: never into a symlinked directory; a real
# directory there gets ln's stray inner link removed and counts as held). 1: held by
# someone else. Any other failure (no write access, no symlinks) stops the install.
link_ilock() {
	local err
	err="$(LC_ALL=C ln -sn "$ILOCK_VALUE" "$ILOCK" 2>&1)" || {
		case "$err" in *"File exists"*) return 1 ;; esac
		if [ -L "$ILOCK" ] || [ -e "$ILOCK" ]; then return 1; fi
		die "cannot create the lock link $ILOCK: $err (memory locks need a writable folder on a file system with symlinks)"
	}
	[ "$(readlink "$ILOCK" 2>/dev/null || true)" = "$ILOCK_VALUE" ] && return 0
	rm -f "$ILOCK/$ILOCK_VALUE"; return 1
}
clear_ilock_if_abandoned() {
	mkdir "$ILOCK.break" 2>/dev/null || return 0
	local v pid; v="$(readlink "$ILOCK" 2>/dev/null || true)"; pid="$(owner_field "$v" pid)"
	case "$pid" in ""|*[!0-9]*) ;; *)
		if [ "$(owner_field "$v" host)" = "$HOST" ] && ! pid_alive "$pid"; then rm -f "$ILOCK"; fi ;;
	esac
	rmdir "$ILOCK.break" 2>/dev/null || true
}
for _ in $(seq 1 "$LOCK_TRIES"); do
	if link_ilock; then HAVE_ILOCK=1; break; fi
	clear_ilock_if_abandoned
	sleep 1
done
[ "$HAVE_ILOCK" -eq 1 ] || die "another memory install is running in $PROJECT ($(readlink "$ILOCK" 2>/dev/null || echo 'holder unknown')); if none is, remove $ILOCK and $ILOCK.break (rm or rmdir)"
# Write a file through a fresh, exclusively created temp file in the same directory.
put() { # <dest> [mode] (content on stdin)
	local tmp; tmp="$(mktemp "$(dirname "$1")/.tmp.XXXXXX")"
	cat > "$tmp" && chmod "${2:-644}" "$tmp" && mv -f "$tmp" "$1"
}

# Memory names are owned: a name already bound to another agent id is refused.
OWNER="$MEM/agents/$AGENT/.agent-id"
if [ -n "$AGENT_ID" ] && [ -f "$OWNER" ] && [ "$(cat "$OWNER")" != "$AGENT_ID" ]; then
	die "memory name '$AGENT' already belongs to another agent ($(cat "$OWNER")); choose another name"
fi

echo "==> Memory kit -> $MEM (agent $AGENT, $PROVIDER)"
mkdir -p "$MEM/bin" "$MEM/prompts"
put "$MEM/bin/mem" 755 < "$KIT/templates/bin/mem"
# Stage the templates mem init reads (bank/, agent/) in a fresh directory, then swap it in
# (mem init waits out the swap). Readable by everyone whatever the umask, like the rest of
# the kit: mktemp -d makes the stage 0700 and cp -R follows the umask.
STAGE="$(mktemp -d "$MEM/.kit-new.XXXXXX")"
cp -R "$KIT/templates/bank" "$KIT/templates/agent" "$STAGE/"
chmod -R u=rwX,go=rX "$STAGE"
if [ -d "$MEM/.kit" ]; then OLDKIT="$(mktemp -d "$MEM/.kit-old.XXXXXX")"; mv "$MEM/.kit" "$OLDKIT/kit"; fi
mv "$STAGE" "$MEM/.kit"; STAGE=""
"$MEM/bin/mem" init "$AGENT"
[ -z "$AGENT_ID" ] || printf '%s\n' "$AGENT_ID" | put "$OWNER"
for p in heartbeat dream; do sub "$KIT/templates/prompts/$p.md" | put "$MEM/prompts/$AGENT-$p.md"; done

# Keep everything out of git.
if [ -n "$EXCL" ]; then
	mkdir -p "$(dirname "$EXCL")"; touch "$EXCL"
	# Only what the kit owns, anchored at this project's place in the repository; the
	# project's own .maestro/ (playbooks, history, cue.yaml) stays visible to git.
	# Escape gitignore pattern characters, so a folder like packages/[demo] still matches.
	REL="$(git -C "$PROJECT" rev-parse --show-prefix | sed 's/[][*?\\]/\\&/g')"
	for pat in "/${REL}.maestro/memory/" "/${REL}CLAUDE.local.md"; do
		grep -qxF "$pat" "$EXCL" || { echo "$pat" >> "$EXCL"; echo "git exclude: $pat"; }
	done
elif ! command -v git >/dev/null; then
	echo "WARNING: git not found; add .maestro/memory/ and CLAUDE.local.md to your ignore file yourself" >&2
fi

# Rules: generic (no agent name). The agent learns its name from its New Session Message.
put "$MEM/RULES.md" < "$KIT/templates/memory-rules.md"
if [ "$WRITE_CLAUDE_LOCAL" -eq 1 ]; then
	F="$PROJECT/CLAUDE.local.md"
	python3 -I - "$F" "$MEM/RULES.md" <<'PY'
import os, re, sys
path, rules_path = sys.argv[1], sys.argv[2]
rules = open(rules_path, encoding="utf-8").read().strip()
text = open(path, encoding="utf-8").read() if os.path.exists(path) else ""
begin, end = "<!-- agent-memory-kit:begin -->", "<!-- agent-memory-kit:end -->"
nb, ne = text.count(begin), text.count(end)
if nb == 0 and ne == 0:
    out = (text.rstrip("\n") + "\n\n" if text.strip() else "") + rules + "\n"
    verb = "added memory rules block to"
elif nb == 1 and ne == 1 and text.index(begin) < text.index(end):
    out = re.sub(re.escape(begin) + r".*?" + re.escape(end), lambda m: rules, text, flags=re.S)
    verb = "updated memory rules block in"
else:
    sys.exit(f"install: {path} has a damaged agent-memory-kit block ({nb} begin, {ne} end markers); fix it by hand")
import tempfile
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".CLAUDE.local.md.")
with os.fdopen(fd, "w", encoding="utf-8") as f:
    f.write(out)
os.chmod(tmp, os.stat(path).st_mode & 0o777 if os.path.exists(path) else 0o644)
os.replace(tmp, path)
print(verb, "CLAUDE.local.md")
PY
fi
NSM="Your memory agent name is $AGENT. Follow the memory rules in .maestro/memory/RULES.md: run .maestro/memory/bin/mem init $AGENT now, read your own memory under .maestro/memory/agents/$AGENT/ (never another agent's), learn as you go, and save memory before you finish."
if [ "$APPLY_NSM" -eq 1 ] && [ -n "$AGENT_ID" ] && command -v maestro-cli >/dev/null 2>&1; then
	if maestro-cli update-agent "$AGENT_ID" --new-session-message "$NSM" >/dev/null; then
		echo "set New Session Message on agent $AGENT_ID"
	else
		printf '\n==> Could not set the New Session Message on agent %s; set it by hand (Edit Agent):\n%s\n\n' "$AGENT_ID" "$NSM" >&2
	fi
else
	printf '\n==> Set this as the agent'"'"'s New Session Message (Edit Agent), or re-run with --agent-id <uuid> --apply-session-message:\n%s\n\n' "$NSM"
fi

# Cue heartbeat + dream (standalone use; Maestro's Memory Agent writes these itself with --no-cue).
if [ "$CUE" -eq 1 ]; then
	CUEF="$MAESTRO/cue.yaml"
	TIMES="$(echo "$HEARTBEAT" | tr ',' '\n' | sed "s/.*/      - '&'/")"
	IDLINE=""; [ -n "$AGENT_ID" ] && IDLINE="    agent_id: $AGENT_ID"
	BLOCK="$(cat <<EOF
  # agent-memory-kit: $AGENT
  - name: memory-heartbeat-$AGENT
    label: Memory heartbeat ($AGENT)
    event: time.scheduled
    schedule_times:
$TIMES
    schedule_days: [mon, tue, wed, thu, fri]
$IDLINE
    tier: low
    prompt_file: .maestro/memory/prompts/$AGENT-heartbeat.md
  - name: memory-dream-$AGENT
    label: Memory dream ($AGENT)
    event: time.scheduled
    schedule_times:
      - '$DREAM'
$IDLINE
    tier: medium
    prompt_file: .maestro/memory/prompts/$AGENT-dream.md
EOF
)"
	BLOCK="$(printf '%s\n' "$BLOCK" | sed '/^$/d')"
	if [ ! -f "$CUEF" ] && [ ! -f "$PROJECT/maestro-cue.yaml" ]; then
		printf 'subscriptions:\n%s\n' "$BLOCK" > "$CUEF"
		echo "created $CUEF (heartbeat $HEARTBEAT weekdays, dream $DREAM daily)"
	elif [ -f "$CUEF" ] && grep -qF "name: memory-heartbeat-$AGENT" "$CUEF"; then
		echo "cue.yaml already has memory subscriptions for $AGENT (left unchanged)"
	else
		echo "A Cue config already exists; add these under 'subscriptions:' yourself (or use Maestro's Memory Agent):"
		printf '%s\n' "$BLOCK"
	fi
	[ -z "$AGENT_ID" ] && echo "   Tip: pass --agent-id <uuid> so Cue runs these on this agent only (needed if several agents share the folder)."
	echo "   Cue must be on: Settings > Encore Features > Maestro Cue."
fi
echo "==> Done. Start a new tab on the agent; it will run 'mem init $AGENT' and read its memory."
