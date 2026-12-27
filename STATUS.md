# STATUS — CourtReserve Scheduler

> Append-only session front door. Newest entry on top. New entries supersede old;
> never rewrite history. Deeper detail lives in [`docs/TS-REWRITE-PLAN.md`](docs/TS-REWRITE-PLAN.md)
> and the GitHub issues/PRs linked below.

---
## 2026-12-27 — Priority levels for weekly sessions, shipped switched off (daemon D-0416)

Committed, protected, standard, filler. The 10:00 Unleashed was skipped by the 2-hour gap rule because it
shares an event with the 8:00. With levels on, both book, a protected slot is booked 21 days out, and it can
take a court from an empty session the robot placed itself. New `priority.ts`, `takeBack.ts`,
`sessionPriority.test.ts`; `pattern-gaps --preview` writes nothing. Off or unreadable, booking is unchanged
(tested against a build with no levels). Needs courtreserve-api's `GET /session-priority` first.

---
## 2026-12-15 — Morning twin routing re-checked against the real policy ([#165](https://github.com/notronwest/CourtReserve-Scheduler/issues/165))

Builder. Routing was already correct; no booking code changed. The Dec 24 Intermediate session was booked at
1:00 PM on the parent (booking log, 12-10) and later hand-moved to 11:00 in Court Reserve; the Dec 16 Advanced
Intermediate session is in no scheduler booking log. New `ts/tests/morningTwinLivePolicy.test.ts` pins both on
their real twins (2441177 / 2441172) via routeEventId, `!book` and the recommender. Python rollback does not
route (unchanged). Stray dates are for the courtreserve-api move job. PR #166.

---
## 2026-12-14 — Contract Time first, never "made way"; morning jobs re-run after a restart ([#163](https://github.com/notronwest/CourtReserve-Scheduler/issues/163))

Builder. Pass 0 of the recommender books Contract Time patterns before any other pattern of the day;
pattern-gaps never files a contract as `made_way` (it stays `no_court`, alarms, exits non-zero, names
`held_by`). New `com.whitemountain.boot-catchup` agent (RunAtLoad + every 15 min, `ts/ops/run-boot-catchup.sh`)
runs the 8:00/8:30/8:45 job that has no `state/daily-runs/<job>-<date>` marker once its time has passed; each
wrapper writes its marker at start. Tests: `contractTimePriority.test.ts`, `bootCatchup.test.ts`. Three
`catchUp.test.ts` tests time out on `main` too (not touched). **Live step:** `./setup.sh` on the mini installs the new agent.

---
## 2026-12-01 — open play split at Morning Crew's free window: morning twins ([#155](https://github.com/White-Mountain-Pickleball-Club/court-reserve-scheduler/issues/155))

Built in an interactive session at Ron's ask (card taken off Mr. Robot's lane). `ts/src/windowRules.ts`
gains `routeEventId` (writes: a session starting Mon–Thu 08:00–11:59 goes on the level's
`morning_event_id`) and `parentEventId` (reads: every count/match is by family). Wired into the recommender
(`add()`, existing-item counts, LLM re-validate), `!book` (before preview), `!move` (family match; refuses a
move across the window on a split level), waitlist scan (twins scanned under their own name),
fix-imbalance (levels by family, Intermediate bookings routed), the 8:45 sweep (reads by family, fresh
bookings routed, widen uses the occurrence's own event) and the scheduler's standing-ledger lookup. Open
Play Unleashed is booked only by standing-pattern rows pinning 2337796, so it gets its twin through
`policy.json` `morning_crew_twins` (kept out of `approved_events`). Tests: `ts/tests/morningCrewTwins.test.ts`
(24). **Inert until twin ids are in `policy.json`.** **Open (live step):** create the five twins on the
mini via courtreserve-api copy-create (`<parent> — Morning`, Morning Crew visible/open/$0, read back), put the
ids in `policy.json`, release, dry run; then each parent's Morning Crew → $12 once its last in-window
session has passed. The Python rollback path does not route.
## 2026-12-02 — Morning Crew window read from the membership rules, cached ([#158](https://github.com/White-Mountain-Pickleball-Club/court-reserve-scheduler/issues/158))

`ts/src/membershipRules.ts` reads the window from `courtreserve-api GET /membership-rules` (live → `state/membership-rules.json`
cache → `policy.json` seed, alert on anything but live) and overlays it on the policy so `windowRules.ts` is unchanged. A booking
run on the seed refuses series that straddle the window. `recommender.py` `morning_crew_rule` reads the same cache. CLAUDE.md,
DEPLOYMENT.md `config_scope` and the tests updated. Not touched: routing a session to its morning twin (open PR #156 for #155 —
it will need to take the window from the same overlay on merge).

---
## 2026-11-29 — mixed Contract Time judged as one contract ([#147](https://github.com/notronwest/CourtReserve-Scheduler/issues/147))

`ts/src/jobs/contractTime.ts` pairs a mixed contract's two halves from `GET /contract-time` (`indexRecords`,
`resolveUnits`) and judges them together (`planMixed`): combined fullness, one notice per contract
(`POST /contract-time/{id}/owner-notice`), 24h give-back through `POST /contract-time/halves/limit` first and
the court release second, per-contract streak. Unresolved pairs (no `mixed` field, partner missing, court count
disagrees with the record) are skipped and alarmed once; an unreadable record read stops the run. Tests in
`ts/tests/contractTime.test.ts`. **Open:** one-court growth at 24h (Ron's 11-27 rule; free) is not built — the
service has no growth notice; filed as its own card. After merge + `./setup.sh`, run `cli.ts contract-time`
dry and confirm Bill's pair lists as one contract with 3 courts, then `contract-time-held.json` can go.
---
## 2026-11-23 — a start time with seconds no longer kills the morning run ([#139](https://github.com/notronwest/CourtReserve-Scheduler/issues/139))

`resolveFixedEvents` (`ts/src/fixedEvents.ts`) now reduces every row's start/end to `HH:MM` on every source
(live, cache, seed), so the booker, catch-up, 8:45 sweep and the ledger key all see one spelling. A row whose
time cannot be read is skipped and named in the Discord alert; the rest of the day books. Rows were not
repaired by SQL. **Open:** deploy on the mini, re-run catch-up, confirm Dec 7 reads back; the
courtreserve-api Contract Time writer should write `HH:MM` (to be filed there).
## 2026-11-23 — a brand-new weekly pattern is missing, not removed ([#140](https://github.com/notronwest/CourtReserve-Scheduler/issues/140))

`beforeLedger` (`ts/src/standingLedger.ts`) now takes the pattern's `created_at`: created on/after the
ledger start → absent + unrecorded is a gap to book, not `removed`. No `created_at` / unreadable ledger
stay fail-closed. PR #142. Next: after merge + `./setup.sh`, dry run should list Nov 30–Dec 3 7–10 AM
Open Play Unleashed as missing; post per-date outcome on #140.

---
## 2026-11-22 — Contract Time 48h/24h court checks + owner email ([#137](https://github.com/notronwest/CourtReserve-Scheduler/issues/137))

New hourly job (`ts/src/jobs/contractTime.ts`, `cli.ts contract-time`, `com.whitemountain.contract-time`).
Rules and part-filled-court answer are in CLAUDE.md "Contract Time checks". Built against courtreserve-api
#922's two routes. **Ships dry**: acts only with `--live` AND `state/contract-time-approved.json`. Open
before live: courtreserve-api migration 0096 + restart on the mini; the words card for Ron; the
`scheduler-contract-time` heartbeat job registered in daemon; the watched dry run on the mini (also the
first check of the owner-field markup). **Not live until `./setup.sh` runs on the club Mac mini.**

---
## 2026-11-19 — the gap sweep stops booking back sessions you deleted ([#118](https://github.com/notronwest/CourtReserve-Scheduler/issues/118))

The daily run, catch-up and the 8:45 sweep record every standing session they book in
`courtreserve.standing_bookings_ledger` (courtreserve-api #717, applied on the mini); the sweep reads it
back (`ts/src/standingLedger.ts`, `scanPatternGaps`). Booked-then-gone → `removed` (never re-booked,
shown once); never booked + every court held → `made_way` (shown once; "once" lives in
`state/pattern-gaps-reported.json`, written only by `--fix` runs); today/tomorrow → `too_soon` (never
booked or widened); ledger unreadable → `ledger_down` (nothing absent is booked, run exits non-zero).
**Cutoff is `ledger_started_on` + 14 days**, not `ledger_started_on` itself: the daily run books 14 days
ahead, so a date inside that lead may have been booked before the ledger existed. Until ~2 weeks of
bookings accrue, absent sessions read as removed (fail-closed, as ruled). Report ends with the
five-count line. Catch-up re-running Pass 0 on an empty day is NOT ledger-aware yet. **Not live until
`./setup.sh` runs on the club Mac mini.**

---
## 2026-11-19 — the session-size sweep leaves a size set by hand ([#133](https://github.com/notronwest/CourtReserve-Scheduler/issues/133), D-0337)

`ts/src/jobs/capacityDrift.ts` now remembers, per occurrence, the court count at which it saw the
session carrying the table's number (`state/capacity-seen.json`; file handling shared with the
pattern-gap memory via `fileLedgerMemory`). Same court count + different number → `hand_set`: not
written, not posted. First run with no memory records the calendar and writes nothing. Memory is
written only from a re-read; an unwritable memory fails the run (after the waitlist scan). Tests in
`ts/tests/capacity.test.ts`. **Not live until `./setup.sh` runs on the club Mac mini.**

---
## 2026-11-16 — no noon starts Mon–Thu, and no series mixes the Morning Crew window ([#129](https://github.com/notronwest/CourtReserve-Scheduler/issues/129))

Two hard rules agreed with Ron, in `policy.json` `hard_constraints` (7 and 8), mirrored in
`ts/src/windowRules.ts` + `recommender.py`. 7: nothing starts 12:00 Mon–Thu — free-slot generation
skips it and Pass 0 skips a fixed event asking for it as `noon_start` (flagged, never moved).
8: a series is split by START time into inside (Mon–Thu 08:00–11:59) and outside; a mixed standing
series is logged by the 8 AM run, never rewritten. Tests: `ts/tests/windowRules.test.ts`.
Live pattern has no noon Mon–Thu rows.

---
## 2026-11-14 — the standing-slot reader learns about PLACE, before the column exists (D-0323)

Ron teaches the same Third Shot Academy clinics at a second club — Concord (Capital City
Pickleballers, Court Reserve organisation 16667) — beside Lincoln (White Mountain Pickleball,
organisation 13268). Both places' standing slots will live in ONE `courtreserve.fixed_events`
table, and `GET /fixed-events` is a `select *` over it, so the moment a Concord row exists this
repo would read it as the club's and book it onto a club court. This is **step (a) of D-0323
rule 9** — the reader learns about the place BEFORE any writer emits one — and it must be
deployed on the mini before step (c), the migration that adds the column.

**Nothing changes behaviour today**, and that is the design: no row carries a place yet, so the
filter keeps everything it is given.

### ✅ Done ([#125](https://github.com/notronwest/CourtReserve-Scheduler/issues/125), PR #126)

- `FixedEvent` (`ts/src/policy.ts`) carries an optional `place`.
- `dropOtherPlaces` (`ts/src/fixedEvents.ts`) is the one answer to "whose slot is this?",
  applied **once in `finish()`**, beside `dropExpired`, after source selection — so the live
  read, the `state/fixed-events.json` cache and the `policy.json` seed cannot disagree. Grepped:
  `cr.fixedEvents()` has exactly one caller, so there is no bypass.
- **The rule is asymmetric on purpose. A place that is PRESENT and not `lincoln` is dropped; a
  row carrying NO place — missing key, `null`, or blank — is KEPT, because it is the club's.**
  The card's first draft said to drop a place that is "absent or unknown", which would have
  dropped every row on the wire at deploy time and silently stopped the club's own standing
  weekly sessions being booked. It was corrected before any code was written. A `select *` taken
  between the column being added and the backfill landing also serves `place: null` on every
  row — same hazard, different spelling, also kept.
- Applied **before** the `until` cutoff and the cadence check, so a Concord row never shows up in
  the retired-row log or the unusable-cadence alert.
- A dropped row is **logged once per resolve** and deliberately does **NOT** raise the Discord
  failure alert: a Concord row is the table's normal state, not a failure, and alerting would
  post every morning. The 8:45 gap job now passes `{ log }` into the reader, which it never did
  — its retired-row and other-place lines were going to a no-op logger.
- 12 new tests (`ts/tests/fixedEventsPlace.test.ts`) push **raw wire rows** through the real
  chain: a JSON string off a stubbed `fetch` → the real `CourtReserveClient.fixedEvents()` →
  the real `resolveFixedEvents` → the real `recommend()` and `scanPatternGaps`. A hand-built
  `FixedEvent` would have proved nothing about the hazard, which lives in what the wire carries.
  `request()` is a bare `JSON.parse` and `fixedEvents()` returns `items` under a cast, so an
  unknown `place` key survives to the filter — no parser change was needed.
- **The Python tree needed no filter.** `DEPLOYMENT.md` says it is the rollback path, not the
  live one, and `recommender.py` reads fixed events only from `policy.json`'s committed seed
  (`policy.get("fixed_events", {}).get("events", [])`) — it never calls `/fixed-events` or the
  database, so a Concord row cannot reach it.
- `npm test` 335 passing across 24 files; `tsc --noEmit` clean.

### 🔜 Next (not this change)

- **Step (c): the migration** that adds `place` to `courtreserve.fixed_events`, NOT NULL under a
  check constraint, every existing row backfilled to `lincoln`. It must not land until this is
  deployed on the mini.
- Step (b) is already green in the booking service (its PR #673): it resolves the organisation
  from a `place` parameter and leaves an un-placed call exactly as it was, so this repo's
  outbound calls keep working untouched. **Adding a `place` parameter to this repo's calls is a
  later step, deliberately not done here.**
- Once the service emits a place on every row, an absent place becomes a fault to log rather
  than a row to keep. A later card.

---
## 2026-11-14 — a play session's size comes from its court count, and the calendar is healed to it (D-0319)

Ron, 2026-11-13: *"we either have too few or too many courts for the maximum participants ... all
single courts have 5 maximum, 2 courts has 10 maximum, 3 courts has 14 maximum and 4 courts has 18
maximum. All have 4 minimum ... I just fixed two reservations within the next 2 weeks -- make sure
this gets fixed and that we add this into the healing process incase something gets accidentally
modified that doesn't meet this criteria."*

**Measured before anything was changed.** `/events/registrations` over the 29 events on the live
14-day calendar: **51 of 109 occurrences disagreed with the table.** Six two-court Advanced Open
Plays at 4, eleven two-court Structured Plays at 8, five four-court Open Play Unleashed at 20, two
one-court Women's Intermediate at 10, and the rest clinics / rentals / a town hall carrying their own
deliberate numbers. The two Ron had fixed by hand came back **compliant**, which is what established
the reader was right: a two-court Advanced Intermediate Open Play on 11/15 and a two-court Mens
Advanced Plus on 11/26, both at 10. Fifty single-court Open Plays were already at 5, so 5-on-one-court
was the house rule before this; nothing else was.

**The cause: there was no single answer, so the calendar carried four.**

1. The standing-pattern rows stored a cap per slot — `booking.multi_court_workflow.max_participants_per_two_court_event` was **8**, "4 per court".
2. `patternGaps.scaledCap` scaled that stored number proportionally when a slot landed on fewer courts than it wanted.
3. `checkWaitlists.buildProposal` divided whatever cap an occurrence was **carrying** by its court count and multiplied back up — so 10 on two courts proposed **15** on three where the rule says 14, and an occurrence already at a wrong cap propagated that wrongness into every expansion.
4. `execute.bookOne` sent `max_people` **only when the recommendation carried one**, so every Pass 1 and Pass 2 session — the bulk of the calendar — was booked at whatever default its Court Reserve event held.

**The fix.** `policy.json` `participant_limits` holds the table; `ts/src/capacity.ts` `capForCourts` is
the one reader, mirrored by `cap_for_courts` in `recommender.py` so the rollback path cannot disagree
with the live one. The cap is **derived from the courts an occurrence actually holds** and the stored
`max_participants` is no longer consulted anywhere. All four call sites above now ask the same
function. `loadParticipantLimits` **throws** on a policy with no table: 0 reads as "leave Court
Reserve's default alone" to `/book` and as "compliant" to the heal, so a missing rule must not look
permissive — which is exactly what the test fixtures proved when they first ran without the block.

**The healing half** is `ts/src/jobs/capacityDrift.ts`, inside the five-times-a-day waitlist job,
**before** the waitlist scan: `/waitlists` returns only occurrences that are FULL, and a session
wrongly capped at 4 reads as full while it has room for 10. Caps are read from
`GET /events/registrations` (the `/schedule` feed carries `MembersCount` and nothing about MaxPeople)
and written with `POST /events/courts` — the same courts it already has plus the right cap, which
ticks `EditOnlyCurrentOccurrence`, so a heal rewrites one occurrence and never the series.
`npx tsx src/cli.ts capacity` is the same sweep read-only; `--fix` writes; `--no-capacity` on the
waitlist wrapper disables it.

Three limits it will not cross, each from a shape on that live calendar:

- **Never lower a cap below the people already signed up** — 11/16 10:00 Open Play Unleashed held
  **20** against a table value of 18. More people than places is a roster problem; shrinking the cap
  under them conceals it.
- **Never RAISE a cap on an occurrence with a waitlist** — 11/16 17:00 Co-ed Advanced Open Play, 4 of
  4 with **3 waiting**. Court Reserve notifies those members itself when room appears, so that is a
  send to a member: the ✅ expansion Ron approves by hand, which the same job proposes two steps later.
  Lowering such a cap is fine; nobody is promoted by a cap coming down.
- **Play sessions only**, matched on the event name (`participant_limits.governs.name_patterns`) rather
  than a list of event ids, because a new level appears under a new id every few months and a list
  silently stops covering it. The 18 clinics / rentals / school group / town hall are named in the
  report and never touched.

**Proved live on the mini, in this order** — read-only sweep, `--fix`, then a fresh read:

```
dry   104 occurrence(s) — 18 not_governed, 1 below_roster, 31 fixable, 1 waitlist_holds, 53 compliant
fix   31 put right, 0 failed, 2 held back        (every write logged, 05:08–05:21Z)
read  103 occurrence(s) — 18 not_governed, 1 below_roster, 1 waitlist_holds, 83 compliant
      0 put right, 0 failed, 2 held back, 0 still off the table
```

The 104 → 103 is one occurrence passing out of the window as the clock moved, not a loss.

**Two bugs the work turned up and fixed in the same change.** `eventNamesFromSchedule` used `??`
where Court Reserve sends an **empty** `EventName` and the name is on `ReservationType` — such an
event would have been dropped from the name map, leaving every one of its occurrences permanently
`courts_unknown` and unhealable; the test caught it before it ran live. And the first `--fix` run
ended *"31 put right … 31 still off the table"* and **exited non-zero** on that count: a row the scan
called `fixable` keeps that verdict after it is written, so the summary was counting the scan's
judgement rather than the outcome, and a completely successful run would have withheld the wrapper's
heartbeat and alarmed the watchdog. Both held by `ts/tests/capacity.test.ts` (15 new tests; 323
passing).

Also here: `scripts/regen_goldens.py` now covers `golden_history_2026-07-13`, which was produced by
hand and so had no way to be re-baselined when behaviour changed on purpose — it was the last test
still failing after the deliberate change, and hand-editing it would have hidden the next one.

**The minimum of 4 is recorded and reported against, not written.** The occurrence edit form exposes
`MaxPeople` only — `browser_automation.form_fields.edit_form` is the whole field list and there is no
minimum on it. Court Reserve does carry one on the **event** form as `RequireMinRegistrants`, which
`courtreserve-api` lists as an uncharacterised field (`cr_profile.json` `unmapped.fields`). Writing
the 4 needs that field mapped first, and that is filed for Mr. Robot. **Nothing enforces the 4
today** — the heal prints it in its report so a reader can see the rule, and does not check against it;
the table could not violate it anyway, its smallest value being 5. D-0319's forbids say so, so the gap
stays explicit rather than reading as closed.

Open from this: whether the clinics, contract-time rentals, the school group and the town hall should
follow the same table or keep their own numbers — one ledger line, not decided here. Still open from
the entries below: no required test check on this repo; catch-up rebuilds a completely empty day; the
two renamed events' rows keep their old names.

---
## 2026-11-12 — the gap sweep no longer alarms on clinic slots (D-0317)

Ron, asked whether to quiet the daily alarm for the clinic rows the check can never book:
*"Yes, quiet them"*. A `fixed_events` row of kind `clinic_slot` is forbidden an event id by a
database check, so `scanPatternGaps` could only ever report it as `no_event`, on every date,
every morning — which is why none of the job's 26 logged runs ended clean. The scan now skips a
row whose `kind` is `clinic_slot` (`FixedEvent.kind`, new). Keyed on the kind, not the name; an
ordinary row with no event still alarms. Tests: `ts/tests/patternGaps.test.ts`, 307 passing.

Old vs new on the mini, report-only, Discord blank, against a scratch copy of the memory with
the clinic entries removed (the baseline of this morning hides them until 11/17, so a run
against the live memory would have passed on either commit): old `9 gap(s) … 9 still open`,
exit 1; new `0 gap(s)`, exit 0. Live memory untouched.

Still open from the entry below: no required test check on this repo; catch-up rebuilds a
completely empty day; the two renamed events' rows keep their old names; the 11/12 10:00
disappearance.

---
## 2026-11-12 — the gap sweep stops re-adding sessions that were renamed, deleted or narrowed by hand (D-0315)

Ron: *"the 'missing' events are re-added. However, they aren't missing -- I've either deleted them
or altered them (moved them to 1 court instead of 2)"*. Three faults in `ts/src/jobs/patternGaps.ts`,
each measured on the live calendar and in `launchd_pattern_gaps.log` before anything was changed:

1. **A session was recognised by NAME only.** Events 2316716 and 1267066 had been retitled in Court
   Reserve ("Co-Ed Advanced Intermediate Structured Play", "Women's Advanced Open Play") while their
   `fixed_events` rows kept the old titles. The folded names no longer contained one another, so a
   session on its courts read `has=0` and a second copy was booked: Fri 11/13 11:00 six mornings
   running (11/7–11/12), and duplicates left standing on 11/20 11:00, 11/23 17:00 and 11/24 16:00
   (courtreserve-api's calendar audit lists all three as split sessions, registrants zero).
   Fix: `isSession` — the Court Reserve event first, the name second, either is enough.
2. **A delete leaves no trace** (a cancel does, and was already respected). Fix: the sweep keeps a
   memory, `state/pattern-gaps-seen.json` — seen before and absent now is a person's delete.
3. **A session cut to one court read as short** and was widened back (11/12 17:00 that morning).
   Fix: whole before and narrower now is a person's edit.

The memory is written only from a calendar read (one extra `/schedule` after a booking), never from
a booking's reply. With no memory the run records the calendar as it stands and books nothing.

**Old vs new on the live calendar, same patterns and items, no memory:** 21 gaps → 19. The six that
went are exactly the renamed sessions (11/13, 11/16, 11/20, 11/23 Co-ed Intermediate Structured Play;
11/17, 11/24 Women's Advanced Contract Time); three of those slots now read `duplicate`, which is
what they are. 304 tests green, 17 new.

The memory looks one day further than the repair does, so a date the 8:00 booker has just created
is seen the same morning, a day before this job may touch it.

**No required check runs these tests.** The repo's checks are the issue link and the capability
manifest; `npm test` is run by whoever builds the change. Said here because D-0315's
`enforced-by` leans on the suite.

**Not changed, and worth someone's attention:**
- Ten of the remaining gaps are "Third Shot Academy Clinic" rows with no Court Reserve event. They
  alarm on every date, every day: of the 26 runs in `launchd_pattern_gaps.log`, none ended with
  nothing open, so the job has never sent its heartbeat.
- The `fixed_events` rows for the two renamed events still carry the old names.
- The 8:30 catch-up re-books a date with NOTHING on the calendar (`empty`) without consulting this
  memory. A day thinned by hand is left alone; a day cleared completely would be rebuilt.
- One disappearance was not explained: "booked 11/12 10:00 Co-Ed Advanced Structured Play on #3, #4"
  at 8:45 was absent from the 11:00 read. Deleted by hand or never landed — not determined.

---
## 2026-11-09 — Discord posts quietly; only a pressable card rings (#116, D-0308)

Every body `discord_notify.py`, `discord_listener.py` and `ts/src/discord/rest.ts` (`postEmbed`,
so every TS poster) POST now carries `flags: 4096` (SUPPRESS_NOTIFICATIONS), ORed into any flag
already set. Tests: `test_discord_quiet.py`, and a block at the end of `ts/tests/discord.test.ts`.
Left as-is, outside the three named files: `check_waitlists.py` and `test_connections.py` still
post unflagged (Python rollback path / connection probe). Approval-shaped plain lines now quiet:
the recommendations embed ("Reply with all/none"), the `!book`/`!move` previews, the waitlist
expansion alert.

---
## 2026-11-08 — a standing pattern runs only inside [anchor_date, until] (#111)

`onWeekStatus` (`ts/src/policy.ts`) now returns `off` before `anchor_date` and after `until` for
every cadence, weekly included; null edges behave as before. Pass 0, the level tally, the gap
scan and its fixer all read it, so none can book or report a date outside the run. The
whole-pattern drop in `dropExpired` is unchanged. Tests: `ts/tests/patternRange.test.ts`.
Seeding the clinic patterns is daemon's, after this ships.

---
## 2026-11-06 — ready to run from a release clone (#108, D-0293)

`setup.sh` refuses outside `releases/court-reserve-scheduler` once that clone exists, and has
`WMPC_RELEASE_NONINTERACTIVE=1` (no prompts, no browser login). Added tracked `RELEASE-LINKS`
and `verify.sh` (wraps `check.sh`); `DEPLOYMENT.md` has the before/after. Jobs already resolve
`../logs|state|history` from `ts/`, so links work unchanged. Tests: `ts/tests/releaseClone.test.ts`.
Nothing runs differently until the clone is created (separate approved step). Two `catchUp`
`--book` tests time out on clean `main` too; not addressed.

---
## 2026-10-27 — the 8:00 run and the 8:30 catch-up report "started" and "finished" (#85, D-0154)

`ts/ops/fleet-run.sh` (sourced by `run-scheduler.sh` and `run-catch-up.sh`) calls daemon's
`run-report.sh start|end`. Both calls are timeboxed to 2s and their result ignored, so a dead
endpoint cannot delay or skip a booking; the recorder itself only spools locally. Outcome:
all booked and none failed -> `ok`; some booked / some failed -> `degraded`; nothing booked on
error -> `failed` (catch-up: exit 0 -> `ok`, else `failed`). The 8:00 self-heal window through
8:30 is declared in daemon's `JOBS` (`scheduler-daily heal=30`). These wrappers have no host
gate or lock of their own, so `start` is the first thing after the date is computed.
Tests: `ts/tests/runReport.test.ts`. No deploy-shape change (`./setup.sh` installs the same
wrappers).

---
## 2026-10-25 — EVERY cancel this repo sent was a 422. Found by the first live run.

The first live run of the duplicate-merge one-off (`ts/scripts/oneoff-live-duplicate-merge.ts`,
on the mini) booked its two test occurrences, failed at registration on the money gate, and
then **could not clean up** — both occurrences stayed on the live calendar. That second
failure is the real find.

**`POST /cancel` needs three facts, not one:** the occurrence id, the parent `event_id` (to
open the occurrences grid) and the `date` (to name the service's screenshot). This repo's
`CancelRequest` carried only `res_id`. The service's own `CancelReq` docstring names us
exactly: *"`res_id` is kept as an accepted spelling of `occurrence_id` so the existing
TypeScript client (`CancelRequest { res_id }`) does not break — it now gets a clear 422
asking for the two missing fields instead of a 500."* So:

- the duplicate cleanup merged earlier today **could not remove anything** — removable copies
  and merged-and-emptied copies alike would have 422'd on every run;
- `jobs/fixImbalance.ts` has **never once cancelled** an extra Advanced Intermediate session,
  for as long as that job has existed.

**Why 249 tests missed it.** The job-level doubles accepted `{ res_id }` — they were shaped
like the assumption under test, not like the endpoint. A double that mirrors the code's belief
cannot falsify it. Fixed at three levels:

1. `cr/types.ts` — `CancelRequest` now carries `res_id`, `event_id`, `date`, optional
   `dry_run`, with the history in the doc comment.
2. All three call sites pass them: both cancels in `jobs/duplicateEvents.ts` (the removable
   path and the merge's emptied-copy path) and `jobs/fixImbalance.ts`.
3. The contract is asserted where it can't drift: a new `cr-client.test.ts` case reads the
   body actually put on the wire for `/cancel`; the `duplicateEvents` double now **throws 422**
   when `event_id` or `date` is missing (reverting the source fix makes 4 tests fail —
   verified); and `executeChanges` in the imbalance job, which had **no test at all**, now has
   one. 251 pass.

**Still open from that run, and not this fix:** registration refused with *"what this would
charge cannot be read — say what this member pays, or raise max_cost deliberately to allow a
charge"*. The service could not read the event's dearest drop-in at all, so it would not
register anybody blind. That gate is correct and is NOT being worked around: asserting a price
nobody can read, on a real member's account, is the money rule. The merge path itself does not
have this problem — `move_registrant` reads what the member actually paid off the source roster
row and passes it as `known_cost`. So the test's SETUP needs the price question answered;
the behaviour under test does not.

Two test occurrences of Co-ed Advanced Open Play (63119172, 63119176) were left on 12/9/2026
20:00 on courts 1 and 2 and need removing — which the fixed cancel can now do.

---
## 2026-10-25 — Duplicate sessions with players on both copies are now MERGED

Ron corrected the surface reading: *"There IS a way to reschedule players from one session
to another -- its in the UX for the 'days' of an event -- I believe there is already code
available"*. He was right, and the earlier entry below is wrong where it says the service
exposes no transfer call.

**What was actually already there,** found by attaching `courtreserve-api` and reading it:
`GET /events/{event_id}/roster?occurrence_id=&start=&end=` → `[{org_member_id, member_name,
email, has_email}]`, and `POST /events/registrations/move` → `event_signups.move_registrant`
(`service.py:1593`, `event_signups.py:342-375`), plus register/unregister routes at
`service.py:1540,1567`. The earlier claim that these "run as a drain off the approvals rail"
and are unreachable over HTTP was simply wrong — the drain is one caller among others. What
is NOT the answer, and that part stands: the Dates-tab reschedule
(`/EventReservation/RescheduleEventOccurrence`) carries registrants but relocates a whole
occurrence to a different DATE, so it cannot fold two same-time copies into one.
`courtreserve-api#507`, opened asking for a capability that already existed, is closed as
not needed with the correction recorded on it.

**Done.** `cr.roster()` and `cr.moveRegistrant()` on the client (`ts/src/cr/client.ts`,
shapes in `cr/types.ts`), and `mergeDuplicate` in `ts/src/jobs/duplicateEvents.ts`. The
`blocked` bucket is renamed `mergeable`, because it is now what the run WILL do rather than
what it is stuck on. Per discarded copy: read its roster → move each member onto the keeper
with `notify: false` → re-read the roster → cancel the copy ONLY if it re-reads empty.

Ron's decision on notifying, recorded: *"I am ok with them getting an email because I don't
think there is a way to prevent that -- but if there is one -- then use it."* There is one,
so every move passes `notify: false`. This is narrower than D-0198's 2026-10-14 direction
that registration emails in general go via Court Reserve, and leaves the service default at
`True`.

**Why it does not second-guess the service's gates.** `assess_register` already refuses when
the keeper is full, when capacity cannot be read ("not registered blind"), and when the
member is already on the keeper; `assess_unregister` refuses a withdrawal that would promote
someone off the copy's waitlist unless explicitly allowed (left at the default, so it fails
closed). So a merge moves one member at a time and **stops at the first refusal**: whatever
moved stays moved, the copy stays on the calendar, and the slot is reported. No local
capacity pre-check was added, because the schedule feed does not carry a reliable capacity
and a guess would be worse than the gate that already exists.

**The one state that needs a person:** `move_registrant` registers the destination and
verifies it BEFORE withdrawing the source, so a mid-way failure leaves the member on BOTH
copies — visible, one click to undo — rather than on neither. The service answers 409 saying
which half landed; that surfaces as `half_moved`, reported in red with "one player is
registered on both copies".

Tests: 9 added for the merge — every player moved then the copy cancelled; `notify: false` on
every move; a refusal stopping the run with nothing cancelled; a half-finished move flagged;
a roster that will not empty refusing the cancel; an unreadable roster moving nobody; a
cancel that fails after a successful merge keeping the record of the moves; a dry run moving
nobody; and an unknown-count copy staying out of the merge entirely. Two earlier tests were
retargeted where the behaviour genuinely changed (the both-have-players case now merges
instead of needing a human, so the report says "merged" and is green, not amber). Suite 249
pass, `tsc --noEmit` clean. Nothing in the session touched live Court Reserve.

---
## 2026-10-25 — Duplicate sessions are now REMOVED, not just reported (Ron's direction)

Ron, 2026-10-24: *"add a check in that for any duplicate events running at the same time on
the same day and delete one of them if they don't have any registrants -- if both have
registrants keep one and move the registrants over to the one that is kept"*. His directive
is the approval for the stop-list rows a cancel engages (D-0198, D-0204, D-0207 rows 1 and
4); not re-asked.

**Done — the removal half.** `ts/src/jobs/duplicateEvents.ts`, wired into
`runCheckWaitlists` so it rides the 9/11/13/15/17 clock. Keyed on the same `EventId` at the
same `StartDateTime` (Court Reserve's own report), which is deliberately NOT the
gap-filler's key — that one matches the club's name for a standing slot against the CR
event title, so it sees only pattern slots, while this sees any event booked twice. Keeper
chosen by `rankForKeeping` (registrants, then courts, then lowest occurrence id, so two runs
never disagree); every other copy at that slot with `MembersCount === 0` is cancelled via
`POST /cancel`. Guards: never the keeper, never the last one standing, never a past slot
(attendance is read off those), never a cancelled row, and a failed schedule read THROWS
rather than reading an unreadable calendar as duplicate-free. The registrant-count signal
and the "never one with registered members" rule are both reused from
`jobs/fixImbalance.ts`, which has made the same judgement about an extra Advanced
Intermediate since it was written. Runs first in the job, because expanding a slot onto
another court while the same session sits on it twice would widen the wrong copy, and the
court a removal frees may be the one an expansion then wants. A cleanup failure is caught
and logged rather than costing the club its time-sensitive court expansions.

Shared primitive in `ts/src/availability.ts`: `readOccurrences`, `findDuplicateOccurrences`,
`rankForKeeping`. `patternGaps`'s own duplicate detection was left alone — different key,
and it is merged reviewed code.

**NOT done — the registrant-move half, because nothing can do it.** The Court Reserve
service exposes no register, unregister or transfer call: the whole client surface is
schedule / fixed-events / waitlists / checkin-scan / checkin / book / move / cancel /
courts / fix-court (`ts/src/cr/client.ts`). A future occurrence's registrant *names* are not
readable either — the schedule feed carries a count (`MembersCount`), and `/checkin/scan`
covers past occurrences only. So a slot where more than one copy has registrants is
detected, named in Discord, and left exactly as it is; cancelling it would drop those
people's bookings. That half needs a new endpoint in `courtreserve-api` first.

**Also unverified and worth knowing:** `POST /cancel` has never been exercised against live
Court Reserve, and whether a cancel emails the occurrence's registrants is unestablished.
The empty-copy path cancels only occurrences with a REPORTED count of zero, so there is
nobody to email on that path — which is why the risk sits almost entirely on the half that
is not built. **The first run after deploy should be `--dry-run` by hand on the mini**,
before the 9/11/13/15/17 clock fires it; `DEPLOYMENT.md`'s verify line for that target says
so, alongside the `--no-dedupe` switch.

**Review fix (reviewer REQUEST CHANGES on the PR, both blocking, both correct).** An
unknown registrant count read as zero, and a reported zero is the ONLY thing authorising a
cancel — so an absent, null, empty or non-numeric `MembersCount` would have made that
occurrence removable and deleted a session with people on it, silently and unrecoverably.
`EventOccurrence.members` is now `number | null`; `readMemberCount` returns null for
anything unusable; `resolveDuplicate` grew an `unknown` bucket that is never cancelled,
`rankForKeeping` treats unknown as occupied, and the report names it. 13 of the new tests
fail without that change, including all three "cancels NOTHING" cases. Also: ids are now
required to be `> 0`, because `Number('')` is 0 and finite, so an empty `EventId` would
have become "event 0" and two such rows would have read as duplicates of each other. And
the stray `ts/package-lock.json` churn from running `npm install` in the worktree is
reverted — it altered optional-dependency resolution and had nothing to do with the work.

Tests: `ts/tests/duplicateEvents.test.ts`, 19 cases — the whole truth table, weighted to the
cases that must NOT cancel (both-have-registrants, past slot, cancelled row, missing id, dry
run, failed cancel recorded as failed, unreadable calendar throws). Full suite 224 pass,
`tsc --noEmit` clean. Nothing in the session touched live Court Reserve.

`CLAUDE.md` and `DEPLOYMENT.md` updated in the same change — the waitlist target is now the
only unattended Court Reserve delete in the repo, and says so.

---
## 2026-10-24 — Duplicate standing sessions: one session booked twice at one hour

**Symptom (Ron, evening of 10/24):** "There are a lot of double booked courts and same
sessions booked at the same time (e.g Advanced Open Play on 2 courts but two different
instances)."

**Cause, found and reproduced:** `ts/src/recommender.ts` seeded its occurrence tally
(`eventCounts` / `eventSessions`) from `APPROVED_EVENTS_ORDER` only, and the
`eventCounts.has(e.event_id)` gate then discarded every live occurrence whose `EventId`
was not one of the five generic Open Play ids. For a standing slot with its own Court
Reserve event — the 18 of 27 active `courtreserve.fixed_events` rows that carry an
`event_id`, among them Co-Ed/Co-ed Structured Play and the Level Play slots — hard
constraints 3 (max 2/day) and 3b (2-hour gap) were therefore measured against an empty
history, although `policy.json` scopes both as "existing + recommended combined". The
only surviving guard was per-court availability, so Pass 0 saw its own occurrence's
court busy, took the next free court, and booked a **second instance of the same session
at the same hour**. The 8:30 catch-up (`cli.ts catch-up --book`, 15 dates every morning)
is what fired it repeatedly: `classify` can never return `ok` for such a date, because
Pass 0 always re-recommends the slot, so any date whose `booking_log_<date>.json` was
missing or recorded `booked: 0` went back through the full recommend+book path. The
mini's Court Reserve link failing 10/15→10/17 is what left those logs missing.

Refuted on the way: a `null` `event_id` does **not** create a new event series — it maps
to the level's generic Open Play id (`recommender.ts` Pass 0), and those ids were the
ones correctly protected. `until` was already honoured on all three sources
(`fixedEvents.ts` `dropExpired`, applied in `finish()`); the LLM path already drops
hallucinated slots (`llm/ranker.ts` `parseBookings`); `patternGaps.ts` already widens
rather than double-books and already fails closed on a non-live pattern.

**Done:**
- Every live occurrence now counts toward constraints 3 and 3b, collapsed to one entry
  per `(event_id, start, end)` so a two-court occurrence is one occurrence rather than
  two — which also stops a miscount silently eating a day's second standing session.
- `bookOne` books one occurrence holding ALL its courts in a single `/book` with
  `court_ids`, the contract `cr/types.ts` already documents (courtreserve-api #409,
  D-0166). It used to `/book` the primary court and then `/events/courts` the rest while
  **discarding that second result**, so a widening step that hit `503 browser busy` left
  a half-capacity single-court session reported as a clean success.
- `bookAll` refuses a repeat of `(event_id, date, start_time)` at the booking boundary.
- The auto-book path books no standing slot from a cached or seeded pattern, and the
  alert says which source and how many slots were withheld. Preview paths are unchanged.
- Regression: `ts/tests/duplicateFixedEvents.test.ts` (10 tests; 5 fail on `main`).
  Full suite 197 pass, `tsc --noEmit` clean.

- A cancelled reservation now holds no court and does not read as the session being
  present. `isCancelled` (`ts/src/availability.ts`) is one predicate used by every reader
  of the schedule feed; `jobs/fixImbalance.ts` had the only copy of that test, and it was
  the only reader applying it. Without this the fix above would have made a cleanup hold
  too well: a cancelled occurrence left in the tally reads as the session still being
  there, so cancelling one of two duplicates would have stopped the survivor from ever
  being re-booked and left the cancelled instance's court blocked for everything else.
  Cancelling the ONLY instance of a standing slot still does not retire it — the 8:45
  gap-filler re-books it next morning, which is the documented way the system behaves;
  retiring a slot means stamping its `until`.

- The 8:45 gap-filler no longer widens one copy of a duplicated slot. `scanPatternGaps`
  took the FIRST occurrence the feed listed, so the outcome depended on Court Reserve's
  ordering: match the one-court duplicate ahead of the healthy two-court instance and the
  slot read as short of courts, and the fixer added a third court to the duplicate. It now
  counts every occurrence at the slot and resolves >1 as `duplicate` — logged, reported in
  the Discord embed as booked twice rather than missing, counted by `needsAttention` so the
  run exits non-zero, and never booked or widened against. Proven by probe before the fix:
  with the healthy copy first the old scan was silent; with the duplicate first it produced
  a `has_courts: 1` gap the fixer would have widened.

**Not done / known:** the duplicates already sitting on the upcoming calendar are not
touched by this. They are enumerable from `logs/booking_log_<date>.json` on the mini
(each `results` row carries `event_id`, `start_time`, `court_num` and the
`occurrence_id`), with one caveat: a catch-up re-book overwrites that date's log in
place, so the FIRST instance's `occurrence_id` is lost and the Discord auto-book
confirmations are the only record of it. Removing an occurrence is a Court Reserve
write and a `cancel_session` ask, not something this repo does unprompted.

---
## 2026-10-22 — Builder: issue #83 — standing sessions every other week (D-0202)

**Done:** One predicate (`onWeekStatus`/`isOnWeek` in `ts/src/policy.ts`) now answers "is this
date a session" for Pass 0, the per-day level tally, the pattern-gap scan and its fixer;
catch-up inherits via `recommend()`. A two-week row with a missing/off-day anchor is skipped
(`bad_anchor`) and alerted from `resolveFixedEvents`. `ts/ops/rollback.sh` refuses while an
active row has `every_weeks` other than 1. Agreement test: `ts/tests/everyOtherWeek.test.ts`.
**Next:** courtreserve-api columns/drain, then the command bar.

---
## 2026-10-12 — Reviewer: PR #73 (issue #72) → APPROVE

**Done:** Reviewed [PR #73](https://github.com/notronwest/court-reserve-scheduler/pull/73)
(`Closes #72` — adds `ppa_calendar.py`, fetching PPA Championship Sundays from the tour's
own events page instead of carrying a hardcoded list) per `agents/reviewer/PROMPT.md`.
Confirmed in a scratch clone: the 13-test suite passes, and ran the live fetch
(`python ppa_calendar.py --refresh`) against `ppatour.com/events/` directly — it correctly
derived 19 Sundays through May 2027, matching an independent read of the same page. The
live→cache→seed fail-safe chain and the thin-parse/archive-page plausibility floor both
work as described, not just in test doubles. Noted one non-blocking gap: the Dec→Jan
year-wrap parsing (`ppa_calendar.py:60-76`) is untested against real data — no cross-year
range exists on the live page today — and a note that the new capability lives in the
repo-root Python tree (not `ts/`) but is read-only with a CLI entry point, which satisfies
this repo's CoS-surface requirement; wiring it into the command-bar/cadence feature that
originally needed it is reasonably follow-on work in a different repo. Posted
`VERDICT: APPROVE`, added label `reviewed:approve`.

**Next:** Per D-0052 the dispatcher merges on this APPROVE and moves the card to Done —
no Ron click needed.

---
## 2026-10-11 — RECOVERED: 7 entries that were written but never committed

Written into this checkout's `STATUS.md` between 2026-10-02 and
2026-10-08 and never committed. The hourly sync job healed its dirty tree with a
`git stash push` that nothing ever surfaced, so they sat on no branch while every
later session read a `STATUS.md` without them. Recovered verbatim from that
machine's stashes and uncommitted working tree, and appended here under one banner —
they were never part of this log's history, so they are not interleaved into it as
though they had been.

Cause and fix: daemon `infrastructure/sync-heal/DESIGN.md` (D-0118 rule 5 applied
fleet-wide). Detector: `audit-stashes.sh`. Fleet total: 102 entries, 9 repos.

---

## 2026-10-12 — Reviewer: PR #71 (issue #70) → APPROVE

**Done:** Reviewed [PR #71](https://github.com/notronwest/court-reserve-scheduler/pull/71)
(`Closes #70` — syncs `.github/workflows/pr-linked-issue.yml` from the stale
pre-2026-10-08 copy to the canonical `wmpc-meta` template) per `agents/reviewer/PROMPT.md`.
Confirmed the new file is byte-identical (same git blob `ab656a8`) to
`templates/pr-linked-issue.yml` as proposed in the still-open `wmpc-meta#44`, and that
the pre-PR file (`b1ce1a6`) genuinely lacked both fixes #70 names: the `main`→`production`
promotion exemption, and the live-API body read (vs. the stale event payload that made
the gate unclearable after a dropped `edited` event). The PR's own `check` run is green,
proving the live-read path on this exact PR. No UI, no new component (D-0049 n/a).
`mergeable_state: clean`, not a draft, base is `main`. Posted `VERDICT: APPROVE`,
added label `reviewed:approve`; noted as a non-blocking caveat that `claude-bootstrap.sh`
re-syncing from wmpc-meta's still-pre-#44 `main` could revert this file later if
`wmpc-meta#44` doesn't land first.

**Next:** Per D-0052 the dispatcher merges on this APPROVE and moves the card to Done
— no Ron click needed. `wmpc-meta#44` (the same fix, upstream) is still open; merging
it is what keeps a future bootstrap run from reverting this repo's copy.

---
## 2026-10-08 (later) — Reviewer: PR #68 (issue #62, D-0056) → APPROVE

**Done:** Reviewed [PR #68](https://github.com/notronwest/court-reserve-scheduler/pull/68)
(`Closes #62` — the standing pattern off courtreserve-api, the `items`-vs-`events`
read-bug fix, the `until` retirement cutoff on every source, `preferred_courts`
going live, `no_court` skips now logged/persisted) per `agents/reviewer/PROMPT.md`/
`ROLE.md`. Hit the same GraphQL rate-limit flakiness the prior Reviewer session on
PR #66 noted (`gh pr view`/`gh pr diff`/`gh pr comment` all 429'd; REST via `gh api`
worked throughout, including posting the verdict and the label — note `-F key=@file`,
not `-f`, to read a comment body from a file, or it posts the literal `@path` string).
Verified rather than trusted: checked out the PR branch into an isolated `git worktree`,
symlinked `ts/node_modules`, ran the full suite myself (**159/159 pass**, `tsc --noEmit`
clean); confirmed the one call site of the now-extended `saveBookingLog` was updated;
read `recommender.ts`'s pre-existing `preferred_courts`/`no_court` logic directly to
confirm the PR's description of it (untouched in this diff) is accurate. Chased down
what looked like 2 real pre-existing failures on `main` (`catchUp.test.ts` timeouts)
that would have contradicted the PR's "main was green 142/142" claim — root cause was
a stray local `.env` in my own checkout making `dotenv/config` pull in real config
during that job's tests, not a `main` defect; confirmed `main` is green once isolated.
No UI in this diff, so design-system/phone-gate checks don't apply; no new Ron-facing
steps (D-0068 n/a — deploy is the already-documented `./setup.sh` on the mini).
`mergeable_state: clean`, not a draft. Posted `VERDICT: APPROVE` with cited findings,
added label `reviewed:approve`.

**Next:** Per D-0052 the dispatcher merges on this APPROVE and moves the card to Done
— no Ron click needed. Per the PR body, two things still block the chain end to end,
neither in this repo: **(1)** redeploy `courtreserve-api` on the host so `GET
/fixed-events` actually exists (today it 404s and the scheduler books from the
`policy.json` seed — safe, loud, but the dashboard's court pins stay cosmetic until
then), and **(2)** the `preferred_courts int[]` column on `courtreserve.fixed_events`
(parallel contract work, not this repo).

---

## 2026-10-06 — Builder: read the standing fixed-events pattern from courtreserve-api (issue #62)

**Done:** Opened [PR #63](https://github.com/notronwest/court-reserve-scheduler/pull/63)
(`Closes #62`, branch `feature/issue-62-fixed-events-api`, built in an isolated
worktree — `main` untouched) for D-0056's consumer side. Adds
`CourtReserveClient.fixedEvents()` (`GET /fixed-events`) and a new
`ts/src/fixedEvents.ts` resolver: live read → cache to
`state/fixed-events.json` on success; on failure, falls back to that cache
(alerting Discord with the cache's date) or, with no cache, to `policy.json`'s
own `fixed_events.events` seed (alerting the same way) — never a silent stale
fallback. Wired into `runScheduler` (covers the 8 AM auto-book job,
`--recommend`/`--dry-run`, and catch-up, since all three call it) ahead of
every recommend/book pass. Added tests for the resolver, the client call, two
`runScheduler` integration cases (API down with/without a cache), and a
regression test against the *real* `policy.json` confirming the four
resurrected "Co-Ed Advanced Structured Play" slots (event 1135589) each book
on 2 courts without colliding with the generic Advanced Open Play — 128
tests green, `tsc --noEmit` clean. Docs updated: `DEPLOYMENT.md`, root
`CLAUDE.md` (State Files), `ts/.env.template` (new optional `CR_STATE_DIR`),
`.gitignore` (`state/`).

**Infra note (same recurring issue as below, now 5-for-5):** `gh project
field-list` / `gh project item-list` hit the account's GraphQL secondary rate
limit mid-session even though the primary quota showed ~4800/5000 remaining —
cleared on its own after a few minutes of unrelated work (no retry loop
needed). `git push`/`gh issue view`/`gh pr create` over REST were unaffected
throughout, so the branch, PR, and board moves all still completed in one
session once the window passed.

**Next:** `courtreserve-api` does not implement `GET /fixed-events` yet, so
every live run will hit the fallback path and post the "Fixed events read
failed" Discord alert daily until that endpoint ships on the
`courtreserve-api` side (flagged in the PR's reviewer notes). Ron's review +
merge is the remaining gate; board card is **In Review** (Type = feature).

---

## 2026-10-06 — Reviewer: PR #63 (issue #62) → APPROVE

**Done:** Reviewed [PR #63](https://github.com/notronwest/court-reserve-scheduler/pull/63)
(`Closes #62`, D-0056: read the standing fixed-events pattern from
`courtreserve-api GET /fixed-events` with a local cache, `policy.json` as
fallback seed) against the issue's three acceptance criteria, D-0056's
build spec in `DECISIONS.md`, and CLAUDE.md conventions — no UI touched,
so the design/phone gates didn't apply. Checked out the branch in an
isolated worktree (`.pr63-review`, removed after) and ran the full suite
independently rather than trusting the PR body: `tsc --noEmit` clean,
**128/128 tests pass** including the three new files
(`fixedEvents.test.ts`, the two new `scheduler.test.ts` cases, and
`structuredPlay.test.ts` against the real `policy.json`). Confirmed the
live→cache→seed fallback chain always alerts on any non-live path (never
a silent stale fallback, per D-0056 §3), `deps.policy` is never mutated,
`resolveFixedEvents` runs at the start of every `runScheduler` entry point
(8 AM auto-book, `--recommend`/`--dry-run`, catch-up), and the new
`fixedEvents.test.ts` doesn't duplicate the pre-existing
`fixed-events.test.ts` (that one tests the recommender's event-collision
logic from PR #30 — different code, D-0049 clean). Posted `VERDICT:
APPROVE` with cited findings and the `reviewed:approve` label per
`agents/reviewer/PROMPT.md`.

**Next:** Per D-0052 the dispatcher merges on this APPROVE and moves the
board card to Done — nothing further needed here. Once `courtreserve-api`
implements `GET /fixed-events` (out of scope for #62 — consumer side
only), every production run until then will hit the fallback path and
post a "Fixed events read failed" Discord alert daily; that's flagged in
the PR body as expected-but-possibly-noisy, worth watching once this
merges.

---

## 2026-10-02 — Builder: issue #50 (silent scheduler failures) → PR #59 opened

**Done:** Single-item Builder run on issue #50 ("Daily scheduler fails
silently: a dead /schedule fetch or failed bookings leave a hole in the
14-day horizon with no alert"). Confirmed #50 had no existing sub-issues/PRs
(not mis-queued), branched `feature/issue-50-silent-scheduler-failures` off
`origin/main` in an isolated worktree, and shipped all three asks in one PR:
(1) `runScheduler` now posts a red Discord alert + rethrows (non-zero exit)
on a dead schedule fetch, and alerts on zero recommendations in auto-book
mode; (2) `bookAll` retries `503 browser busy` / `aborted` booking errors up
to 3 attempts with backoff before counting a slot failed; (3) new `catch-up
[--book]` CLI (`ts/src/jobs/catchUp.ts`) walks today..today+14, flags
empty/short dates by reusing the existing rule-based `recommend()` engine,
and `--book` re-runs the normal recommend+book path only on flagged dates
(an already-full day is never touched). `npm run typecheck` + `npm test`
both green (117 tests, 8 new). PR
[#59](https://github.com/notronwest/court-reserve-scheduler/pull/59) opened
with `Closes #50` as the first body line — confirmed linked via the issue's
cross-reference timeline. Worktree removed after push; main checkout
untouched.

**Blocked (infra, not scope) — GraphQL rate limit, now 5-for-5:** Same
recurring failure as #51/#52/#53/#56 below: the account's GraphQL quota was
fleet-wide exhausted for the entire run (`gh project field-list`, `gh pr
create`, `gh issue comment` all refused with `API rate limit already
exceeded`, even while REST showed quota remaining — a secondary/fleet-shared
GraphQL limit, not the per-hour REST one). Every GitHub write in this
session — PR creation, the issue comment — was done via raw `gh api
repos/.../pulls` / `.../issues/.../comments` REST POSTs instead of the
GraphQL-backed `gh pr create` / `gh issue comment`. The one GraphQL-only
operation with no REST fallback, **moving the board card's Status to In
Review** (`gh project item-edit`, Projects v2 is GraphQL-only), could not be
done this run — left a comment on #50 flagging this explicitly so the card
doesn't silently sit in `In Progress`.

**Next:** Ron (or a later run once GraphQL quota resets) should move #50's
board card to **In Review** manually — the PR is open and ready for review.
The daemon ticket for the recurring GraphQL rate-limit block is now overdue
at 5-for-5 across #51/#52/#53/#56/#50 — worth escalating as its own fix
(e.g. a dedicated token, or a REST-first fallback baked into the Builder/
Reviewer prompts for every GraphQL-backed `gh` subcommand, not just the ones
already patched here).

---

## 2026-10-02 (even later) — Reviewer: PR #57 (issue #52) → APPROVE

**Done:** Reviewed [PR #57](https://github.com/notronwest/court-reserve-scheduler/pull/57)
(`Closes #52`, policy provenance recording + stale-checkout Discord warning)
against the issue's four acceptance criteria, `DECISIONS.md`, and CLAUDE.md —
no UI touched (Discord embed text only), so the design/phone gates didn't
apply. Checked out the PR branch into an isolated worktree (`/tmp/pr57-review`,
cleaned up after) and actually ran the suite rather than trusting the diff:
`tsc --noEmit` clean, full `vitest run` green at 109/109 across all 10 test
files including the two new ones (`policyProvenance.test.ts`,
`discord.test.ts` additions). Confirmed `scheduler.ts` is the only booking-log
writer and the only caller of the touched `discord/notify.ts` exports, so
nothing else could have silently broken. Noted the implementation does a real
`git fetch origin main` (not the ticket's suggested `--dry-run`) to avoid
under-reporting drift from a stale cached remote-tracking ref — a deliberate,
explained, correctness-motivated deviation, not a defect. Posted `VERDICT:
APPROVE` with cited findings and the `reviewed:approve` label.

**Blocked (infra, not scope) — same recurring issue, now 5-for-5:** `gh pr
comment` and `gh pr edit --add-label` again hit the account's GraphQL rate
limit on the very first call of the session (even `gh pr view`/`gh pr diff`
failed), despite `gh api rate_limit` showing the GraphQL quota mostly
unused (4892/5000) — so this reads as a secondary/abuse throttle on specific
mutating or PR-shaped GraphQL calls, not primary quota exhaustion. Worked
around it the same way as #56: REST calls (`gh api repos/.../pulls/57`,
`.../issues/57/comments`, `.../issues/57/labels`) instead of the GraphQL-backed
`gh pr`/`gh api -f labels[]` subcommands.

**Next:** Per D-0052 the dispatcher merges on the APPROVE and moves the board
card to Done; nothing further needed here unless the dispatcher's own GraphQL
calls hit the same throttle. The recurring GraphQL rate-limit block
(#51/#52/#53/#56) is now 5-for-5 at #57 — still overdue for a daemon-side fix
(or at minimum a documented REST fallback in the reviewer's own runbook) so
each review session doesn't have to rediscover the workaround.

---

## 2026-10-02 (even later still) — Reviewer: PR #58 (issue #53) → REQUEST CHANGES

**Done:** Reviewed [PR #58](https://github.com/notronwest/court-reserve-scheduler/pull/58)
(`Closes #53`, headless `redate` command) against the issue's acceptance
criteria and `DECISIONS.md` — no UI touched, so the design/phone gates didn't
apply. The happy path, dry-run output, registrant-count guard, and fail-closed
book→verify→cancel ordering all match the issue; it composes existing
`book_event.py` primitives rather than adding a duplicate surface (no D-0049
concern).

Found a real gap against the issue's own "never a third state" requirement:
`book_event()` can return `occurrence_id: null` on a *successful* booking —
the PR body itself cites this happening in production
(`booking_log_09-30-2026.json`) — and when that happens for the **target**
booking while courts/max assignment is still needed (`run.py:444-449`, true
for the PR's own documented `--courts 3,4 --max 10` example), or the
courts/max edit fails (`456-460`), or verification can't find the new
occurrence (`470-474`), the command bails out leaving a new **incomplete**
target occurrence live on Court Reserve *and* the source occurrence
untouched — a third state, not one of the two the acceptance criteria allow.
Suggested two concrete fixes in the review: resolve `target_occ_id` from the
target-date grid (the verification step already does that lookup, just needs
to also capture the matched `Id`), or cancel the stray target occurrence
before returning on those bail-out paths. Posted `VERDICT: REQUEST CHANGES`
with cited line numbers and the `reviewed:changes` label — created that label
on the repo since it didn't exist yet (only `reviewed:approve` did). Per
D-0052 this re-queues the card to the Builder's rework lane, not Ron.

**Next:** Builder picks up PR #58 on the same branch, fixes the null-
occurrence-id / rollback gap, pushes, and the reviewer re-reviews on the new
commit.

---

## 2026-10-02 (latest) — Reviewer: PR #59 (issue #50) → VERDICT: APPROVE

**Done:** Reviewed PR #59 (`feature/issue-50-silent-scheduler-failures`,
closes #50) per `daemon/agents/reviewer/PROMPT.md`. Checked the diff against
all three #50 acceptance criteria (failure alert + non-zero exit on a dead
`/schedule` fetch, bounded retry on `503`/`aborted` booking errors with the
existing `sendAutoBookSummary` already covering the "N booked, M failed"
run-summary, and the new `catch-up [--book]` CLI reusing `recommend()` +
`runScheduler` rather than duplicating booking logic — no D-0049 hit).
Confirmed the daily launchd job (`ts/ops/run-scheduler.sh`) actually runs the
patched `cli.ts schedule` path. Did not trust the PR body's claims —
checked out the PR branch into a scratch worktree (`/tmp/pr59-review`,
removed after) and ran `npm test` (117/117 green, including the 5 new tests)
and `npx tsc --noEmit` (clean) myself. No UI in this diff, so the
design-system/phone gates don't apply. Posted `VERDICT: APPROVE` with cited
findings, added label `reviewed:approve`
([comment](https://github.com/notronwest/court-reserve-scheduler/pull/59#issuecomment-5946692913)).
Per D-0052 this hands off to the dispatcher to merge to `main` and move the
board card to Done — no further action here.

**Next:** None from this review; watch for the dispatcher's merge of #59.

---

## 2026-10-08 — D-0056 finished: the standing pattern comes off the feed, and a never-worked read bug

**Context:** D-0056's ticket (#62, "Read the standing pattern from courtreserve-api
(GET /fixed-events) with a local cache; policy.json becomes the fallback seed; alert
on read failure") was handed over as *closed without being built*. It was not: PR #63
(`af597c2`) built `ts/src/fixedEvents.ts`, wired it into `runScheduler`, and shipped
the cache + alert + seed-fallback. Verified on `origin/main` before writing anything.
What was actually missing is smaller and worse.

**Done:**

- **Fixed a read that has never worked.** `CourtReserveClient.fixedEvents()` read
  `data.events`; the service returns the rows under `items` (courtreserve-api
  `queries.fixed_events`, the same shape as `/schedule`, from the endpoint's first
  commit). So a *successful* read resolved `undefined`, Pass 0 iterated an empty
  pattern, and **nothing alerted** — the whole standing weekly schedule would stop
  being booked in silence. `ts/tests/cr-client.test.ts` mocked `{ events }`, so the
  test asserted the bug and passed. A payload with no `items` array is now a failed
  read, which routes to the cache and fires the Discord alert.
  This was **latent, not yet firing**: the courtreserve-api instance at the
  scheduler's configured `CRAPI_URL` does not serve `/fixed-events` at all (41
  endpoints, no `/fixed-events`), so today every read 404s, falls back to the
  `policy.json` seed and alerts — correct, loud behaviour. The silent-empty failure
  would have struck the *day courtreserve-api was redeployed* and the feed came up.
- **`until` is now honoured, on every source.** A row whose `until` is on or before
  today is not booked. The service filters it server-side, but the cache and the seed
  do not — so a slot retired yesterday came back from a stale cache. The cache is
  stored unfiltered and the cutoff re-applied on each read, so it is judged against
  today's date, not the date it was written. This is the mechanism that makes the
  dashboard's retirement switch actually reach the booker.
- **An empty pattern alerts.** "Everything is retired" and "the read quietly returned
  nothing" are indistinguishable to the recommender, and the second one has now
  happened once.
- **`preferred_courts` is live.** The `preferred_courts` branch in Pass 0 was already
  correct; nothing ever *set* it, so pinning a court from the dashboard was a control
  with no effect. It now receives values off the feed. A pin is an instruction, not a
  hint: the slot takes the free subset of its pins and does not spill onto an unpinned
  court; if every pinned court is taken it is skipped as `no_court`.
- **An unplaced fixed event is no longer invisible.** `stats.skipped_fixed_events` was
  computed and then dropped on the floor on the auto-book path (`stats` is never
  written there). Each skip is now logged, and `logs/booking_log_<date>.json` carries
  `fixed_events` (`source`, `skipped`, `expired`).
- **Corrected `policy.json`'s `retired_events_note`**, which claimed "Nothing reads
  this block". courtreserve-api's seed sync does read it, to stamp `until` on the
  matching table rows — that is the whole retirement path.
- 159 tests pass (142 before; +17), typecheck clean, no pre-existing failures.
  `ts/src/recommender.ts` is untouched: no booking decision changed, and no mutating
  Court Reserve call was added anywhere.

**Next:** Review and merge
[PR #68](https://github.com/notronwest/court-reserve-scheduler/pull/68). Then two
things are needed before the chain actually works end to end, neither in this repo:
**(1)** redeploy courtreserve-api on the host so `GET /fixed-events` exists, and
**(2)** add the `preferred_courts int[]` column (the parallel contract work). Until
(1), the scheduler books from the `policy.json` seed and alerts daily — safe, but the
dashboard's court assignment stays cosmetic. This repo ships by `./setup.sh` on the
club Mac mini; merging to `main` deploys nothing.

---
## 2026-10-07 (later) — Reviewer: PR #66 (issue #65) → APPROVE

**Done:** Reviewed [PR #66](https://github.com/notronwest/court-reserve-scheduler/pull/66)
(`Closes #65`, retires the four Level Play fixed events) against the issue's
acceptance criteria, per `agents/reviewer/PROMPT.md`/`ROLE.md`. `gh pr diff`/
`gh pr view`/`gh pr comment` hit `GraphQL: API rate limit already exceeded`
repeatedly (REST calls to the same endpoints worked fine — looks like a
GraphQL-specific throttle, same flakiness class the Builder noted above);
worked around it by using `gh api` REST endpoints throughout, including for
posting the verdict comment and the label. Verified directly rather than
trusting the PR body: fetched the head commit's `policy.json` and parsed it
— 15 active `fixed_events.events`, zero matching `/level play/i`, exactly
the four issue-table entries in the new `retired_events` block with
`day_of_week`/`start_time`/`end_time`/`courts`/`level`/`event_id` preserved
byte-for-byte; grepped `ts/src/recommender.ts`, `ts/src/policy.ts`,
`ts/src/fixedEvents.ts`, `recommender.py` to confirm none reads
`fixed_events.retired_events`; diffed `main` against the PR branch to
confirm zero `approved_events` lines touched (satisfies the issue's
"do not touch" constraint on 1982138/1986151); confirmed
`ts/tests/fixtures/policy.json` is a separate file from the root
`policy.json` this PR edits, so the Level Play references in
`fixed-events.test.ts` are correctly left alone. No UI in this diff (pure
JSON), so design-system/phone-gate/D-0049 checks don't apply; no steps
handed to Ron (D-0068 n/a); CI ("PR links an issue") green,
`mergeable_state: clean`, not a draft. Posted `VERDICT: APPROVE` as a PR
comment with cited findings, added label `reviewed:approve`.

**Next:** Per D-0052 the dispatcher merges on this APPROVE (CI green, not
draft/conflicting) and moves the board card to Done — no Ron click needed
for this one. Once merged, the daily 8 AM scheduler stops
recommending/booking Level Play, as tracked in the Builder entry below.

---
## 2026-10-07 — Builder: PR #66 (issue #65) → retire the four Level Play fixed events

**Done:** Single-item Builder run on issue #65 ("Stop generating recurring
Level Play events"). Confirmed #65 had no existing sub-issues/open PRs (clean
build, not rework), moved the card In Progress → In Review, worked in an
isolated worktree (`/tmp/wt-issue-65`, removed on completion). Edited
`policy.json` only: moved the four Level Play entries (Mon 17:00, Tue 17:00,
Thu 18:00, Fri 12:00) out of `fixed_events.events` into a new sibling
`fixed_events.retired_events` block, preserved verbatim with
`retired_on`/`retired_reason`, so club management can reinstate a slot by
copying it back. No code touched — confirmed both engines
(`ts/src/recommender.ts` prod, `recommender.py` rollback-only) only ever
iterate `fixed_events.events`. Verified: `npm run typecheck` clean, full
vitest suite green (128/128 — the `fixed-events.test.ts` / golden fixtures
the issue flagged load their own `tests/fixtures/policy.json` copy, untouched
and unaffected), and a 5-day Mon–Fri dry-run diffed against the pre-change
policy showed the only delta is the four Level Play slots disappearing (freed
capacity absorbed by the recommender's normal demand-fill, not a replacement
event, per the issue's own instruction not to backfill). Opened
[PR #66](https://github.com/notronwest/court-reserve-scheduler/pull/66)
(`Closes #65`), confirmed GitHub's closing-issue link registered (lagged a
few seconds behind a run of transient GraphQL 500s on `gh project item-edit`
— same class of flakiness as the recurring rate-limit note below, retried
until it took), moved the board card to In Review.

**Flagged, not fixed:** the issue's "Constraints" section asserts `1982138`
and `1986151` "stay in the `approved_events` whitelist" — checked, and
neither ID is actually present in `approved_events` in the current
`policy.json`; `!book`/`!move` validation only accepts IDs that are keys
there, not in `fixed_events`. So ad-hoc `!book` of these two by number wasn't
working before this change either, and this PR doesn't change that (both IDs
are preserved verbatim in `retired_events`; `approved_events` itself is
untouched, as the issue explicitly required). Noted in the PR's Reviewer
notes rather than guessing at a fix — restoring that would need an explicit
`approved_events` addition, which is a separate ask.

**Next:** Ron reviews and merges PR #66 (the only gate); once merged the
daily 8 AM scheduler stops recommending/booking Level Play. The three
already-booked zero-registrant Level Play occurrences (10/9, 10/16, 10/19)
are being cancelled separately through the approval rail per the issue —
not part of this PR.

---
## 2026-10-02 (later still) — Reviewer: PR #56 (issue #51) → APPROVE

**Done:** Reviewed [PR #56](https://github.com/notronwest/court-reserve-scheduler/pull/56)
(`Closes #51`, non-interactive `--yes`/`--only` booking path) against the
issue's acceptance criteria, `DECISIONS.md`, and CLAUDE.md conventions —
no UI touched, so the design/phone gates didn't apply. All five ACs verified
by reading the diff directly (dry-run preview, live `booked=N failed=M`
output, idempotent re-run via the pre-existing `_check_conflict`/`_overlaps`
guard, `--only` time filtering, unchanged behavior with the flag absent).
CI (`check`) green on the PR head. Posted `VERDICT: APPROVE` with cited
findings, one non-blocking observation (`--yes` alone, without `--book`,
now also triggers a live booking — untested as a standalone case but
violates no written AC), and the `reviewed:approve` label, per
`agents/reviewer/PROMPT.md`.

**Blocked (infra, not scope) — same recurring issue, now 4-for-4:** `gh pr
comment` and `gh pr edit --add-label` both hit the account's GraphQL rate
limit (same failure mode as the #51/#52/#53 sessions logged below). Worked
around it by posting the verdict comment and the `reviewed:approve` label
via the REST API (`gh api repos/.../issues/56/comments`,
`.../issues/56/labels`) instead of the GraphQL-backed `gh pr` subcommands.
First attempt at the REST comment post also mis-used `gh api -f
body=@file` (which sends the literal string, not file contents) — caught
it immediately, deleted the bad comment, and reposted with `-F` (which
does interpret `@file`). No reviewer-authored comment was left wrong on
the PR.

**Next:** Per D-0052 the dispatcher — not this review session — merges on
the APPROVE and moves the board card to Done; nothing further needed here
unless the dispatcher's own GraphQL calls hit the same rate limit, in
which case the card may need a manual move like #53 did. The daemon
ticket for the recurring GraphQL rate-limit block (flagged below as
3-for-3) is now overdue at 4-for-4 across #51/#52/#53/#56.

---
## 2026-10-02 (later) — Builder: GraphQL rate limit cleared, #53 board card now In Review

**Update to the entry below:** the GraphQL rate limit recovered later in the
same session. Card #53 is now correctly **In Review** (linked to PR #58) with
**Type = feature** set. No manual board move needed on this one — the
"Blocked (infra, not scope)" / "Next" notes below are superseded on the board
move specifically; the daemon-ticket suggestion for the recurring rate limit
still stands (3-for-3 across #51/#52/#53 before it cleared).

---
## 2026-10-02 — Builder: headless, fail-closed `redate` command (issue #53)

**Done:** Opened [PR #58](https://github.com/notronwest/court-reserve-scheduler/pull/58)
(`Closes #53`, branch `feature/issue-53-redate-headless`, built in an isolated
worktree — `main` untouched). Adds `python run.py redate`, composing the
existing `book_event` / `edit_occurrence_multi_court` / `cancel_occurrence`
primitives into one fail-closed date-move:

- Resolves the source occurrence live from the occurrences grid by
  `--event-id` + `--from` date (never trusts `booking_log_*.json`, which can
  record `occurrence_id: null` even on a successful booking).
- Reports the registrant count before touching anything; refuses unless
  `--force` when it's > 0.
- Books the target date/time/courts, assigns extra courts + `MaxPeople` if
  given, then **verifies** the new occurrence actually landed by re-reading
  the target date's grid — only *after* that succeeds does it cancel the
  source. Any failure along the way (booking, court/max assignment,
  verification) leaves the source untouched.

Verified: `py_compile`, `--help` for all three subcommands, and a mocked
control-flow harness exercising every branch (dry-run, refuse-without-force,
force-through, full success, booking failure, verification failure,
single-court no-op) — no live Court Reserve creds in this environment, so the
actual Playwright/Kendo interaction is unverified by the agent (the PR body
calls this out; `book_event`/`edit_occurrence_multi_court`/
`cancel_occurrence` themselves are unchanged — this PR only composes them).

**Blocked (infra, not scope):** Same GraphQL rate-limit issue as the #51 and
#52 sessions — **third consecutive session** this has blocked a board move.
`gh project`/`gh pr create` need GraphQL, which returned a persistent
rate-limit error for most of the session despite the REST quota reporting
fully available; REST calls (issue read, PR create) worked fine throughout.
PR creation went through the REST API directly as a fallback. A background
poll was left running to move the #53 card to **In Review** the moment
GraphQL recovers, but if this session ends first, the card still needs a
manual move. Given this is now 3-for-3, it's worth a daemon ticket on its own
merits rather than waiting for a 4th occurrence.

**Next:** Ron reviews PR #58 — validation steps in the body are CLI-based
(this repo has no web preview) and call out the untested-against-live-CR gap
explicitly. Separately: file the daemon ticket on the recurring GraphQL
rate-limit block mentioned above.

---
## 2026-10-01 (later) — Builder: policy provenance tracking + staleness alert (issue #52)

**Done:** Opened [PR #57](https://github.com/notronwest/court-reserve-scheduler/pull/57)
(`Closes #52`, branch `feature/issue-52-policy-provenance`, built in an isolated
worktree — `main` untouched). Addresses the #51/#52 incident (a merged
`policy.json` change sat un-pulled on the mini for 12 days with nothing
reporting the gap) by making staleness **visible, not auto-fixed**:

- New `ts/src/policyProvenance.ts`: resolves `policy_sha` (last commit to
  touch `policy.json`), `head_sha` (working-tree HEAD), and
  `behind_origin_main` (via a quiet, 10s-capped `git fetch` + `git rev-list
  --count`; `null` on any failure — no network, bad remote, timeout — never
  throws).
- `runScheduler` now writes `policy_provenance: { policy_sha, head_sha,
  behind_origin_main }` into `logs/booking_log_<date>.json`, and both the
  auto-book and `--recommend` Discord embeds get a `policy @ <short-sha>`
  footer plus a visible `⚠️ STALE POLICY` warning line when
  `behind_origin_main > 0`.
- Extracted `buildAutoBookSummaryEmbed` as a pure function (matching the
  existing `buildRecommendationsEmbed` pattern) so the new logic is
  unit-tested directly.
- Reporting only — exit code stays 0, booking behavior unchanged. Whether the
  mini should auto-pull `origin/main` before each run is explicitly **out of
  scope**, routed to daemon separately (an unreviewed auto-pull would book
  live courts off unreviewed code).

Verified: `tsc --noEmit` clean, full suite **109/109 passing** (4 new tests in
`policyProvenance.test.ts` exercise all four ticket acceptance scenarios
directly: in-sync, behind-origin, and network-failure cases).

**In flight:** Same GraphQL rate-limit issue as the #51 session recurred —
the WMPC Roadmap board card for #52 could not be moved to **In Review**
(Projects v2 requires GraphQL, which returned a persistent rate-limit error
all session despite the REST quota showing fully available). PR creation
itself went through the REST API as a fallback and succeeded cleanly. Left a
comment on issue #52 flagging the stuck card for a manual move or a later
run once GraphQL recovers.

**Next:** Ron reviews PR #57 (no live Court Reserve/Discord creds in this
environment, so the Discord embed rendering and a real stale-checkout repro
are unverified by the agent — validation steps in the PR body walk through
both). Separately: whoever runs the next Builder session should check
whether the GraphQL rate limit is a recurring/systemic issue worth a daemon
ticket, since it's now blocked two consecutive board moves.

---
## 2026-10-01 — Builder: non-interactive `--yes` booking path for approved backfills (issue #51)

**Done:** Opened [PR #56](https://github.com/notronwest/court-reserve-scheduler/pull/56)
(`Closes #51`, branch `feature/issue-51-non-interactive-booking`, built in an
isolated worktree — `main` untouched). Adds `--yes` / `--non-interactive` and
`--only "<HH:MM,...>"` to `run.py run` so an already-approved backfill can book
end to end with no Discord reply or terminal prompt:

- Skips the Discord-wait / terminal-prompt selection path entirely; books
  every recommendation (or just the `--only` subset) directly.
- Still posts results to Discord afterward, but never posts-and-waits for a
  retry reply in this mode.
- Last stdout line is a machine-readable `booked=N failed=M`; exits non-zero
  only on a genuine booking failure.
- Idempotence: reuses the existing pre-booking live-schedule conflict check
  (`_check_conflict` / `_overlaps`) and does **not** count a conflict-skip as
  a failure, so re-running against an already-completed date converges to
  `booked=0 failed=0` / exit 0 instead of failing forever — satisfies the
  issue's constraint that a half-completed run must be safely re-runnable.
- `--yes` absent → behavior is byte-for-byte unchanged (same Discord/terminal
  flow, same retry loop).

Verified: `python3 -m py_compile`, `--help` output, and a direct check of the
new `--only` time parser — no live Court Reserve credentials in this
environment, so the actual booking/idempotence behavior against live data is
**unverified by the agent**; the PR's validation steps call this out and lead
with a `--dry-run` check before a real `--yes` run.

**In flight:** `gh`'s GraphQL quota was fully exhausted when moving the board
card — a background watcher is moving issue #51's board card to **In Review**
once the quota resets (~02:11 UTC); if STATUS.md says this and the board
still shows it elsewhere, the move may need to be done by hand.

**Next:** Ron reviews PR #56 on a real backfill date with `--dry-run` first
per the validation steps, then merges.

---
## 2026-09-13 (later) — Women's AI Thursday 16:00–18:00 is a scheduler RULE; Thursday re-timed; Pass 0 never drops a fixed event silently

**Supersedes the entry below.** Ron clarified: this is **not** a Court Reserve series and
must not be entered as one — the daily job (14 days out) books it as an occurrence of
CR event `1717124` every Thursday, and the other Thursday requirements shuffle to make
room. Nothing to do by hand in CR. Wednesday **9/16** still stays as already booked.

**State:** branch `claude/womens-schedule-wed-to-thu-n0wdsf`. TS typecheck clean,
**97/97 tests pass** (was 94), goldens re-baselined via `regen_goldens.py` and
`--check` exits 0. **⚠️ NOT DEPLOYED** — `git pull && ./setup.sh` on `wmpcMacMini1`.

### ✅ Done
- **Thursday `fixed_events` re-timed** so the 2-court women's block always fits under
  hard constraint 6 (max 3 concurrent courts):

  | Thursday | Before | After |
  |---|---|---|
  | Women's Advanced Intermediate (2 courts, `1717124`) | — (was Wed 15–17) | **16:00–18:00**, listed first so Pass 0 seats it first |
  | Mens Advanced Plus | 17:00–19:00 | 17:00–19:00 (unchanged — Ron's call; the one other court in 16–18) |
  | Co-Ed 3.25-3.5 Level Play | 17:00–19:00 | **18:00–20:00** |
  | Co-Ed Advanced Intermediate | 16:00–18:00 | **18:00–20:00** |

  Concurrency: 16–17 = 2 courts, 17–18 = 3, 18–19 = 3, 19–20 = 2. Dry run of the real
  policy for Thu 10/1: women's on courts 4+3, nothing skipped.
- **Pass 0 hardened in both engines** (`ts/src/recommender.ts`, `recommender.py`):
  - A 2-court fixed event with no free court **pair** now falls back to the best single
    court (`max_participants` scaled: 10 on 2 courts → 5 on 1) instead of vanishing —
    what `recommendation_rules.two_court_pair_note` always said should happen.
  - A fixed event with **no** court at all is recorded in `stats.skipped_fixed_events`
    with `reason: no_court`. Constraints 3/3b are now checked *before* court
    assignment, so an event already on the live schedule reads as `min_gap` /
    `max_occurrences`, and `no_court` means a genuine court shortage.
  - Goldens `2026-07-09` and `2026-07-13` gained skip entries that were silent before
    (the fixture schedule already carries those fixed events). Recommendations unchanged.
- 3 new tests in `ts/tests/fixed-events.test.ts` (single-court fallback, full pair kept
  when free, `no_court` reported).

### ⚠️ Open
- `skipped_fixed_events` is only in the stats JSON / booking log — nothing posts it to
  Discord yet. Worth surfacing so a dropped women's slot is seen the same morning.
- The earlier "Thursday 17:00–19:00 Intermediate" ask (STATUS 2026-09-06) is now moot
  as specified: 17:00–18:00 is full (women's ×2 + Mens). An Intermediate slot would
  have to be 18:00–20:00 alongside Co-Ed 3.25-3.5, which resolves to the same
  `1931656` — still needs its own `event_id`.
- `1717124` remains unverified against the events list widened to 1/15/2025.

### 🔜 Next
- Deploy: `git pull && ./setup.sh` on `wmpcMacMini1`. First Thursday the job books
  under the new rule is **10/1** (9/17 and 9/24 were booked under the old policy).

---
## 2026-09-13 — Women's Advanced Intermediate moved Wednesday → Thursday 16:00–18:00

**State:** `policy.json` only, on branch `claude/womens-schedule-wed-to-thu-n0wdsf`.
TS typecheck clean, **94/94 tests pass**, `regen_goldens.py --check` exits 0 (the test
fixture policy is untouched, so the goldens do not move).

**⚠️ NOT DEPLOYED** — needs `git pull && ./setup.sh` on `wmpcMacMini1`. **⚠️ CR series
NOT moved** — see below.

### ✅ Done
- **`fixed_events` entry moved** from Wednesday 15:00–17:00 to **Thursday 16:00–18:00**
  per club management (2026-09-13). `event_id: 1717124`, 2 courts, max 10 unchanged.
  The entry had been recorded as 15:00–17:00; management's instruction is 4–6, so the
  Thursday slot is 16:00–18:00. If the Wednesday series was in fact 15:00–17:00 in CR,
  the old policy time was right and only the new one matters.
- **Wednesday 2026-09-16 is intentionally untouched.** The daily job books 14 days out,
  so from tomorrow it targets 9/28 onward and never re-visits 9/16 or 9/17; the policy
  change only affects runs from the week of 9/28. An ad-hoc `!schedule 9/16` would now
  treat Wednesday as free at 15:00 — don't run one for that date.
- Dry-ran `ts/src/recommender.ts` on the real policy for Thu 10/1: Pass 0 places the
  women's series on courts 1+2, Co-Ed AI on 4, Mens Advanced Plus on 3.

### ⚠️ Open risks
- **Thursday 17:00–18:00 is over-subscribed by one court.** Women's (2) + Co-Ed
  Advanced Intermediate (1) + Mens Advanced Plus (1) + Co-Ed 3.25-3.5 Level Play (1) =
  5 courts on a 4-court club. In the dry run **Co-Ed 3.25-3.5 Level Play was silently
  dropped** — Pass 0 `continue`s when no court is free and does not record it in
  `skipped_fixed_events`. Management needs to decide which Thursday 17:00 event yields
  (or shrink the women's to 1 court). Worth a follow-up to report a `no_court` skip.
- **The CR recurring series `1717124` must be moved by hand in Court Reserve** — the
  code has no edit-series path (`!move` edits one occurrence). Edit the series from the
  **9/23** occurrence onward; leave **9/16** as is.
- `1717124` remains unverified against the events list widened to 1/15/2025.

### 🔜 Next
- Ron: move series `1717124` in CR (from 9/23), then decide the Thursday 17:00 court
  conflict, then `git pull && ./setup.sh` on `wmpcMacMini1`.
- Follow-up: make Pass 0 report a fixed event dropped for lack of a free court instead of
  skipping it silently.

---
## 2026-09-06 — Pass 0 min-gap gap FIXED in both engines

**State:** **MERGED to `main`** as `9514021` via
[#45](https://github.com/notronwest/CourtReserve-Scheduler/pull/45); branch deleted.
TS typecheck clean, **94/94 tests pass** (was 91). Python and the regenerated goldens
agree (`regen_goldens.py --check` exits 0).

**⚠️ NOT DEPLOYED** — needs `git pull && ./setup.sh` on `wmpcMacMini1`.

### ✅ Done
- **Pass 0 now enforces hard constraint 3b.** It gated only on
  `_max_occ_for(eid)` / `maxOccFor(eid)` and never called `event_gap_ok` /
  `eventGapOk`, so two fixed events resolving to the same event id at one hour — or
  one whose id was already on the live schedule then — booked a **zero-gap duplicate**.
  Fixed identically in `recommender.py` and `ts/src/recommender.ts`.
- **Skips are surfaced, not silent.** A declined fixed event is reported in
  `stats.skipped_fixed_events` with `reason: min_gap | max_occurrences`. Fixed events
  are policy-mandated, so dropping one quietly would be its own bug.
- **The bug was in the parity goldens.** `golden_2026-07-11` had Python booking a
  *second* `1633147` at 10:00–12:00 on Court #3 while the live schedule already had
  that event at 10:00–12:00 on Court #4 — proof it fired on real-shaped data, not just
  in theory. Regenerated; that duplicate is gone and the skip is recorded.
- **New `scripts/regen_goldens.py`.** The goldens are the reference TS is held to and
  had no generator checked in. Now re-baselining is a command, not hand-edited JSON;
  `--check` fails if they drift.
- **3 regression tests** covering the duplicate, the already-on-schedule case, and that
  a distinct `event_id` correctly lets both run.

### 🔜 Next
- **Thursday 17:00–19:00 Intermediate — the unblock is now proven.** A test shows two
  entries at one hour DO both book once the branded one has its own `event_id`. Supply
  the real CR id for **"Co-Ed 3.25-3.5 Level Play"** and the requested slot goes in.
- **Deploy:** `git pull && ./setup.sh` on `wmpcMacMini1` — merging alone ships nothing.
- Still open: verify `1240908` / `1717124` via the events list widened to 1/15/2025;
  Friday women's series still needs its 09:00 → 10:00 move by hand in CR.

## 2026-09-06 — Git & gh hygiene block recovered; Pass 0 caveats corrected

**State:** hygiene block **MERGED** as `9da03eb`
([#43](https://github.com/notronwest/CourtReserve-Scheduler/pull/43)). Branch cleanup
done. Correcting two `policy.json` caveats that the TS cutover made wrong.

### ✅ Done
- **Recovered stranded docs.** `chore/git-hygiene` was the only surviving copy of a
  21-line **Git & gh hygiene** block for `CLAUDE.md` — its remote had been deleted
  without merging and the content was not on `main`. Rebased onto current `main`
  (the commit predated the whole TS rewrite), resolved the `CLAUDE.md` conflict by
  keeping **both** main's `wmpc-block:*` sections and the new block, and merged.
- **Branch cleanup.** Deleted `docs/status-front-door`, `docs/deployment-md` (local +
  remote), `fix/discord-embed-1024-overflow`, `infra/bootstrap-shim` — all fully on
  `main` (the shim's only change was byte-identical). Pruned a dead worktree.
  Remaining: `origin/docs/status-book-guard-deployed` (someone else's, left alone).
- **Corrected `fixed_events.python_pass0_caveat`.** Written 2026-09-01 claiming the
  co-ed-clone defect was *production-affecting*. It no longer is: the TS cutover is
  live and `ts/src/recommender.ts` honours the fixed-event `event_id`, so the women's
  entries book as themselves. Rewritten as **latent / rollback-only** — `recommender.py`
  still ignores `event_id`, so the clones return if anyone runs `ts/ops/rollback.sh`.
- **Corrected `fixed_events.pass0_min_gap_caveat`.** It described `recommender.py`;
  verified `ts/src/recommender.ts:489` has the same hole (Pass 0 checks only
  `maxOccFor`, never `eventGapOk`; Pass 1/2 do check). Rescoped to **both engines**.

### 🔜 Next
- **Thursday 17:00–19:00 Intermediate is still held** — needs the real CR `event_id`
  for "Co-Ed 3.25-3.5 Level Play"; without it a second entry resolves to `1931656` and
  double-books with zero gap.
- **Verify `1240908` / `1717124`** against the events list widened to **1/15/2025** (a
  single-day fetch won't show a dormant series). Still unverified.
- Friday women's **recurring series** still needs its 09:00 → 10:00 move by hand in CR.
- Optional: port `event_id` to `recommender.py`, or retire the Python engine so the
  rollback path can't reintroduce the clones.

## 2026-09-05 — `!book` guard DEPLOYED; PRs must close a board issue

**State:** **LIVE on `wmpcMacMini1`** at `ae03181`. Supersedes the "Not yet on the
host" caveat in the entry below — the guard is running.

### ✅ Done
- **[#36](https://github.com/notronwest/CourtReserve-Scheduler/pull/36) (`ae03181`)
  and [#38](https://github.com/notronwest/CourtReserve-Scheduler/pull/38) (`0c9c45e`)
  merged**, closing [#39](https://github.com/notronwest/CourtReserve-Scheduler/issues/39)
  and [#40](https://github.com/notronwest/CourtReserve-Scheduler/issues/40).
- **Deployed by `git pull` + listener restart — no `./setup.sh`.** #36 is TS source
  only and changes no plist, so the always-on listener was the only thing needing a
  bounce (the cron-style jobs spawn fresh and pick up new code on their own).
  Listener came up clean, empty error log, and **`npm test` passes 91/91 on the host.**
- **The daily job has now auto-booked three consecutive days unattended:**
  9/17 (7/7), 9/18 (9/9), 9/19 (6/6) — zero failures, no human in the loop.

### 📌 Convention learned the hard way
**Every PR must CLOSE a board issue** — a CI check greps the body for a closing
keyword (`Closes #n` / `Fixes` / `Resolves`) and fails the PR without one. `Part of
#n` does not count. #35, #36 and #38 were all opened without one and had to be
retro-fitted with tracking issues; **#35 was merged red.** Open the issue *first*,
then the PR. Prerequisite work gets its own small tracking issue.

### 🔜 Next — one cleanup PR for three Python-era ops warts
All three are ops scripts still probing the dead Python path. None affects booking:
1. **`setup.sh` step 8** hits a `read -p` with no TTY, so `set -euo pipefail` aborts
   the run (exit 1) *after* the plists install, skipping the step 9 smoke test. It
   asks for a browser login the TS jobs don't use — CR goes through `courtreserve-api`.
   Should skip when there's no TTY.
2. **`check.sh`** fails on "Playwright Chromium missing" (rollback path only), reads
   the stale Python `logs/listener.log` instead of `launchd_listener.log`, and its
   "Latest booking log" line prints garbled output and `-1`.
3. **`make restart`** ends in `tail -f logs/listener.log` — the Python log. It hangs
   by design and shows a file the live TS listener never writes to.

Also still open: [#37](https://github.com/notronwest/CourtReserve-Scheduler/issues/37)
— `!move` can still retime an event on top of another (board: Backlog, Soon, bug).

---
## 2026-09-05 — `!book` overlap guard merged

**State:** **MERGED** via [#36](https://github.com/notronwest/CourtReserve-Scheduler/pull/36)
(closes [#39](https://github.com/notronwest/CourtReserve-Scheduler/issues/39)). Found
while diagnosing the scheduler regression two entries below. Supersedes the "`!book`
still unguarded in production" caveat in the entry below — that gap is now closed.
**Not yet on the host:** the listener needs a `git pull` + restart to pick it up.

### What broke
`!book Advanced Intermediate tomorrow @ 6PM` (no court named) booked **Court #1 on
9/3 6–8 PM**, on top of *Mens Advanced Plus Open Play* already there 5–7 PM.

`parseBookCommand` is a **pure text parser** — it sees `policy.json` and nothing
else, never the live schedule. With no court named, Haiku had no basis to choose
and returned the first court in the list. The only validation was "is this court
id in policy.json"; there was no overlap check anywhere on the path, at preview
or at confirm. Hard constraint #1 was enforced on the recommender path
(`recommender.ts` `existingFree`) and simply absent here.

### ✅ Done
- **New `ts/src/availability.ts`** — `occupiedSlots` / `conflictsFor` /
  `freeCourts`, extracted from the recommender's private parse block so both
  paths answer "is this court free?" the same way. `recommender.ts` now imports
  it; the parity suite still passes unchanged.
- **The parser no longer invents a court.** No court named → `court_num`/`court_id`
  come back `null`, and the booker fills them in.
- **`resolveCourt` in the listener** picks a free court (recommender's preference
  order) when none was named, and rejects a named court that overlaps — naming
  the conflicting event and suggesting the courts that *are* free.
- **Re-checked at confirm**, not just at preview: a preview can be minutes stale.
- **Fails closed.** If the schedule can't be fetched, the booking is refused —
  booking blind is exactly how this happened.
- 12 new tests (91 total, was 79), built on the real 9/3 schedule.

### ⚠️ Same bug still live in `!move`
`executeMove` changes an occurrence's time with **no check that the new slot is
free on that court** — it can move an event on top of another. Not fixed here:
the conflict set has to exclude the occurrence being moved, and the court-change
half of `!move` is already a known no-op pending Phase 5. Filed separately.
## 2026-09-03 — TS cutover DEPLOYED; daily auto-book confirmed working

**State:** **LIVE on `wmpcMacMini1`.** [#35](https://github.com/notronwest/CourtReserve-Scheduler/pull/35)
merged as `03a600d`, pulled on the host, and `./setup.sh` run there. Supersedes the
"NOT DEPLOYED" caveat in the entries below.

### ✅ Done
- **`./setup.sh` now installs the TS plists.** The exact command that caused the
  regression — `git pull && ./setup.sh` — installed all five agents from `ts/ops/`
  and left the listener on node/tsx (empty error log). The regression is closed at
  the source, not just patched by hand.
- **The daily job is auto-booking unattended again.** The 8:00 AM run on 2026-09-03
  booked **9/17: 7/7, 0 failed** with no human in the loop — the first fully
  automatic run since the 09-01 revert.
- **9/3 verified clean:** 12 court-blocks, **0 same-court overlaps**. Ron removed the
  bad 6–8 PM Court #1 booking by hand in CR.

### ⚠️ Known, deliberately not fixed here
- **`setup.sh` exits 1 non-interactively.** Step 8 (Court Reserve browser login)
  hits a `read -p` prompt; with no TTY and `set -euo pipefail` the script aborts —
  *after* step 7, so the plists do install, but step 9's smoke test is skipped.
  The login it wants belongs to the Python rollback path; the five live jobs reach
  CR through `courtreserve-api`. Step 8 should skip when there's no TTY.
- **`./check.sh` reports 1 failure / 5 warnings, none affecting the live system.**
  The failure is "Playwright Chromium missing" (rollback path only). It also reads
  the stale Python `logs/listener.log` instead of `launchd_listener.log`, and its
  "Latest booking log" line prints garbled output and `-1`.
- **`!book` still unguarded in production** until
  [#36](https://github.com/notronwest/CourtReserve-Scheduler/pull/36) lands. A
  no-court `!book` at 23:50 on 09-02 landed on a free Court #1 by luck, not by check.

### 🔜 Next
1. Rebase **#36** — it now conflicts with `main` on `STATUS.md` (both prepend a dated
   entry; keep both), then merge and re-run `./setup.sh` on the host.
2. Follow-up PR for the `setup.sh` step-8 TTY guard and the `check.sh` staleness above.
3. [#37](https://github.com/notronwest/CourtReserve-Scheduler/issues/37) — `!move`
   can still retime an event on top of another (board: Backlog, Soon, bug).

---
## 2026-09-03 — `setup.sh` was silently reverting the TS cutover

**State:** PR open against `main`. **Already fixed on the host by hand** —
`ts/ops/cutover.sh` re-run, TS listener live, 9/16 auto-booked 7/7.

### What broke
On 2026-09-01 at 23:25 a routine `git pull && ./setup.sh` on `wmpcMacMini1`
overwrote all four TS launchd plists with the Python ones from `ops/`. The labels
are identical (`com.whitemountain.*`), so `launchctl list` looked correct and
nothing surfaced an error. The next morning the 8:00 AM job was
`scripts/run_scheduler.sh` → `run.py --llm --book`, which **posts recommendations
for Discord approval instead of auto-booking**. Ron noticed only because the
approval embed appeared.

Evidence: the installed plists were byte-identical to the July 9 backups in
`~/Library/LaunchAgents/.python-plist-backup/`; `launchd_scheduler.log` shows
clean TS auto-book runs on 8/30, 8/31, 9/1 and nothing on 9/2, while
`scheduler_2026-09-02.log` (Python-only) shows "Pending approval saved". The TS-only
`checkin` plist survived — `setup.sh` didn't know about it.

### ✅ Done
- **`install_plist()` now reads `ts/ops/`**, not `ops/`, and installs the fifth
  agent (`com.whitemountain.checkin`). The `sed` prefix rewrite handles both the
  old and current repo-path spellings.
- **New setup step 4** installs the `ts/` node dependencies and warns when
  `ts/.env` is missing — without those the agents fail at load with a bare
  "cannot find module" in the launchd error log.
- **`check.sh` checks all five services** (was three — it never covered
  `check-waitlists` or `checkin`).
- **`DEPLOYMENT.md` rewritten to describe the TS deployment** it actually is:
  node/tsx sources, five agents, `ts/.env` as the config scope, CR reached through
  `courtreserve-api`, and rollback via `ts/ops/rollback.sh`.

### Trade-off
`./setup.sh` now *undoes* a deliberate `ts/ops/rollback.sh`, the mirror of the old
bug. That's the right default — TS is the live path — but a rollback holds only
until the next setup run. Documented in `DEPLOYMENT.md` under "Roll back".

### 🔜 Next
- Separate PR: `!book` has no same-court overlap check (see the entry below this
  one once filed) — `parseBookCommand` never sees the live schedule.

---
## 2026-09-01 — Permanent Intermediate slots + women's events made addressable

**State:** **MERGED to `main`** as `5341aa2` via PR
[#34](https://github.com/notronwest/CourtReserve-Scheduler/pull/34); branch deleted.
Main had moved 8 commits meanwhile — landing the `event_id` override
([#30](https://github.com/notronwest/CourtReserve-Scheduler/pull/30)), `DEPLOYMENT.md`
([#33](https://github.com/notronwest/CourtReserve-Scheduler/pull/33)), and the TS
launchd/cutover work — and conflicted on all three files this session touched.
Resolved by taking main's restructured `policy.json` / `CLAUDE.md` / `STATUS.md` and
re-applying this session's changes on top.

**⚠️ NOT DEPLOYED.** Per `DEPLOYMENT.md`, pushing to `main` deploys nothing — a human
runs `./setup.sh` on the club Mac. None of this is live yet.

### ✅ Done
- **New permanent Intermediate fixed events:** Monday **16:00–18:00**, Tuesday
  **11:00–13:00**.
- **Friday Women's Intermediate moved 09:00–11:00 → 10:00–12:00**, and pinned with
  `event_id: 1240908`.
- **Wednesday Women's Advanced Intermediate pinned** with `event_id: 1717124`.
  Both use the optional `event_id` field main added in
  [#30](https://github.com/notronwest/CourtReserve-Scheduler/pull/30).
- **Both women's series added to `approved_events`** so `!book`/`!move` can address
  them. `llm_parser` builds its entire event vocabulary from that block
  (`llm_parser.py:43`), so `!book womens intermediate` previously hit the prompt's
  "closest match" rule and silently resolved to co-ed `1931656`.
- **Guarded the level collision this creates.** Both women's entries share a `level`
  with a co-ed event, and `{level -> event_id}` maps built by iteration are last-wins.
  `fix_imbalance.py` `_BY_LEVEL` and `ts/src/jobs/fixImbalance.ts` `buildCtx` now skip
  `womens:true`. Verified with both entries present: Intermediate → `1931656`,
  Advanced Intermediate → `1672774`.
- **Documented Court Reserve event archiving** in `CLAUDE.md`: an event with no future
  instances is archived and vanishes from the events list; only visible by widening the
  range to **1/15/2025**. That is how a dormant series' `event_id` is recovered.

### ⚠️ Open risks
- **`event_id` is a TS-only fix.** `recommender.py` never reads it. Per `DEPLOYMENT.md`
  the live launchd agents still run the **Python** stack, so in production Pass 0 still
  books a **co-ed clone** of every distinct series at the same hour on a free court —
  verified: with the real Women's series live on Court #4, Pass 0 still books Co-ed
  Intermediate on Court #1. Recorded as `fixed_events.python_pass0_caveat`.
  **Port `event_id` to `recommender.py`, or finish the TS cutover.**
- **Both event ids are UNVERIFIED** (`1240908`, `1717124`) — read off the Events/Edit
  URL, not confirmed against Court Reserve. The `!book` preview renders the name from
  policy, so it will not catch a wrong id. Verify via the events list widened to
  1/15/2025 — a single-day schedule fetch won't show a dormant series.
- **Pushing to main deploys nothing.** A human runs `./setup.sh` on the club Mac.

### 🔜 Next
- Port the `event_id` override to `recommender.py` (or complete the cutover), then
  `./setup.sh` on the host.
- **Thursday 17:00–19:00 Intermediate is still held**: "Co-Ed 3.25-3.5 Level Play" has
  no `event_id` of its own and resolves to `1931656`, so adding a second entry produced
  two identical occurrences on courts 2 and 3 (Pass 0 never calls `event_gap_ok()` —
  `fixed_events.pass0_min_gap_caveat`). Supply that event's real id to unblock it.
- Friday women's **recurring series** still needs its 09:00 → 10:00 move by hand in
  Court Reserve; `!move` shifts single occurrences only.
- No backfill booked. A full `run.py --book` re-run on already-booked days adds ~4
  duplicate events per day rather than skipping them; four surgical `!book`s
  (Mon 9/7, Tue 9/8, Mon 9/14, Tue 9/15) are the route.

## 2026-07-08 — TS rewrite through Phase 5 (all jobs ported)

**State:** The Python → TypeScript rewrite (`ts/`) is **functionally complete through
Phase 5**. The scheduler brain, Discord listener, daily scheduler CLI, and all 5 jobs
are ported to TS and route Court Reserve access through the `courtreserve-api` HTTP
service (no Playwright in this repo). **The live Python is still the system of record —
nothing has been cut over yet.** Only **Phase 6** (launchd → node, shadow-run, delete
Python) remains. Plan: [`docs/TS-REWRITE-PLAN.md`](docs/TS-REWRITE-PLAN.md).

### ✅ Done (merged to `main`)
- Phases 0–3: scaffold, CR HTTP client, recommender/policy/history (parity-tested), LLM
  ranker + `!book`/`!move` parser.
- **Phase 4** — Discord listener (`ts/src/discord/`). Live-verified in test channel
  `1511935694107312179`: `!help`, `!book`→preview, `!move`→preview, `cancel`, approval
  routing. REST polling (no privileged `MESSAGE_CONTENT` intent); no browser lock.
- **Phase 5** — scheduler CLI + all jobs (`ts/src/scheduler.ts`, `ts/src/jobs/`):
  `runScheduler` (recommendLlm→post→pending), `fetchHistory`, `fixImbalance`,
  `checkWaitlists`, `checkinPast`. `!schedule` spawns the TS CLI now.
- **courtreserve-api** endpoints added + merged: `GET /waitlists`, `GET /checkin/scan`,
  `POST /checkin`. Service runs as launchd `com.wmpc.courtreserve-api` on `:8787`.
- All TS: **75/75 tests, typecheck clean.** Each piece verified live against the running
  service, EXCEPT the two deliberate mutations (below).

### ⏳ In flight
- (nothing mid-merge — all session PRs are merged)

### 🔜 Next
- **Phase 6 — cutover (the only remaining phase).** Point `ops/*.plist` at `node`,
  shadow-run TS `--dry-run` beside the live Python for a week and diff daily recs
  (`npm run recommend <date> --llm` is the diff tool), then cut launchd over job-by-job
  and **delete the Python** + venv + requirements.txt.
- **Court-aware `/move`** — the last endpoint gap ([#21](https://github.com/notronwest/CourtReserve-Scheduler/issues/21),
  open). TS `!move` changes time only; a requested court change is surfaced, not applied.
- **Manual mutation tests** (never auto-run — they hit real Court Reserve):
  - `!book … confirm` in the test channel → a real booking (use a throwaway slot).
  - `cd ts && npm run checkin-past -- --event <id> --execute` → first live check-in.
- **Housekeeping:** close superseded PR
  [#12](https://github.com/notronwest/CourtReserve-Scheduler/pull/12) (import-based extraction,
  superseded by the rewrite) and stale docs PR
  [#1](https://github.com/notronwest/CourtReserve-Scheduler/pull/1).

### 🖥️ Picking up on another machine
1. `cd ts && npm install`. Copy `ts/.env.template` → `ts/.env` and fill in: `CRAPI_URL`
   (+`CRAPI_KEY` from the `courtreserve-api` service `.env`), `ANTHROPIC_API_KEY`, and the
   Discord bot token + a **webhook bound to the channel you poll** (they must match —
   `DISCORD_CHANNEL_ID` == the webhook's channel).
2. `npm test` (mocked — no services needed). `npm run health` checks the CR service.
3. Read-only smoke: `npm run recommend <date> --llm`, `npm run checkin-past -- --dry-run`,
   `npm run check-waitlists -- --dry-run`.
4. The `courtreserve-api` service must be running (launchd `com.wmpc.courtreserve-api`,
   `:8787`) for anything hitting Court Reserve. Restart it with
   `launchctl kickstart -k gui/$(id -u)/com.wmpc.courtreserve-api`.

## 2026-10-14 — the booking robot is on the fleet's route table, with an honest `gate: none` (D-0178 ship 1, #81)

- Root `capabilities.json`, six entries, all `invoke.kind: command` — this repo exposes **no web
  address at all**, and the manifest says so rather than inventing one. Three reads
  (`booking_robot_health`, `booking_recommendation_preview`, `standing_session_gaps`) and three
  writes (`booking_day_run`, `standing_session_gap_fix`, `booking_catch_up`), every write
  `whitelist_key: null` so nothing auto-calls them.
- The read/write split follows the **flag**, which is where it actually lives here: `pattern-gaps`
  reports and `pattern-gaps --fix` books, so they are two entries, not one. Same for `catch-up`.
- **`gate: none`, with the reason committed in the manifest.** The record names this repo as the case
  where that is the correct answer: a check keyed on routes fires never, and one keyed on `ts/src/**`
  fires on every change — neither can tell whether a capability moved. The manifest is still
  **validated** in CI (`capability-manifest.yml`), because validation never over-fires and an invalid
  manifest here would block the whole fleet's table from publishing.
- `deploy: manual` on all six, which is the truth: a push to `main` deploys nothing and a human runs
  `./setup.sh` on the club machine. Presence in the table is never evidence the robot is running
  this code.
- This repo's voice in the seven-repo table was right that **ship 3 buys it nothing** — its write
  surface is the point of it, and only `read` is ever cache-eligible. It pays ships 1 and 2 and gets
  no cache. An honest cost, not an oversight.
- `.wmpc/capability-registry/` is a byte-for-byte copy of daemon's canonical validator; fix it there.

## 2026-10-25 — A back-dated anchor is a correct row, and now a tested one (D-0224)

D-0202 created `anchor_date` and never said whether it may fall before the event's own start.
Four consecutive design verdicts on club-dashboard#676 asked for that sentence; it is now
D-0224, and this repo holds the half that proves the arithmetic.

`onWeekStatus` is pure parity — same weekday, on or after the anchor, whole weeks divisible by
the cadence — so a series that has been meeting for months is described by naming a Wednesday
it really ran on, and that Wednesday is in the past. The new case in
`ts/tests/everyOtherWeek.test.ts` pins three things: an anchor back-dated four weeks books
**exactly the same** Wednesdays as the current one across the whole window; an anchor
back-dated by one week books the OTHER Wednesdays, which is why a parity is never guessed at;
and nothing is added before the pattern's own window. No source change — the predicate was
already right. What was missing was the statement that it is, where a session can find it.
