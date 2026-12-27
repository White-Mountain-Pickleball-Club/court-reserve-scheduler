# Deployment — court-reserve-scheduler

No cloud host and no web frontend. This is a **node/tsx** system installed on
**one always-on Mac** as eight launchd agents: a daily auto-booker, a daily
catch-up re-booker, a daily standing-session gap filler, a daily waitlist
checker, a weekly history fetch, a weekly past-event check-in, and a persistent
Discord listener. "Deploying" is `./setup.sh` on that machine.
Pushing to `main` deploys nothing.

**The jobs run TypeScript, not Python.** `setup.sh` installs the plists from
[`ts/ops/`](./ts/ops/); the Python tree at the repo root is the rollback path
([`ts/ops/rollback.sh`](./ts/ops/rollback.sh)), not the live one. Court Reserve
access goes through the [`courtreserve-api`](../courtreserve-api) HTTP service —
**none of these seven jobs drives a browser.**

It still has to be a real Mac, one step removed: `courtreserve-api` drives
**non-headless Chrome** against a saved browser profile, on the club's
residential IP. Headless breaks Cloudflare's bot check, and a datacenter IP gets
challenged.

```yaml
# wmpc-deployment: v1
repo: court-reserve-scheduler
archetype: mac-mini-launchd
branches:
  main: n/a — pushing to main deploys NOTHING; a human runs ./setup.sh on the host
  production: n/a — this repo has no production branch
targets:
  - name: scheduler
    kind: mac-mini-launchd
    trigger: launchd com.whitemountain.scheduler — daily at 8:00 AM (installed/reloaded by ./setup.sh)
    source: ts/ops/run-scheduler.sh → ts/src/cli.ts schedule <14d-out>
    env: PROD
    url: n/a — books directly (auto-book), then posts a confirmation embed to Discord
    host: the machine ./setup.sh was run on (single install; not fleet-replicated)
    config_scope: ts/.env on that machine (CRAPI_URL/KEY, Discord webhook + bot token, Anthropic API key) + policy.json + courts.json; reads the Morning Crew window through courtreserve-api GET /membership-rules (cached to state/membership-rules.json; policy.json's window is only the seed, and a booking run on the seed refuses series that straddle the window; #158); reads the standing patterns through courtreserve-api GET /fixed-events (live only when booking — a cached or seeded list books no standing slot and alerts; --dry-run still shows it); a pattern row whose place is set to anything but lincoln is dropped on every source, an unlabelled row being the club's (D-0323)
    verify: ./check.sh, and the logs under ~/Library/Logs/court_reserve/
    rollback: git checkout an earlier commit and re-run ./setup.sh
  - name: catch-up
    kind: mac-mini-launchd
    trigger: launchd com.whitemountain.catch-up — daily at 8:30 AM (installed/reloaded by ./setup.sh)
    source: ts/ops/run-catch-up.sh → ts/src/cli.ts catch-up --book
    env: PROD
    url: n/a — re-books any date in today..today+14 the 8:00 run left empty or never finished (#50); posts one Discord embed only when it found something; heartbeats daemon job scheduler-catch-up on exit 0
    host: same machine
    config_scope: same ts/.env; reads logs/booking_log_*.json written by the 8:00 run
    verify: ~/Library/Logs/court_reserve/launchd_catch_up.log — every date lists OK / MISSED / EMPTY / THIN / UNKNOWN with hours vs target
    rollback: launchctl unload the plist
  - name: boot-catchup
    kind: mac-mini-launchd
    trigger: launchd com.whitemountain.boot-catchup — at load (boot/login) and every 15 minutes (installed/reloaded by ./setup.sh)
    source: ts/ops/run-boot-catchup.sh
    env: PROD
    url: n/a — launchd does not fire a calendar time the machine was off, so after a restart the 8:00 booker, 8:30 catch-up and 8:45 pattern-gaps can be lost (2026-12-14). Past 8:10 / 8:40 / 8:55 it runs whichever of the three has not STARTED today (marker state/daily-runs/<job>-<date>, written by each wrapper at start), in order, once; otherwise a no-op. Each wrapper reports to the fleet recorder as usual (#163)
    host: same machine
    config_scope: none of its own — runs the three existing wrappers; state/daily-runs/ holds the markers
    verify: ~/Library/Logs/court_reserve/launchd_boot_catchup.log — "boot-catchup: <job> has not run today" lines only on a day something was missed
    rollback: launchctl unload the plist
  - name: pattern-gaps
    kind: mac-mini-launchd
    trigger: launchd com.whitemountain.pattern-gaps — daily at 8:45 AM, after the 8:00 booker and the 8:30 catch-up (installed/reloaded by ./setup.sh)
    source: ts/ops/run-pattern-gaps.sh → ts/src/cli.ts pattern-gaps --fix
    env: PROD
    url: n/a — asks per SESSION (not per day) whether every standing pattern in courtreserve.fixed_events has its occurrence in today..today+14 (rows of kind clinic_slot are skipped — the clinic rota owns them, D-0317); books what it can as ONE occurrence with all its courts, posts a Discord embed only when something is still open, heartbeats daemon job scheduler-pattern-gaps on exit 0
    host: same machine
    config_scope: same ts/.env; reads the standing patterns through courtreserve-api GET /fixed-events (live only — a cached or seeded list books nothing); keeps its memory of what earlier runs saw in state/pattern-gaps-seen.json (daemon D-0315) — a session seen once and later deleted or narrowed by hand is never put back. Deleting that file is safe and deliberate-only: the next run records the calendar as it stands and books nothing (with levels on, a protected slot more than 14 days out that is not on the calendar may still be booked). Priority levels (daemon D-0416) are read from courtreserve-api GET /session-priority and are OFF until the owner turns them on in the club database; on, this job may also CANCEL an empty lower session through POST /cancel, remembers it in state/yielded.json, and reads logs/booking_log_*.json as proof of what the robot placed
    verify: ~/Library/Logs/court_reserve/launchd_pattern_gaps.log — one line per gap with what was done; "Done: 14 days, N gap(s) — X filled, Y still open" (the first run with no memory adds "[first run with memory: calendar recorded as it stands, nothing booked]")
    rollback: launchctl unload the plist
  - name: contract-time
    kind: mac-mini-launchd
    trigger: launchd com.whitemountain.contract-time — hourly (StartInterval 3600; installed/reloaded by ./setup.sh)
    source: ts/ops/run-contract-time.sh → ts/src/cli.ts contract-time
    env: PROD
    url: n/a — for every "Contract Time" occurrence in the next 72h: at 48h emails the owner if a court is not full; at 24h gives back courts that would hold nobody (a part-filled court is kept and the owner told it is under 4); three releases in a row alerts Ron (nothing else); heartbeats daemon job scheduler-contract-time on exit 0 (the heartbeat job must be registered in daemon)
    host: same machine
    config_scope: same ts/.env; calls courtreserve-api GET /events/{id}/contract-owner and POST /events/{id}/contract-owner/notice (courtreserve-api #922 — needs its migration 0096 applied and the service restarted FIRST); ledger in state/contract-time-ledger.json. DRY by default: it emails and releases only with --live in run-contract-time.sh AND state/contract-time-approved.json present (Ron's press on the words card). Shipped dry
    verify: ~/Library/Logs/court_reserve/launchd_contract_time.log — one line per occurrence with owner, signed up, courts and what it did or would do; "Done: N occurrence(s), 0 failure(s) [dry run]"
    rollback: launchctl unload the plist (courts already given back are not undone by it)
  - name: check-waitlists
    kind: mac-mini-launchd
    trigger: launchd com.whitemountain.check-waitlists — 9:00, 11:00, 13:00, 15:00, 17:00 daily
    source: ts/ops/run-check-waitlists.sh → ts/src/jobs/checkWaitlists.ts
    env: PROD
    url: n/a — THREE halves. (0) capacity heal (ts/src/jobs/capacityDrift.ts): EDITS the people-limit on a play session whose limit disagrees with the number of courts it holds (5 / 10 / 14 / 18 for 1 / 2 / 3 / 4 courts, policy.json participant_limits). Unattended, one occurrence at a time via POST /events/courts with the SAME courts it already has and the right limit; never lowers a limit under the people already signed up, never RAISES a limit on a session with a waitlist (Court Reserve would notify those members itself, which is the ✅ expansion's business), never touches anything but a play session. `--no-capacity` disables it. (1) court expansion: PROPOSES to Discord, a human taps ✅, the listener executes. (2) duplicate-session cleanup (ts/src/jobs/duplicateEvents.ts): CANCELS a duplicate occurrence with a reported count of zero registrants, and MERGES a slot where more than one copy has registrants — moving each player onto the copy being kept via POST /events/registrations/move with notify=false, then cancelling the emptied copy only once its roster re-reads as empty. Both unattended; it posts what it did. This is the only unattended Court Reserve DELETE in the repo, and the only unattended write that touches a member's registration — `--dry-run` covers both halves, `--no-dedupe` disables the cleanup without touching expansion
    host: same machine
    config_scope: same .env
    verify: the job's log under ~/Library/Logs/court_reserve/ — the cleanup logs one line per duplicated slot and names every occurrence id it cancelled. FIRST RUN AFTER DEPLOY: run `npx tsx src/jobs/checkWaitlists.ts --dry-run` by hand from ts/ before the 9/11/13/15/17 clock fires it, and read what it says it WOULD cancel — `src/cli.ts` has no waitlist subcommand, so the command this line used to name did not exist. Holding the clock off while you look is `launchctl unload ~/Library/LaunchAgents/com.whitemountain.check-waitlists.plist`, and `launchctl load` the same path afterwards; the plist is RunAtLoad false, so loading it does not fire a run. Note that a bare `git pull` arms this job on its next tick — the jobs run out of the working tree through tsx with no build step, so the dry run belongs BETWEEN the pull and the next 9/11/13/15/17, not after `./setup.sh`. The capacity heal was proven live on 2026-11-14: a read-only sweep found 31 drifted of 104, a --fix run put all 31 right with 0 failures, and a fresh read came back 83 compliant and 0 off the table. POST /cancel has never been exercised against live Court Reserve, and whether a cancel emails an occurrence's registrants is unestablished — the cleanup only ever cancels occurrences with a REPORTED count of zero, so there is nobody to email on that path, but the first live run is still the first live run
    rollback: launchctl unload the plist; to keep expansion but stop the cleanup, add --no-dedupe to ts/ops/run-check-waitlists.sh; to stop the capacity heal, add --no-capacity to the same wrapper
  - name: fetch-history
    kind: mac-mini-launchd
    trigger: launchd com.whitemountain.fetch-history — weekly, Monday 7:00 AM
    source: ts/ops/run-fetch-history.sh → ts/src/jobs/fetchHistory.ts
    env: PROD
    url: n/a — writes into history/
    host: same machine
    config_scope: same .env
    verify: a fresh dated file in history/
    rollback: launchctl unload the plist
  - name: listener
    kind: mac-mini-launchd
    trigger: launchd com.whitemountain.listener — persistent (RunAtLoad + KeepAlive)
    source: ts/ops/run-listener.sh → ts/src/discord/listener.ts
    env: PROD
    url: n/a — handles !book / !move / !schedule and waitlist expansions in Discord
    host: same machine
    config_scope: same ts/.env (Discord bot token / webhook)
    verify: launchctl list | grep com.whitemountain.listener; react in Discord and confirm it acts
    rollback: launchctl unload the plist
  - name: checkin
    kind: mac-mini-launchd
    trigger: launchd com.whitemountain.checkin — weekly, Monday 6:00 AM
    source: ts/ops/run-checkin.sh → ts/src/jobs/checkinPast.ts --execute --days 8
    env: PROD
    url: n/a — checks in players on past events so attendance history is accurate
    host: same machine
    config_scope: same ts/.env
    verify: the job's log under ~/Library/Logs/court_reserve/
    rollback: launchctl unload the plist
  - name: cr-browser-session
    kind: none
    trigger: MANUAL, interactive — step 8 of ./setup.sh opens a browser to log in
    note: used by the Python rollback path only; the seven TS jobs reach CR via courtreserve-api
    source: cache/chrome_profile/
    env: PROD
    url: n/a
    host: same machine
    config_scope: the saved Chrome profile — NOT in the repo, NOT recreatable by a deploy
    verify: cache/chrome_profile/Default/Cookies exists and the scheduler can fetch a schedule
    rollback: delete the profile and re-run `python cr_client.py --login`
```

## What ships from this repo

| Target | Trigger | Runs |
|---|---|---|
| `scheduler` | launchd | daily 8:00 AM |
| `catch-up` | launchd | daily 8:30 AM — re-books what 8:00 missed |
| `pattern-gaps` | launchd | daily 8:45 AM — is every STANDING session on the calendar? books what it can, alarms on the rest |
| `boot-catchup` | launchd | at load + every 15 min — runs a morning job launchd missed while the mini was off |
| `contract-time` | launchd | hourly — Contract Time 48h/24h court checks + owner email (dry until approved) |
| `check-waitlists` | launchd | 9:00 · 11:00 · 13:00 · 15:00 · 17:00 daily |
| `fetch-history` | launchd | Mondays 7:00 AM |
| `checkin` | launchd | Mondays 6:00 AM |
| `listener` | launchd | persistent (`KeepAlive`) |
| `cr-browser-session` | hand-run, once | — |

## Targets

### Install / update — `./setup.sh`

```bash
cd ~/data/web/wmpc/projects/court-reserve-scheduler
git pull && ./setup.sh
```

It builds the venv, installs dependencies and Playwright's Chromium, installs
the `ts/` node dependencies, creates `.env`, **installs and reloads all seven
launchd agents from [`ts/ops/`](./ts/ops/)**, and walks the first-time Court
Reserve login. `./setup.sh --restore <bundle.tar.gz>` restores a prior install's
`.env`, history, browser profile, and booking logs.

**`setup.sh` installs the TS plists — never the Python ones.** It used to read
`ops/*.plist`, which meant a routine `git pull && ./setup.sh` silently undid a
completed [`ts/ops/cutover.sh`](./ts/ops/cutover.sh): the labels are identical,
so nothing looked wrong, and the next morning's 8 AM scheduler quietly dropped
from auto-book back to post-and-approve. To go back to Python deliberately, run
[`ts/ops/rollback.sh`](./ts/ops/rollback.sh) — never by re-running setup.

**The plists are templates, not literals.** `ts/ops/*.plist` hardcode
`/Users/notronwest/data/web/wmpc/projects/court-reserve-scheduler`, and
`install_plist()` rewrites that prefix to the actual install directory (and
`$HOME/Library`) with `sed` as it copies each one into `~/Library/LaunchAgents`.
So a checkout under a different directory name still works — but only because the
substitution happens at install time, which is why a **moved repo needs
`./setup.sh` re-run**, not just a `git pull`.

Uninstall: `./uninstall.sh` — unloads the agents, removes the plists and the logs
under `~/Library/Logs/court_reserve/`, and offers to delete the project
directory. It does not touch Discord, the Anthropic key, or Court Reserve itself.

### Release clone — before and after the move (D-0293)

The repo is **ready** to run from a release clone at
`~/data/web/wmpc/releases/court-reserve-scheduler`. Creating that clone and moving
the jobs onto it is a separate, approved step; nothing here changes what runs until then.

- **Before the clone exists (true today):** the jobs run from this checkout, and
  `git pull && ./setup.sh` is the deploy, exactly as above.
- **After the clone exists:** the jobs run from the clone, and `setup.sh` **refuses**
  to run from any other path (it prints the clone's path and exits 1, writing nothing).
  A commit is released with `release.sh` from the daemon repo
  (`infrastructure/release/`), which runs `setup.sh` inside the clone with
  `WMPC_RELEASE_NONINTERACTIVE=1` and stdin closed: no prompts and no Court Reserve
  browser login (that step serves only the Python rollback).
- **The release contract, all tracked at the released commit:** `setup.sh` (above),
  `verify.sh` (wraps `./check.sh`; exit 0 is the only pass), and
  [`RELEASE-LINKS`](./RELEASE-LINKS) — the gitignored state the jobs read between runs
  (`.env`, `ts/.env`, `logs/`, `state/`, `history/`, `cache/`), linked from the shared
  checkout so a new clone never starts empty. `logs/` matters most: the 8:30 catch-up
  reads the booking ledger the 8:00 run wrote there, and the listener keeps pending
  approvals there. The jobs resolve `../logs`, `../state` and `../history` from `ts/`,
  so the links work unchanged. The sibling they reach (`daemon`, for heartbeats) is an
  absolute `$HOME/...` path (`WMPC_DAEMON_DIR`), unaffected by `releases/`.
- **Deploy:** `release.sh` for a commit. **Verify:** `./verify.sh` in the clone, then the
  checks under "Verify a deploy". **Roll back:** `release.sh --rollback`.
  `ts/ops/rollback.sh` stays inside the clone and only swaps launchd plists back to
  Python; a rollback of the *code* goes through `release.sh --rollback`.

### cr-browser-session — the part no deploy can recreate

The saved Chrome profile in `cache/chrome_profile/` **is** the Court Reserve
session. It is created by a human logging in through a real browser window and is
not in the repo. If it's missing or expired, every scheduled job fails at login
and the system looks broken in a way no redeploy fixes:

```bash
python cr_client.py --login
```

## Environments & variable scopes

One environment, one machine. Everything is **`ts/.env`** on that machine, plus
two committed policy files:

- **`ts/.env`** — `CRAPI_URL`/`CRAPI_KEY` for `courtreserve-api`, Discord webhook
  / bot token, Anthropic API key, and optionally `CR_STATE_DIR` (defaults to
  `../state`). Gitignored; see [`ts/.env.template`](./ts/.env.template). The
  repo-root `.env` still feeds the Python rollback path — keep both populated
  on the host.
- **`policy.json`** — booking policy the recommender applies; also the fallback
  seed for the standing weekly pattern (`fixed_events`, D-0056) when
  `courtreserve-api GET /fixed-events` and the local cache are both unavailable.
- **`courts.json`** — court inventory.
- **`state/fixed-events.json`** — last-good cache of the `GET /fixed-events`
  read, written on every successful fetch (not committed). On a failed read the
  scheduler falls back to this cache, then to `policy.json`'s seed, and posts a
  Discord alert either way. A row whose `until` has passed is dropped on every
  source, so a stale cache cannot resurrect a retired slot; so is a row whose
  `place` is set to anything but `lincoln`, an unlabelled row being the club's
  (D-0323) — see `CLAUDE.md` → The standing weekly pattern (D-0056).

Both JSON files are **committed**, so changing them is a code change and takes
effect on the next scheduled run — no restart needed for the cron-style jobs, but
the persistent `listener` needs a reload to pick up code changes.

**This is a single install, not a fleet install.** Unlike the daemon agents, the
scheduler has no host gate — whichever machine you run `./setup.sh` on starts
running the jobs. Running it on a second machine would double-book.

## Verify a deploy

```bash
./check.sh
```

Plus:

```bash
curl -s localhost:8787/health          # courtreserve-api must be up
launchctl list | grep com.whitemountain
```

The scheduler leaves two durable traces of each auto-book run: a confirmation
embed in Discord, and `logs/booking_log_<date>.json` listing every reservation
with its CR occurrence id.

Logs live under `~/Library/Logs/court_reserve/`.

## Roll back

`git checkout <earlier-commit>` and re-run `./setup.sh` — it reloads all seven
agents. To stop a single job, `launchctl unload ~/Library/LaunchAgents/<label>.plist`.
To remove everything, `./uninstall.sh`.

To fall back from TypeScript to the Python jobs, run
[`ts/ops/rollback.sh`](./ts/ops/rollback.sh), which restores the plists backed up
under `~/Library/LaunchAgents/.python-plist-backup/`. Note that a later
`./setup.sh` re-installs the TS plists, so a rollback holds only until the next
setup run.

## Does NOT deploy from here

- **Pushing to `main`.** No CI. Merged code is live only after `./setup.sh` on
  the host.
- **The Court Reserve HTTP service.** [`courtreserve-api`](../courtreserve-api)
  is the shared service other apps call; it's a separate repo with its own
  launchd jobs and its own CR session. This repo is the *booking brain*, not the
  API.
- **`session-manager`'s CR scraping.** It imports `cr_client` from this repo as a
  **sibling checkout on disk** — that's a code dependency, not a deploy.
- **The browser session.** Never recreated by a deploy; a human has to log in.

## Deeper docs

- [`README.md`](./README.md) — quick start, manual setup, and what each piece does.
- [`docs/`](./docs/) — the TS rewrite plan and design notes.
- [`MANIFESTO.md`](./MANIFESTO.md) — intent.
- `../wmpc-meta/conventions/deployment-doc.md` — why this file exists and its shape.
