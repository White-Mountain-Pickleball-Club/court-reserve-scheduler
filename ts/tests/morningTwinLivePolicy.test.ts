import { describe, it, expect } from 'vitest'
import { loadPolicy, type FixedEvent } from '../src/policy'
import { recommend } from '../src/recommender'
import { routeEvent, routeEventId } from '../src/windowRules'
import { routeBookParams } from '../src/discord/listener'

/**
 * #165 — the REAL policy.json (no fixture twin ids): a Mon–Thu start inside the Morning Crew
 * window books on the level's free Morning twin, on every path that books a session.
 *   Wed Dec 16 2026, 11:00, Advanced Intermediate 1672774 → twin 2441177
 *   Thu Dec 24 2026, 11:00, Intermediate          1931656 → twin 2441172
 * The Python rollback engine does not route (documented in CLAUDE.md) and is not covered here.
 */
const CASES = [
  { parent: 1672774, twin: 2441177, level: 'Advanced Intermediate', name: 'Co-ed Advanced Intermediate Open Play', day: 'Wednesday', date: '12/16/2026' },
  { parent: 1931656, twin: 2441172, level: 'Intermediate', name: 'Co-ed Intermediate Open Play', day: 'Thursday', date: '12/24/2026' },
]

describe.each(CASES)('$day $date 11:00 $level (real policy)', (c) => {
  const policy = loadPolicy()

  it('routeEventId / routeEvent send it to the twin; 13:00 stays on the parent', () => {
    expect(routeEventId(policy, c.parent, c.day, '11:00')).toBe(c.twin)
    expect(routeEvent(policy, c.parent, c.name, c.day, '11:00').event_id).toBe(c.twin)
    expect(routeEventId(policy, c.parent, c.day, '13:00')).toBe(c.parent)
  })

  it('!book books it on the twin', () => {
    const r = routeBookParams(policy, {
      event_id: c.parent, event_name: c.name, date: c.date, start_time: '11:00 AM', end_time: '', error: null,
    } as never)
    expect(r.event_id).toBe(c.twin)
  })

  it('the daily recommender books a standing 11:00 row on the twin', () => {
    const row: FixedEvent = {
      name: c.name, day_of_week: c.day, start_time: '11:00', end_time: '13:00', courts: 1, level: c.level,
    }
    const p = { ...policy, fixed_events: { events: [row] } }
    const { recommendations } = recommend([], c.date, p, { popularity: new Map() })
    const at11 = recommendations.filter((r) => r.level === c.level && r.start.formatHm() === '11:00')
    expect(at11.length).toBeGreaterThan(0)
    for (const r of at11) expect(r.event_id).toBe(c.twin)
  })
})
