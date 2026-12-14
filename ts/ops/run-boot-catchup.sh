#!/usr/bin/env bash
# launchd wrapper: boot / wake catch-up for the three morning jobs (#163).
#
# launchd's StartCalendarInterval does NOT fire for a time the machine was OFF — the mini restarted
# at ~08:49 on 2026-12-14, so the 8:00 booker, 8:30 catch-up and 8:45 pattern-gaps never ran and
# nothing re-ran them. This runs at load and every 15 minutes: for each morning job whose time has
# passed and which has not STARTED today (marker from ran-today.sh), it runs the normal wrapper once,
# in the usual order. Each wrapper reports itself to the fleet recorder, so the run shows in the
# fleet-run log. Once a job has started today — by launchd or by this — it is never run again here.
#
# Env overrides (tests): WMPC_NOW_HM (e.g. 0915), WMPC_BOOT_{SCHEDULER,CATCHUP,GAPS}_CMD, CR_STATE_DIR.
set -uo pipefail
export PATH="/opt/homebrew/bin:$PATH"
OPS="$(cd "$(dirname "$0")" && pwd)"
cd "$OPS/.."   # -> ts/
# shellcheck source=ran-today.sh
. "$OPS/ran-today.sh"

NOW="$(( 10#${WMPC_NOW_HM:-$(date '+%H%M')} ))"
LOCK="${TMPDIR:-/tmp}/wmpc-boot-catchup.lock"
# One at a time: a tick that lands while the last is still booking does nothing.
mkdir "$LOCK" 2>/dev/null || exit 0
trap 'rmdir "$LOCK" 2>/dev/null' EXIT

# <job> <not before HHMM> <command>. Slack after each scheduled time lets the normal launchd run
# start (and mark itself) before this considers it missed.
run_if_missed() {
  local job="$1" after="$2" cmd="$3"
  [ "$NOW" -ge "$after" ] || return 0
  ran_today_has "$job" && return 0
  echo "boot-catchup: $job has not run today (now $NOW) — running it"
  bash -c "$cmd"
}

run_if_missed scheduler    810 "${WMPC_BOOT_SCHEDULER_CMD:-bash $OPS/run-scheduler.sh}"
run_if_missed catch-up     840 "${WMPC_BOOT_CATCHUP_CMD:-bash $OPS/run-catch-up.sh}"
run_if_missed pattern-gaps 855 "${WMPC_BOOT_GAPS_CMD:-bash $OPS/run-pattern-gaps.sh}"
exit 0
