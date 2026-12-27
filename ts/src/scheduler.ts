/**
 * Daily scheduler flow — port of the `run.py <date> --llm --book` path (and its
 * `--dry-run`). Fetches the live schedule, generates recommendations (LLM ranker
 * with rule-based fallback), posts them to Discord, and — unless dry-run — saves
 * `pending_approval.json` for the listener to book on approval.
 *
 * This is what the daily launchd job runs and what the listener's `!schedule`
 * command spawns, replacing the Python `run.py`.
 */
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { CourtReserveClient } from './cr/client'
import { isOnWeek, type Policy } from './policy'
import { NaiveDateTime } from './datetime'
import { clockToAmPm, fileSeenMemory, fileYieldedMemory } from './jobs/patternGaps'
import { readStandingLedger, recordStandingBooking } from './standingLedger'
import { dropSettled, loadLevels, type PriorityLevels } from './priority'
import { recommendLlm, recommend, toDict, type Recommendation, type Stats } from './recommender'
import {
  sendRecommendations,
  maybeSendFixedEventsReminder,
  sendAutoBookSummary,
  sendFailureAlert,
} from './discord/notify'
import type { AutoBookResult } from './discord/execute'
import type { DiscordRest } from './discord/rest'
import { resolvePolicyProvenance, type PolicyProvenance } from './policyProvenance'
import { withRetry } from './retry'
import { mixedMorningCrewSeries, parentEventId } from './windowRules'
import { resolveMorningCrewWindow, withMorningCrewWindow, type MembershipRulesResult } from './membershipRules'
import { resolveFixedEvents as resolveFixedEventsDefault, type FixedEventsResult } from './fixedEvents'

export interface SchedulerDeps {
  cr: CourtReserveClient
  rest: DiscordRest
  policy: Policy
  pendingPath: string
  historyPath?: string
  /** Where the fixed-events cache lives — defaults to `CR_STATE_DIR` / `../state`. */
  stateDir?: string
  log?: (m: string) => void
  /** Overridable for tests — defaults to resolving against the real git checkout. */
  resolveProvenance?: () => PolicyProvenance
  /** Overridable for tests — defaults to resolveFixedEvents(deps.cr, deps.policy). */
  resolveFixedEvents?: () => Promise<FixedEventsResult>
  /** Overridable for tests — defaults to resolveMorningCrewWindow(deps.cr, deps.policy). */
  resolveMorningCrewWindow?: () => Promise<MembershipRulesResult>
  /** Overridable for tests — defaults to loadLevels(deps.cr, deps.policy). Null: unreadable. */
  loadLevels?: () => Promise<PriorityLevels | null>
}

export interface SchedulerResult {
  recommendations: Recommendation[]
  stats: Stats
  messageId: string | null
  booked?: number
  failed?: number
}

/** Write pending_approval.json in the exact shape the listener + Python read. */
export function savePendingApproval(
  pendingPath: string,
  targetDate: string,
  recs: Recommendation[],
  stats: Stats,
  messageId: string | null,
): void {
  mkdirSync(dirname(pendingPath), { recursive: true })
  const payload = {
    target_date: targetDate,
    message_id: messageId,
    posted_at: new Date().toISOString(),
    stats,
    recommendations: recs.map(toDict),
  }
  writeFileSync(pendingPath, JSON.stringify(payload, null, 2))
}

/** Durable audit log of an auto-book run — one file per day, like the Python `booking_log_*.json`. */
export function saveBookingLog(
  logPath: string,
  targetDate: string,
  booked: number,
  failed: number,
  results: AutoBookResult[],
  isStanding: (rec: AutoBookResult['recommendation']) => boolean,
  policyProvenance?: PolicyProvenance | null,
  fixedEvents?: {
    source: FixedEventsResult['source']
    skipped: Stats['skipped_fixed_events']
    expired: number
  } | null,
): void {
  mkdirSync(dirname(logPath), { recursive: true })
  const payload = {
    target_date: targetDate,
    ran_at: new Date().toISOString(),
    booked,
    failed,
    policy_provenance: policyProvenance ?? null,
    // Where the standing pattern came from and which slots it could not place
    // (D-0056). Without this an unbooked fixed event left no durable trace at
    // all: `stats` is not written on the auto-book path.
    fixed_events: fixedEvents ?? null,
    results: results.map((r) => ({
      ...r.recommendation,
      success: r.success,
      occurrence_id: r.occurrence_id ?? null,
      // Whether it was a weekly slot or the robot's own pick: only a pick may give way as filler.
      standing: isStanding(r.recommendation),
      error: r.error ?? null,
    })),
  }
  writeFileSync(logPath, JSON.stringify(payload, null, 2))
}

export async function runScheduler(
  targetDate: string,
  deps: SchedulerDeps,
  opts: {
    dryRun?: boolean
    llm?: boolean
    autoBook?: boolean
    /** Which booking path this is, for the standing-bookings ledger (#118). */
    bookedBy?: 'daily' | 'catch_up'
    /** Retry delays for the live schedule fetch (default 20 s, 60 s); tests pass []. */
    fetchRetryDelaysMs?: number[]
    sleep?: (ms: number) => Promise<void>
  } = {},
): Promise<SchedulerResult> {
  const log = deps.log ?? (() => {})
  const useLlm = opts.llm ?? true
  const resolveProvenance = deps.resolveProvenance ?? resolvePolicyProvenance
  const provenance = resolveProvenance()

  const resolveFixed =
    deps.resolveFixedEvents ??
    (() => resolveFixedEventsDefault(deps.cr, deps.policy, { dir: deps.stateDir, log }))
  const fixedResult = await resolveFixed()
  log(
    `Standing pattern: ${fixedResult.events.length} active slot(s) from ${fixedResult.source}` +
      (fixedResult.expired.length > 0 ? `, ${fixedResult.expired.length} retired (until passed)` : ''),
  )

  // A run that BOOKS will not book a standing pattern it could not verify.
  // `resolveFixedEvents` falls back to the last-good cache and then to
  // policy.json's seed so a transient read failure does not blank the pattern —
  // right for reading, wrong for writing: a cache written before a slot was
  // moved or retired books the slot where it no longer runs, and the club has
  // moved one (Tuesday → Monday) and retired six inside a fortnight. `until` is
  // re-applied on every source, but nothing in a cache can show a MOVE. So the
  // pattern is dropped for this run, loudly; the 8:45 pattern-gaps job books the
  // standing sessions from a live read, and alarms when it has none, which is
  // the rule that job has always followed (`jobs/patternGaps.ts` "Fail-closed").
  // Previewing (--dry-run) and the --recommend path still show the fallback
  // pattern: nothing is written, and seeing it is the point.
  const bookingRun = !!opts.autoBook && !opts.dryRun
  const patternUnverified = bookingRun && fixedResult.source !== 'live'
  const windowResult = await (
    deps.resolveMorningCrewWindow ??
    (() => resolveMorningCrewWindow(deps.cr, deps.policy, { dir: deps.stateDir, log }))
  )()
  const windowPolicy = withMorningCrewWindow(deps.policy, windowResult.window)
  // With no live read AND no cache the window is only policy.json's guess at what Court Reserve
  // prices, so a booking run refuses the series that straddle it rather than book from the guess.
  const windowGuessed = bookingRun && windowResult.source === 'seed'
  const mixedNames = new Set(mixedMorningCrewSeries(windowPolicy, fixedResult.events))
  let patternEvents = patternUnverified
    ? []
    : windowGuessed
      ? fixedResult.events.filter((e) => !mixedNames.has(e.name))
      : fixedResult.events
  if (windowResult.alert) log(windowResult.alert)

  const policy: Policy = {
    ...windowPolicy,
    fixed_events: { ...deps.policy.fixed_events, events: patternEvents },
  }

  const unverifiedAlert = patternUnverified
    ? `standing pattern came from ${fixedResult.source}, not a live read — ` +
      `its ${fixedResult.events.length} slot(s) were NOT booked on this run. ` +
      'The 8:45 pattern-gaps job books standing sessions from a live read; ' +
      'check courtreserve-api GET /fixed-events.'
    : undefined
  if (unverifiedAlert) log(unverifiedAlert)

  const fixedAlert = [fixedResult.alert, windowResult.alert, unverifiedAlert].filter(Boolean).join(' · ') || undefined
  if (fixedAlert) {
    if (fixedResult.alert) log(fixedResult.alert)
    try {
      await sendFailureAlert(deps.rest, targetDate, 'Fixed events read failed', fixedAlert)
    } catch (alertErr) {
      log(`Alert could not be posted: ${alertErr instanceof Error ? alertErr.message : String(alertErr)}`)
    }
  }

  log(`Fetching schedule for ${targetDate}…`)
  let items
  try {
    // One flaky browser page-load at 8:00:04 cost the whole day three times
    // (10/05, 10/06, 10/14). The read is idempotent — retry it before alerting.
    items = await withRetry(() => deps.cr.schedule(targetDate, targetDate), {
      delaysMs: opts.fetchRetryDelaysMs,
      sleep: opts.sleep,
      label: `schedule fetch ${targetDate}`,
      log,
    })
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    log(`Schedule fetch failed: ${message}`)
    try {
      await sendFailureAlert(
        deps.rest,
        targetDate,
        'Schedule fetch failed — nothing booked',
        `Could not fetch the live Court Reserve schedule:\n\`${message}\``,
      )
    } catch (alertErr) {
      log(`Alert could not be posted: ${alertErr instanceof Error ? alertErr.message : String(alertErr)}`)
    }
    throw e
  }

  // Priority levels (daemon D-0416). Off or unreadable, the recommender is called as it always was.
  const levels = await (deps.loadLevels ?? (() => loadLevels(deps.cr, deps.policy, log)))()
  const target = NaiveDateTime.parseDate(targetDate)
  // Asked even when they are off: a session booked early while they were on must not come back.
  const { patterns, withheld } = dropSettled(patternEvents, items, target, {
    policy,
    levels,
    ledger: await readStandingLedger(deps.cr, target.formatYmd(), target.formatYmd(), log),
    seen: fileSeenMemory(deps.stateDir, log).load() ?? {},
    yielded: fileYieldedMemory(deps.stateDir, log).load() ?? {},
  }, log)
  if (patterns.length !== patternEvents.length) {
    patternEvents = patterns
    policy.fixed_events = { ...policy.fixed_events, events: patternEvents }
  }
  const on = levels?.enabled ? levels : undefined

  const { recommendations, stats } = useLlm
    ? await recommendLlm(items, targetDate, policy, { historyPath: deps.historyPath, levels: on, withheld })
    : recommend(items, targetDate, policy, { levels: on, withheld })
  log(`Generated ${recommendations.length} recommendation(s) [source=${stats.rec_source}]`)

  // A fixed event is policy-mandated, so one that did not book is never dropped
  // silently — including the case this PR enables: every court pinned via
  // `preferred_courts` was already taken, which lands here as `no_court`.
  for (const s of stats.skipped_fixed_events) {
    log(
      `Fixed event NOT booked: ${s.name} ${s.day_of_week ?? '?'} ${s.start_time ?? '?'} ` +
        `(event ${s.event_id}) — reason=${s.reason}`,
    )
  }

  for (const name of mixedMorningCrewSeries(policy, policy.fixed_events?.events ?? [])) {
    log(`Fixed event series mixes the Morning Crew window: ${name} — needs splitting into separate events`)
  }

  if (recommendations.length === 0 && opts.autoBook && !opts.dryRun) {
    try {
      await sendFailureAlert(
        deps.rest,
        targetDate,
        'Zero recommendations generated',
        'The recommender produced no bookings for this date — nothing was booked. ' +
          'This is unusual; check `policy.json` and the live schedule for this date.',
      )
    } catch (alertErr) {
      log(`Alert could not be posted: ${alertErr instanceof Error ? alertErr.message : String(alertErr)}`)
    }
  }

  // Auto-book mode: book directly, no approval gate. Keep a durable booking log,
  // and post a Discord confirmation of the run (green = all booked, amber/red on
  // failures) so there's positive proof each reservation landed.
  if (opts.autoBook && !opts.dryRun) {
    log(`Auto-booking ${recommendations.length} event(s) for ${targetDate}…`)
    const { bookAll } = await import('./discord/execute')
    const results = await bookAll(deps.cr, recommendations.map(toDict), log)
    const booked = results.filter((r) => r.success).length
    const failed = results.length - booked

    // Remember every STANDING session this run put on the calendar, so the 8:45 sweep can tell a
    // session a person deleted from one nobody ever booked (#118). Only a live pattern books a
    // standing slot (patternEvents is empty otherwise), so only a live pattern is recorded.
    for (const r of results) {
      if (!r.success) continue
      const rec = r.recommendation
      const pattern = patternEvents.find(
        (p) =>
          // A session routed onto a Morning Crew twin is still its pattern row's (#155).
          p.event_id != null &&
          parentEventId(policy, p.event_id) === parentEventId(policy, rec.event_id) &&
          p.day_of_week === target.weekdayName() &&
          isOnWeek(p, target) &&
          clockToAmPm(p.start_time) === rec.start_time,
      )
      if (pattern) {
        await recordStandingBooking(deps.cr, pattern, target.formatYmd(), r.occurrence_id, opts.bookedBy ?? 'daily', log)
      }
    }

    const logPath = resolve(
      dirname(deps.pendingPath),
      `booking_log_${targetDate.replace(/\//g, '-')}.json`,
    )
    const isStanding = (rec: AutoBookResult['recommendation']): boolean =>
      patternEvents.some(
        (p) =>
          p.day_of_week === target.weekdayName() &&
          isOnWeek(p, target) &&
          clockToAmPm(p.start_time) === rec.start_time &&
          // A row with no event is booked on its level's general event, so its hour alone matches.
          (p.event_id == null ? p.kind !== 'clinic_slot' : parentEventId(policy, p.event_id) === parentEventId(policy, rec.event_id)),
      )
    saveBookingLog(logPath, targetDate, booked, failed, results, isStanding, provenance, {
      source: fixedResult.source,
      skipped: stats.skipped_fixed_events,
      expired: fixedResult.expired.length,
    })

    try {
      await sendAutoBookSummary(
        deps.rest,
        targetDate,
        results.map((r) => ({
          event_name: r.recommendation.event_name,
          level: r.recommendation.level,
          start_time: r.recommendation.start_time,
          end_time: r.recommendation.end_time,
          court_num: r.recommendation.court_num,
          success: r.success,
          error: r.error,
        })),
        provenance,
      )
    } catch (e) {
      log(`Confirmation could not be posted: ${e instanceof Error ? e.message : String(e)}`)
    }

    return { recommendations, stats, messageId: null, booked, failed }
  }

  await maybeSendFixedEventsReminder(deps.rest, policy)
  const messageId = await sendRecommendations(
    deps.rest,
    targetDate,
    recommendations,
    stats,
    opts.dryRun ?? false,
    provenance,
  )
  log(opts.dryRun ? 'Preview posted (dry-run — not saving pending).' : `Recommendations posted (msg=${messageId}).`)

  if (!opts.dryRun) {
    savePendingApproval(deps.pendingPath, targetDate, recommendations, stats, messageId)
    log('Pending approval saved — listener will book on Discord approval.')
  }

  return { recommendations, stats, messageId }
}
