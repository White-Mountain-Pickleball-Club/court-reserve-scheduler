/**
 * The Morning Crew window, read from courtreserve-api's `GET /membership-rules` (#158).
 *
 * The window used to live only in `policy.json` `hard_constraints.8_morning_crew_window_not_mixed`.
 * The plan's price list is now the source of record — Court Reserve prices a Morning Crew open
 * play $0 inside a Mon–Thu window and $12 outside it, and that window is a row on the plan. It is
 * resolved exactly like the standing pattern (D-0056, `fixedEvents.ts`):
 *
 *  1. **live**  — the HTTP read; on success the window is cached to `state/membership-rules.json`.
 *  2. **cache** — the last-good read, when the service is unreachable. Alerts.
 *  3. **seed**  — `policy.json`'s window, when there is no usable cache. Alerts, and the booking
 *                 run books no series that mixes the window (the caller's call — `trusted` is false):
 *                 a seed is a guess at what Court Reserve prices, and booking from a guess is the
 *                 failure this card exists to prevent.
 *
 * The result is applied as an overlay on the policy (`withMorningCrewWindow`), so `windowRules.ts`
 * and the Python rollback (`recommender.py`, which reads the same cache file) keep one shape.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { CourtReserveClient } from './cr/client'
import type { Policy } from './policy'
import { fixedEventsStateDir } from './fixedEvents'

const RULE = '8_morning_crew_window_not_mixed'
const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']

/** One plan's price list as the service returns it (only the part this reads). */
export interface MembershipRulesPayload {
  plans?: Record<string, { plan_name?: string; price_rules?: Record<string, PriceRule> } | undefined>
}
interface PriceRule {
  kind?: string
  days?: number[]
  start?: string
  end?: string
}

/** The window in `windowRules.ts`'s terms: day names, and an INCLUSIVE last start time. */
export interface MorningCrewWindow {
  days: string[]
  window_start: string
  window_end: string
}

export interface MembershipRulesResult {
  window: MorningCrewWindow | undefined
  source: 'live' | 'cache' | 'seed'
  /** True only for a live read. A cache or seed may not be what Court Reserve prices today. */
  trusted: boolean
  alert?: string
}

interface MembershipRulesCache {
  fetched_at: string
  window: MorningCrewWindow
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/

/** "12:00" (the exclusive end the service carries) → "11:59" (the inclusive end `windowRules` tests). */
function minusOneMinute(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number)
  const t = h * 60 + m - 1
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`
}

/** Pull the Morning Crew open-play window out of the payload; throws when it is not there or unreadable. */
export function morningCrewWindowFrom(payload: MembershipRulesPayload): MorningCrewWindow {
  const plan = Object.values(payload?.plans ?? {}).find((p) => p?.plan_name === 'Morning Crew')
  if (!plan) throw new Error('GET /membership-rules has no Morning Crew plan')
  const r = plan.price_rules?.open_play
  if (!r || r.kind !== 'time_window') {
    throw new Error('GET /membership-rules: Morning Crew open_play is not a time_window rule')
  }
  const days = r.days
  if (
    !Array.isArray(days) ||
    days.length === 0 ||
    !days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6) ||
    typeof r.start !== 'string' ||
    typeof r.end !== 'string' ||
    !HHMM.test(r.start) ||
    !HHMM.test(r.end) ||
    r.end <= r.start
  ) {
    throw new Error(`GET /membership-rules: Morning Crew window unreadable: ${JSON.stringify(r).slice(0, 200)}`)
  }
  return {
    days: days.map((d) => DAY_NAMES[d]),
    window_start: r.start,
    window_end: minusOneMinute(r.end),
  }
}

export function membershipRulesCachePath(dir: string): string {
  return resolve(dir, 'membership-rules.json')
}

function seedWindow(policy: Policy): MorningCrewWindow | undefined {
  const r = policy.hard_constraints?.[RULE] as
    | (Partial<MorningCrewWindow> & { enabled?: boolean })
    | undefined
  if (!r || r.enabled === false || !r.days || !r.window_start || !r.window_end) return undefined
  return { days: r.days, window_start: r.window_start, window_end: r.window_end }
}

export async function resolveMorningCrewWindow(
  cr: CourtReserveClient,
  policy: Policy,
  opts: { dir?: string; log?: (m: string) => void } = {},
): Promise<MembershipRulesResult> {
  const dir = opts.dir ?? fixedEventsStateDir()
  const log = opts.log ?? (() => {})
  const cachePath = membershipRulesCachePath(dir)

  try {
    const window = morningCrewWindowFrom(await cr.membershipRules())
    mkdirSync(dir, { recursive: true })
    const cache: MembershipRulesCache = { fetched_at: new Date().toISOString(), window }
    writeFileSync(cachePath, JSON.stringify(cache, null, 2))
    return { window, source: 'live', trusted: true }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    log(`membership-rules fetch failed: ${message}`)

    if (existsSync(cachePath)) {
      try {
        const cache = JSON.parse(readFileSync(cachePath, 'utf8')) as MembershipRulesCache
        const w = cache?.window
        if (
          w &&
          Array.isArray(w.days) &&
          w.days.length > 0 &&
          w.days.every((d) => DAY_NAMES.includes(d)) &&
          HHMM.test(w.window_start) &&
          HHMM.test(w.window_end)
        ) {
          return {
            window: w,
            source: 'cache',
            trusted: false,
            alert: `membership rules read failed — Morning Crew window taken from cache dated ${cache.fetched_at}`,
          }
        }
        log('membership-rules cache is present but malformed — falling through to the seed')
      } catch (cacheErr) {
        log(
          'membership-rules cache could not be read: ' +
            (cacheErr instanceof Error ? cacheErr.message : String(cacheErr)),
        )
      }
    }

    return {
      window: seedWindow(policy),
      source: 'seed',
      trusted: false,
      alert:
        'membership rules read failed — no cache available, Morning Crew window taken from the ' +
        'policy.json seed; series that mix the window are NOT booked this run',
    }
  }
}

/** The policy with the Morning Crew window replaced by the resolved one. Nothing resolved → unchanged. */
export function withMorningCrewWindow(policy: Policy, window: MorningCrewWindow | undefined): Policy {
  if (!window) return policy
  return {
    ...policy,
    hard_constraints: {
      ...policy.hard_constraints,
      [RULE]: { ...(policy.hard_constraints?.[RULE] as object), enabled: true, ...window },
    },
  } as Policy
}
