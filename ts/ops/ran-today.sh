# Sourced by the launchd wrappers (#163). Leaves a dated marker the moment a morning job STARTS, so
# the boot catch-up (run-boot-catchup.sh) can tell "launchd never fired this" from "it ran and failed".
# The marker is written at the start, not the end: a run that failed is not retried every 15 minutes.
# State dir: $CR_STATE_DIR, else <repo>/state (the wrappers cd into ts/ first).

_ran_dir() { printf '%s' "${CR_STATE_DIR:-$PWD/../state}/daily-runs"; }

# ran_today_mark <job> — never fails, never prints.
ran_today_mark() {
  local d; d="$(_ran_dir)"
  mkdir -p "$d" 2>/dev/null && : > "$d/$1-$(date '+%Y-%m-%d')" 2>/dev/null
  return 0
}

# ran_today_has <job> — true when the job started today.
ran_today_has() { [ -e "$(_ran_dir)/$1-$(date '+%Y-%m-%d')" ]; }
