import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import {
  morningCrewWindowFrom,
  resolveMorningCrewWindow,
  withMorningCrewWindow,
  type MembershipRulesPayload,
} from '../src/membershipRules'
import { inMorningCrewWindow, mixedMorningCrewSeries, routeEventId } from '../src/windowRules'
import { loadPolicy, type FixedEvent } from '../src/policy'
import type { CourtReserveClient } from '../src/cr/client'

const payload = (start = '08:00', end = '12:00', days = [0, 1, 2, 3]): MembershipRulesPayload => ({
  plans: {
    '277170': {
      plan_name: 'Morning Crew',
      price_rules: { open_play: { kind: 'time_window', days, start, end } },
    },
    '165892': { plan_name: 'Hooked', price_rules: {} },
  },
})
const fakeCr = (impl: () => Promise<MembershipRulesPayload>): CourtReserveClient =>
  ({ membershipRules: impl }) as unknown as CourtReserveClient

describe('Morning Crew window from /membership-rules (#158)', () => {
  let dir: string
  beforeEach(() => (dir = mkdtempSync(resolve(tmpdir(), 'membership-rules-'))))
  afterEach(() => rmSync(dir, { recursive: true, force: true }))
  const policy = loadPolicy()

  it('reads the live window (exclusive end becomes the inclusive last start) and caches it', async () => {
    const r = await resolveMorningCrewWindow(fakeCr(async () => payload()), policy, { dir })
    expect(r).toMatchObject({
      source: 'live',
      trusted: true,
      window: { days: ['Monday', 'Tuesday', 'Wednesday', 'Thursday'], window_start: '08:00', window_end: '11:59' },
    })
    expect(r.alert).toBeUndefined()
    expect(existsSync(resolve(dir, 'membership-rules.json'))).toBe(true)
  })

  it('failed read with a cache: uses the cache and alerts', async () => {
    await resolveMorningCrewWindow(fakeCr(async () => payload('09:00', '11:00')), policy, { dir })
    const r = await resolveMorningCrewWindow(
      fakeCr(async () => {
        throw new Error('down')
      }),
      policy,
      { dir },
    )
    expect(r.source).toBe('cache')
    expect(r.trusted).toBe(false)
    expect(r.window?.window_start).toBe('09:00')
    expect(r.alert).toMatch(/cache/)
  })

  it('failed read with no cache: policy seed, untrusted, alerts', async () => {
    const r = await resolveMorningCrewWindow(
      fakeCr(async () => {
        throw new Error('down')
      }),
      policy,
      { dir },
    )
    expect(r.source).toBe('seed')
    expect(r.trusted).toBe(false)
    expect(r.alert).toMatch(/NOT booked/)
    expect(r.window?.window_end).toBe('11:59')
  })

  it('an unreadable payload is a failed read, never "no window"', async () => {
    const r = await resolveMorningCrewWindow(fakeCr(async () => ({ plans: {} })), policy, { dir })
    expect(r.source).toBe('seed')
    expect(() => morningCrewWindowFrom(payload('12:00', '08:00'))).toThrow()
  })

  it('a window changed in the list changes which sessions are inside it', async () => {
    const row = (start_time: string): FixedEvent =>
      ({ name: 'OP', day_of_week: 'Monday', start_time, end_time: '12:00', event_id: 1 }) as FixedEvent
    const rows = [row('08:00'), row('10:00')]
    const before = withMorningCrewWindow(policy, (await resolveMorningCrewWindow(fakeCr(async () => payload()), policy, { dir })).window)
    expect(inMorningCrewWindow(before, 'Monday', '10:00')).toBe(true)
    expect(mixedMorningCrewSeries(before, rows)).toEqual([])
    const after = withMorningCrewWindow(policy, (await resolveMorningCrewWindow(fakeCr(async () => payload('08:00', '09:00')), policy, { dir })).window)
    expect(inMorningCrewWindow(after, 'Monday', '10:00')).toBe(false)
    expect(mixedMorningCrewSeries(after, rows)).toEqual(['OP'])
  })

  it('a window changed in the list changes which event a session is routed to', async () => {
    const INTERMEDIATE = 1931656
    const TWIN = 9_000_001
    const approved = JSON.parse(JSON.stringify(policy.approved_events)) as Record<string, Record<string, unknown>>
    approved[String(INTERMEDIATE)].morning_event_id = TWIN
    const twinned = { ...policy, approved_events: approved }
    const routedUnder = async (p: MembershipRulesPayload) =>
      routeEventId(
        withMorningCrewWindow(twinned, (await resolveMorningCrewWindow(fakeCr(async () => p), twinned, { dir })).window),
        INTERMEDIATE,
        'Monday',
        '10:00',
      )
    expect(await routedUnder(payload())).toBe(TWIN)
    expect(await routedUnder(payload('08:00', '09:00'))).toBe(INTERMEDIATE)
    expect(await routedUnder(payload('08:00', '12:00', [1, 2, 3]))).toBe(INTERMEDIATE)
  })

  it('the Python rollback reads the same cache file', async () => {
    await resolveMorningCrewWindow(fakeCr(async () => payload('09:00', '10:00', [4])), policy, { dir })
    const repo = resolve(__dirname, '..', '..')
    const out = execFileSync(
      'python3',
      [
        '-c',
        'import json,sys;import recommender as r;p=json.load(open("policy.json"));' +
          'print(r.in_morning_crew_window(p,"Friday","09:30"),r.in_morning_crew_window(p,"Monday","09:30"))',
      ],
      { cwd: repo, env: { ...process.env, CR_STATE_DIR: dir } },
    )
      .toString()
      .trim()
    expect(out).toBe('True False')
    expect(JSON.parse(readFileSync(resolve(dir, 'membership-rules.json'), 'utf8')).window.window_end).toBe('09:59')
  })
})
