/**
 * Two scheduling rules Ron agreed on 2026-11-16, both in `policy.json`
 * `hard_constraints` and mirrored by `recommender.py`:
 *
 *  - `7_no_noon_start_mon_thu` — no event of any type starts at 12:00 Monday–Thursday.
 *  - `8_morning_crew_window_not_mixed` — Court Reserve holds ONE Morning Crew price per
 *    event ($0 for a session starting Mon–Thu 08:00–11:59, $12 outside it), so a recurring
 *    Open Play series never mixes inside and outside sessions; they are separate events.
 *
 * Window membership is decided by the START time alone: an 11:00 session that runs to 13:00
 * is inside. A rule absent from the policy is off (the fixture policies predate it).
 */
import type { Policy } from './policy'

export interface NoNoonRule {
  enabled?: boolean
  days: string[]
  start_time: string
}
export interface MorningCrewRule {
  enabled?: boolean
  days: string[]
  window_start: string
  window_end: string
}

function rule<T extends { enabled?: boolean }>(policy: Policy, name: string): T | undefined {
  const r = policy.hard_constraints[name] as T | undefined
  return r && r.enabled !== false ? r : undefined
}

/** True when an event on `day` starting at `startTime` ("HH:MM") breaks the no-noon rule. */
export function startsAtForbiddenNoon(policy: Policy, day: string, startTime: string): boolean {
  const r = rule<NoNoonRule>(policy, '7_no_noon_start_mon_thu')
  return !!r && r.days.includes(day) && startTime.slice(0, 5) === r.start_time
}

/** True when a session starting at `startTime` on `day` is inside the Morning Crew free window. */
export function inMorningCrewWindow(policy: Policy, day: string, startTime: string): boolean {
  const r = rule<MorningCrewRule>(policy, '8_morning_crew_window_not_mixed')
  if (!r || !r.days.includes(day)) return false
  const t = startTime.slice(0, 5)
  return t >= r.window_start && t <= r.window_end
}

export interface PatternRow {
  day_of_week?: string
  start_time: string
}

/**
 * Split one recurring pattern's occurrences into the events it must be booked as:
 * `[inside, outside]` with empty groups dropped. One group means the series is fine as is.
 */
export function splitByMorningCrewWindow<T extends PatternRow>(policy: Policy, rows: T[]): T[][] {
  const inside: T[] = []
  const outside: T[] = []
  for (const r of rows) {
    ;(inMorningCrewWindow(policy, r.day_of_week ?? '', r.start_time) ? inside : outside).push(r)
  }
  return [inside, outside].filter((g) => g.length > 0)
}

/**
 * The standing-pattern series (rows sharing an event id, else level, else name) whose
 * occurrences fall both inside and outside the Morning Crew window — each needs splitting
 * into separate events. Reported by name; the pattern itself is never rewritten here.
 */
export function mixedMorningCrewSeries(
  policy: Policy,
  rows: Array<PatternRow & { name: string; event_id?: number; level?: string }>,
): string[] {
  const groups = new Map<string, typeof rows>()
  for (const r of rows) {
    const key = String(r.event_id ?? r.level ?? r.name)
    groups.set(key, [...(groups.get(key) ?? []), r])
  }
  const out: string[] = []
  for (const g of groups.values()) {
    // A series whose family has a morning twin is split at booking time (#155): its
    // in-window sessions go to the twin, so it is no longer a mixed series to report.
    if (hasTwin(policy, g[0])) continue
    if (splitByMorningCrewWindow(policy, g).length > 1) out.push(g[0].name)
  }
  return out
}

/** Does this pattern row's event (its own id, else its level's co-ed open play) have a twin? */
function hasTwin(policy: Policy, r: { event_id?: number; level?: string }): boolean {
  if (r.event_id) return twinFor(policy, r.event_id) !== undefined
  if (!r.level) return false
  for (const t of morningTwins(policy).values()) if (t.level === r.level) return true
  return false
}

// ── Morning twins (#155) ──────────────────────────────────────────────────────
//
// Ron, 2026-12-01, on open play events that mix the window with other sessions: "Split
// them". Each mixed event gets a MORNING TWIN — its own Court Reserve event, Morning Crew
// $0 — and every session whose START is inside constraint 8's window is booked on the twin;
// every other session stays on the parent, which then carries Morning Crew $12.
//
// Two questions, two functions, and every caller uses them rather than its own copy:
//
//  - `routeEventId` (WRITES): which event a NEW session at this day/time is booked on.
//  - `parentEventId` (READS): which family an EXISTING occurrence belongs to. Every count —
//    occurrences per day, the min gap, level saturation, "is this standing session already
//    there?" — is kept on the parent, so a morning session already booked on the parent (the
//    ones members registered on before the split, which stay where they are) still counts,
//    and the twin cannot become a second copy of a session that is already on the calendar.
//
// A twin is declared in `policy.json`: `approved_events[<parent>].morning_event_id` for an
// approved open-play level, and `morning_crew_twins.events[<parent>].morning_event_id` for a
// parent the standing pattern books that is NOT an approved level (Open Play Unleashed —
// adding it to approved_events would widen the !book vocabulary, the waitlist scan and the
// imbalance level map, which is a whitelist change of its own). No twin declared → every
// function here is the identity, which is exactly the behaviour before the split.

export interface MorningTwin {
  parent_id: number
  morning_event_id: number
  /** The twin's Court Reserve name: `<parent name> — Morning`. */
  name: string
  /** The parent's level, when the parent is an approved open-play level. */
  level?: string
  /**
   * Where sessions OUTSIDE the window go, when that is not the parent. For a family that is
   * mostly mornings (Open Play Unleashed: Mon–Thu mornings with members on them, plus Friday
   * 4–7), the parent stays the free one and the few outside sessions go to a $12 event. Then
   * `morning_event_id` is the parent itself. Absent → outside sessions stay on the parent.
   */
  outside_event_id?: number
}

interface TwinCfg {
  name?: string
  level?: string
  morning_event_id?: number | null
  outside_event_id?: number | null
}

/** Every declared twin, keyed by parent id. Empty when none are declared. */
export function morningTwins(policy: Policy): Map<number, MorningTwin> {
  const out = new Map<number, MorningTwin>()
  const add = (parent: string, cfg: TwinCfg | undefined): void => {
    const pid = Number(parent)
    const outside = Number(cfg?.outside_event_id)
    const hasOutside = Number.isFinite(outside) && outside > 0 && outside !== pid
    // An outside event alone means the parent IS the morning side.
    const twin = cfg?.morning_event_id == null && hasOutside ? pid : Number(cfg?.morning_event_id)
    if (!cfg || !Number.isFinite(twin) || twin <= 0 || !Number.isFinite(pid) || pid <= 0) return
    out.set(pid, {
      parent_id: pid,
      morning_event_id: twin,
      name: twin === pid ? (cfg.name ?? `Event ${pid}`) : `${cfg.name ?? `Event ${pid}`} — Morning`,
      ...(cfg.level ? { level: cfg.level } : {}),
      ...(hasOutside ? { outside_event_id: outside } : {}),
    })
  }
  const approved = (policy.approved_events ?? {}) as Record<string, TwinCfg>
  for (const [id, cfg] of Object.entries(approved)) add(id, cfg)
  const extra = ((policy.morning_crew_twins ?? {}) as { events?: Record<string, TwinCfg> }).events ?? {}
  for (const [id, cfg] of Object.entries(extra)) if (!out.has(Number(id))) add(id, cfg)
  return out
}

/** The family an event id belongs to: a twin's parent, otherwise the id itself. */
export function parentEventId(policy: Policy, eventId: number): number {
  for (const t of morningTwins(policy).values()) {
    if (t.morning_event_id === eventId || t.outside_event_id === eventId) return t.parent_id
  }
  return eventId
}

/** The twin for an event's family, if one is declared. */
export function twinFor(policy: Policy, eventId: number): MorningTwin | undefined {
  return morningTwins(policy).get(parentEventId(policy, eventId))
}

/**
 * THE routing rule. A new session of `eventId`'s family starting at `startTime` ("HH:MM")
 * on `day` is booked on the family's morning twin when the start is inside constraint 8's
 * window and a twin is declared; otherwise on the parent. Start time decides: 11:00–13:00
 * is a morning session.
 */
export function routeEventId(policy: Policy, eventId: number, day: string, startTime: string): number {
  const twin = twinFor(policy, eventId)
  if (!twin) return eventId
  return inMorningCrewWindow(policy, day, startTime)
    ? twin.morning_event_id
    : (twin.outside_event_id ?? twin.parent_id)
}

/** `routeEventId` plus the name to book/show it under. `name` is the caller's name for the parent. */
export function routeEvent(
  policy: Policy,
  eventId: number,
  name: string,
  day: string,
  startTime: string,
): { event_id: number; event_name: string } {
  const routed = routeEventId(policy, eventId, day, startTime)
  if (routed === eventId) return { event_id: eventId, event_name: name }
  const twin = twinFor(policy, eventId)!
  if (routed === twin.morning_event_id) return { event_id: routed, event_name: twin.name }
  if (routed === twin.outside_event_id) return { event_id: routed, event_name: name.replace(/ — Morning$/, '') }
  return { event_id: routed, event_name: name.replace(/ — Morning$/, '') }
}
