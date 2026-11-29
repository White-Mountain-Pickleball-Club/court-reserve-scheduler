import { describe, it, expect } from 'vitest'
import type { ScheduleItem } from '../src/cr/types'
import type { CourtReserveClient } from '../src/cr/client'
import { NaiveDateTime } from '../src/datetime'
import {
  planCheckpoint,
  releaseStreak,
  runContractTime,
  type ContractLedger,
  type ContractMemory,
} from '../src/jobs/contractTime'
import type { CourtsWritten } from '../src/personWins'

/**
 * Ron, 2026-11-22: the 48h / 24h Contract Time court checks. A court is full at 4. 48h: not full →
 * the owner is emailed. 24h: a court that would hold NOBODY is given back; a part-filled court is
 * kept and the email says it is under 4 (Ron: "Keep it"). Three releases in a row → Ron, nothing else.
 */

const EVENT = 2342350
const NOW = NaiveDateTime.fromYMDHM('2026-11-23', '12:00')

describe('planCheckpoint', () => {
  it('48h with 3 of 4 → at-risk email', () => {
    const p = planCheckpoint(40, 3, 1, false)
    expect(p).toMatchObject({ checkpoint: '48h', action: 'notice_at_risk', at_risk: 1 })
  })
  it('48h with 8 of 8 → nothing', () => {
    expect(planCheckpoint(40, 8, 2, false).action).toBe('none')
  })
  it('outside 48h or already started → nothing', () => {
    expect(planCheckpoint(60, 0, 2, false).action).toBe('none')
    expect(planCheckpoint(-1, 0, 2, true).action).toBe('none')
  })
  it('24h with 4 of 8 → one court released', () => {
    expect(planCheckpoint(20, 4, 2, true)).toMatchObject({ action: 'release', released: 1, kept: 1, kept_under_4: 0 })
  })
  it('24h with 5 of 8 → no release, one under-4 email (part-filled court kept)', () => {
    expect(planCheckpoint(20, 5, 2, true)).toMatchObject({ action: 'notice_under_4', released: 0, kept: 2, kept_under_4: 1 })
  })
  it('24h with 0 of 8 → both courts released', () => {
    expect(planCheckpoint(20, 0, 2, true)).toMatchObject({ action: 'release', released: 2, kept: 0 })
  })
  it('a release never leaves more registrants than the new capacity', () => {
    for (let reg = 0; reg <= 12; reg++) {
      const p = planCheckpoint(20, reg, 3, true)
      if (p.kept > 0) expect(reg).toBeLessThanOrEqual(p.kept * 4)
      else expect(reg).toBe(0)
    }
  })
  it('24h release is withheld when the 48h warning was never sent', () => {
    expect(planCheckpoint(20, 4, 2, false).action).toBe('withheld_no_48h')
  })
})

describe('releaseStreak', () => {
  const e = (date: string, released?: number) => ({ event_id: EVENT, date, seen24: true as const, ...(released === undefined ? {} : { w24: { at: '', released, kept: 1, emailed: true } }) })
  it('counts trailing releases and a non-release breaks the run', () => {
    const l: ContractLedger = { 1: e('2026-11-02', 1), 2: e('2026-11-09', 1), 3: e('2026-11-16', 1) }
    expect(releaseStreak(l, EVENT).run).toBe(3)
    l[4] = e('2026-11-23')
    expect(releaseStreak(l, EVENT).run).toBe(0)
  })
})

interface Fake {
  cr: CourtReserveClient
  sent: Array<{ eventId: number; req: Record<string, unknown> }>
  setCourts: Array<Record<string, unknown>>
  cancels: Array<Record<string, unknown>>
  posts: unknown[]
  memory: ContractMemory
  ledger: ContractLedger
  rest: { postEmbed: (p: unknown) => Promise<string | null> }
}

function occ(id: number, startIso: string, courts: number[]): ScheduleItem {
  return {
    Id: id,
    EventId: EVENT,
    EventName: 'Contract Time – Ridgeline',
    StartDateTime: startIso,
    EndDateTime: startIso.replace(/T\d\d/, 'T21'),
    Courts: courts.map((n) => `Pickleball-Court #${n}`).join(', '),
  }
}

function fake(items: ScheduleItem[], registrants: number, owner: Record<string, unknown> = { owner_name: 'Pat Owner', member_id: 9, email: 'p@x.com', status: 'ok' }): Fake {
  const state = { items: [...items] }
  const f = { sent: [] as Fake['sent'], setCourts: [] as Fake['setCourts'], cancels: [] as Fake['cancels'], posts: [] as unknown[] }
  const ledger: ContractLedger = {}
  const cr = {
    schedule: async () => state.items,
    roster: async () => Array.from({ length: registrants }, (_, i) => ({ org_member_id: i, member_name: 'x', email: null, has_email: false })),
    contractOwner: async () => owner,
    sendContractOwnerNotice: async (eventId: number, req: Record<string, unknown>) => {
      f.sent.push({ eventId, req })
      return {}
    },
    setCourts: async (req: { res_id: string; court_ids: string[] }) => {
      f.setCourts.push(req)
      // 52349.. are courts 1..4
      const nums = req.court_ids.map((c) => Number(c) - 52348)
      state.items = state.items.map((i) => (String(i.Id) === req.res_id ? { ...i, Courts: nums.map((n) => `Pickleball-Court #${n}`).join(', ') } : i))
      return { success: true }
    },
    cancel: async (req: { res_id: string }) => {
      f.cancels.push(req)
      state.items = state.items.filter((i) => String(i.Id) !== req.res_id)
      return { success: true }
    },
    registrations: async () => [],
    contractTimeRecords: async () => [],
  } as unknown as CourtReserveClient
  return {
    cr,
    ...f,
    memory: { load: () => ledger, save: () => {} },
    ledger,
    rest: { postEmbed: async (p: unknown) => (f.posts.push(p), 'id') },
  }
}

const run = (f: Fake, live = true) =>
  runContractTime(f.cr, { live, rest: f.rest as never, memory: f.memory, log: () => {}, now: NOW })

describe('runContractTime', () => {
  const in40h = '2026-11-25T04:00:00' // 40h after NOW → 48h window
  const in20h = '2026-11-24T08:00:00' // 20h after NOW → 24h window

  it('48h with 3 of 4 → one at-risk email; a re-run sends none', async () => {
    const f = fake([occ(1, in40h, [1])], 3)
    await run(f)
    expect(f.sent).toHaveLength(1)
    expect(f.sent[0].req).toMatchObject({ checkpoint: '48h', players_signed_up: 3, courts: 1, courts_at_risk: 1 })
    await run(f)
    expect(f.sent).toHaveLength(1)
  })

  it('a held event (half of a mixed Contract Time) is listed but never emailed or released', async () => {
    const f = fake([occ(1, in20h, [1, 2])], 0)
    f.ledger['1'] = { event_id: EVENT, date: '2026-11-24', n48: { at: 'x' } }
    const r = await runContractTime(f.cr, { live: true, rest: f.rest as never, memory: f.memory, log: () => {}, now: NOW, held: new Set([EVENT]) })
    expect(f.cancels).toHaveLength(0)
    expect(f.setCourts).toHaveLength(0)
    expect(f.sent).toHaveLength(0)
    expect(r.rows[0].outcome).toMatch(/^HELD/)
    expect(r.failures).toBe(0)
  })

  it('48h with 8 of 8 → no email', async () => {
    const f = fake([occ(1, in40h, [1, 2])], 8)
    await run(f)
    expect(f.sent).toHaveLength(0)
  })

  it('24h with 4 of 8 → one court released and a release email', async () => {
    const f = fake([occ(1, in20h, [1, 2])], 4)
    f.ledger['1'] = { event_id: EVENT, date: '2026-11-24', n48: { at: 'x' } }
    const r = await run(f)
    expect(f.setCourts).toEqual([{ res_id: '1', court_ids: ['52349'], max_people: 4, event_id: String(EVENT) }])
    expect(f.sent).toHaveLength(1)
    expect(f.sent[0].req).toMatchObject({ checkpoint: '24h', courts_released: 1 })
    expect(r.failures).toBe(0)
  })

  it('24h with 5 of 8 → no release, one under-4 email', async () => {
    const f = fake([occ(1, in20h, [1, 2])], 5)
    await run(f)
    expect(f.setCourts).toHaveLength(0)
    expect(f.sent).toHaveLength(1)
    expect(f.sent[0].req).toMatchObject({ courts_released: 0, courts_kept_under_4: 1 })
  })

  it('24h with 0 of 8 → every court given back (the occurrence is cancelled) and one email', async () => {
    const f = fake([occ(1, in20h, [1, 2])], 0)
    f.ledger['1'] = { event_id: EVENT, date: '2026-11-24', n48: { at: 'x' } }
    await run(f)
    expect(f.cancels).toHaveLength(1)
    expect(f.sent[0].req).toMatchObject({ courts_released: 2 })
  })

  it('a notice that fails after a full cancel is still sent on the next run', async () => {
    const f = fake([occ(1, in20h, [1, 2])], 0)
    f.ledger['1'] = { event_id: EVENT, date: '2026-11-24', n48: { at: 'x' } }
    const send = f.cr.sendContractOwnerNotice.bind(f.cr)
    let fail = true
    ;(f.cr as unknown as Record<string, unknown>).sendContractOwnerNotice = async (id: number, req: Record<string, unknown>) => {
      if (fail) throw new Error('mail down')
      return send(id, req as never)
    }
    const r1 = await run(f)
    expect(f.cancels).toHaveLength(1)
    expect(f.sent).toHaveLength(0)
    expect(r1.failures).toBeGreaterThan(0)
    fail = false
    await run(f)
    expect(f.sent).toHaveLength(1)
    expect(f.sent[0].req).toMatchObject({ checkpoint: '24h', courts_released: 2, courts: 2, players_signed_up: 0 })
    await run(f)
    expect(f.sent).toHaveLength(1)
  })

  it('24h release is withheld, and Ron told once, when no 48h warning went out', async () => {
    const f = fake([occ(1, in20h, [1, 2])], 4)
    await run(f)
    await run(f)
    expect(f.setCourts).toHaveLength(0)
    expect(f.sent).toHaveLength(0)
    expect(f.posts).toHaveLength(1)
  })

  it('an empty or ambiguous owner → an alert, no email, no release', async () => {
    for (const status of ['empty', 'ambiguous']) {
      const f = fake([occ(1, in20h, [1, 2])], 4, { owner_name: 'Pat', status })
      f.ledger['1'] = { event_id: EVENT, date: '2026-11-24', n48: { at: 'x' } }
      await run(f)
      expect(f.sent).toHaveLength(0)
      expect(f.setCourts).toHaveLength(0)
      expect(f.posts).toHaveLength(1)
    }
  })

  it('an unreadable roster does nothing and counts as a failure', async () => {
    const f = fake([occ(1, in20h, [1, 2])], 0)
    ;(f.cr as unknown as { roster: () => Promise<never> }).roster = async () => {
      throw new Error('boom')
    }
    const r = await run(f)
    expect(r.failures).toBe(1)
    expect(f.cancels).toHaveLength(0)
    expect(f.sent).toHaveLength(0)
  })

  it('dry run lists but neither emails nor releases', async () => {
    const f = fake([occ(1, in20h, [1, 2])], 4)
    f.ledger['1'] = { event_id: EVENT, date: '2026-11-24', n48: { at: 'x' } }
    const r = await run(f, false)
    expect(r.rows).toHaveLength(1)
    expect(r.rows[0].outcome).toContain('give back 1')
    expect(f.sent).toHaveLength(0)
    expect(f.setCourts).toHaveLength(0)
    expect(f.posts).toHaveLength(0)
  })

  it('three consecutive releases → one card to Ron', async () => {
    const f = fake([occ(9, in20h, [1, 2])], 4)
    const done = (d: string) => ({ event_id: EVENT, date: d, n48: { at: 'x' }, seen24: true as const, w24: { at: 'x', released: 1, kept: 1, emailed: true } })
    f.ledger['5'] = done('2026-11-10')
    f.ledger['6'] = done('2026-11-17')
    f.ledger['9'] = { event_id: EVENT, date: '2026-11-24', n48: { at: 'x' } }
    const r = await run(f)
    expect(r.streakAlerts).toHaveLength(1)
    expect(f.posts).toHaveLength(1)
    await run(f)
    expect(f.posts).toHaveLength(1)
  })
})

describe('a release leaves courts a person changed after it (D-0354 rule 3)', () => {
  const in20h = '2026-11-24T08:00:00'
  const withMemory = (f: Fake, written: CourtsWritten) =>
    runContractTime(f.cr, {
      live: true,
      rest: f.rest as never,
      memory: f.memory,
      log: () => {},
      now: NOW,
      courtsWritten: { load: () => written, save: () => {} },
    })

  it('records the courts it kept when it releases', async () => {
    const f = fake([occ(1, in20h, [1, 2])], 4)
    f.ledger['1'] = { event_id: EVENT, date: '2026-11-24', n48: { at: 'x' } }
    const written: CourtsWritten = {}
    await withMemory(f, written)
    expect(f.setCourts).toHaveLength(1)
    expect(written['contract-time|1'].courts).toBe('1')
  })

  it('gives nothing more back when the courts are not what its last release left', async () => {
    const f = fake([occ(1, in20h, [1, 2])], 4)
    f.ledger['1'] = { event_id: EVENT, date: '2026-11-24', n48: { at: 'x' } }
    const written: CourtsWritten = { 'contract-time|1': { date: '2026-11-24', courts: '1' } }
    const r = await withMemory(f, written)
    expect(f.setCourts).toHaveLength(0)
    expect(f.cancels).toHaveLength(0)
    expect(r.rows[0].outcome).toMatch(/SKIPPED/)
  })
})

// ── Mixed contracts: one contract, two events (D-0352, #147) ──────────────────

describe('a mixed Contract Time is judged as one contract', () => {
  const MEN = 2342350
  const WOMEN = 2342355
  const in40h = '2026-11-25T04:00:00'
  const in20h = '2026-11-24T08:00:00'
  const record = { id: 7, courts: 3, cr_event_id: MEN, mixed: true, mens_event_id: MEN, womens_event_id: WOMEN, odd_court_half: 'women' }

  function half(id: number, eventId: number, startIso: string, courts: number[]): ScheduleItem {
    return { ...occ(id, startIso, courts), EventId: eventId, EventName: eventId === MEN ? 'Contract Time Men' : 'Contract Time Women' }
  }

  function mixedFake(opts: { items: ScheduleItem[]; men: number; women: number; records?: unknown[]; limitRefuses?: boolean }) {
    const state = { items: [...opts.items] }
    const log = { notices: [] as Array<{ id: string; req: any }>, single: [] as unknown[], limits: [] as any[], setCourts: [] as any[], cancels: [] as any[], posts: [] as unknown[] }
    const ledger: ContractLedger = {}
    const cr = {
      schedule: async () => state.items,
      contractTimeRecords: async () => opts.records ?? [record],
      roster: async (eventId: number) => Array.from({ length: eventId === MEN ? opts.men : opts.women }, (_, i) => ({ org_member_id: i })),
      contractOwner: async () => ({ owner_name: 'Bill Stride', member_id: 9, email: 'b@x.com', status: 'ok' }),
      sendContractOwnerNotice: async (...a: unknown[]) => (log.single.push(a), {}),
      sendMixedContractNotice: async (id: string, req: unknown) => (log.notices.push({ id, req }), {}),
      changeHalvesLimit: async (req: any) => {
        log.limits.push(req)
        if (opts.limitRefuses) throw new Error('courtreserve-api POST /contract-time/halves/limit -> 409 limit_below_registered')
        return { halves: { men: { from: 6, to: 6 - 2 * req.released_courts }, women: { from: 6, to: 6 - 2 * req.released_courts } } }
      },
      setCourts: async (req: any) => {
        log.setCourts.push(req)
        const nums = req.court_ids.map((c: string) => Number(c) - 52348)
        state.items = state.items.map((i) => (String(i.Id) === req.res_id ? { ...i, Courts: nums.map((n: number) => `Pickleball-Court #${n}`).join(', ') } : i))
        return { success: true }
      },
      cancel: async (req: any) => {
        log.cancels.push(req)
        state.items = state.items.filter((i) => String(i.Id) !== req.res_id)
        return { success: true }
      },
      registrations: async () => [],
    } as unknown as CourtReserveClient
    const rest = { postEmbed: async (p: unknown) => (log.posts.push(p), 'id') }
    const memory: ContractMemory = { load: () => ledger, save: () => {} }
    const go = (live = true) => runContractTime(cr, { live, rest: rest as never, memory, log: () => {}, now: NOW })
    return { log, ledger, go }
  }

  const bothHalves = (iso: string, men = [1], women = [2, 3]) => [half(1, MEN, iso, men), half(2, WOMEN, iso, women)]

  it('pairs the two halves from the record into ONE row with the contract total of 3 courts', async () => {
    const f = mixedFake({ items: bothHalves(in40h), men: 2, women: 6 })
    const r = await f.go(false)
    expect(r.rows).toHaveLength(1)
    expect(r.rows[0]).toMatchObject({ contract_id: '7', courts: 3, registrants: 8 })
  })

  it('6 women + 2 men on 3 courts: 2 full, 1 at risk, and ONE notice for the contract at 48h', async () => {
    const f = mixedFake({ items: bothHalves(in40h), men: 2, women: 6 })
    await f.go()
    expect(f.log.single).toHaveLength(0)
    expect(f.log.notices).toHaveLength(1)
    expect(f.log.notices[0].id).toBe('7')
    const halves = f.log.notices[0].req.halves as Array<Record<string, number>>
    expect(halves.map((h) => h.event_id)).toEqual([MEN, WOMEN])
    expect(halves.reduce((a, h) => a + h.players_signed_up, 0)).toBe(8)
    expect(halves.reduce((a, h) => a + h.courts, 0)).toBe(3)
    expect(halves.reduce((a, h) => a + h.courts_at_risk, 0)).toBe(1)
    await f.go()
    expect(f.log.notices).toHaveLength(1)
  })

  it('6 women + 2 men on 3 courts at 24h: no release, because the women would exceed the new limit', async () => {
    const f = mixedFake({ items: bothHalves(in20h), men: 2, women: 6 })
    f.ledger['1'] = { event_id: MEN, date: '2026-11-24', n48: { at: 'x' } }
    const r = await f.go()
    expect(f.log.limits).toHaveLength(0)
    expect(f.log.setCourts).toHaveLength(0)
    expect(f.log.cancels).toHaveLength(0)
    expect(r.rows[0].plan?.released).toBe(0)
    expect(r.rows[0].outcome).toMatch(/release withheld/)
  })

  it('4 + 4 on 3 courts at 24h: gives one court back, lowers BOTH limits by 2, then ONE notice', async () => {
    const f = mixedFake({ items: bothHalves(in20h), men: 4, women: 4 })
    f.ledger['1'] = { event_id: MEN, date: '2026-11-24', n48: { at: 'x' } }
    const r = await f.go()
    expect(r.failures).toBe(0)
    expect(f.log.limits).toEqual([{ date: '11/24/2026', men: { event_id: MEN, occurrence_id: 1 }, women: { event_id: WOMEN, occurrence_id: 2 }, released_courts: 1 }])
    // the women's half held 2 and 3, the men's held 1: the highest court that leaves each half a court goes
    expect(f.log.setCourts).toEqual([{ res_id: '2', court_ids: ['52350'], max_people: 4, event_id: String(WOMEN) }])
    expect(f.log.notices).toHaveLength(1)
    const halves = f.log.notices[0].req.halves as Array<Record<string, number>>
    expect(halves.reduce((a, h) => a + h.courts_released, 0)).toBe(1)
  })

  it('a refused limit change releases nothing and sends nothing', async () => {
    const f = mixedFake({ items: bothHalves(in20h), men: 4, women: 4, limitRefuses: true })
    f.ledger['1'] = { event_id: MEN, date: '2026-11-24', n48: { at: 'x' } }
    const r = await f.go()
    expect(r.failures).toBe(1)
    expect(f.log.setCourts).toHaveLength(0)
    expect(f.log.cancels).toHaveLength(0)
    expect(f.log.notices).toHaveLength(0)
  })

  it('0 + 0 at 24h gives every court back: both halves are cancelled, one notice', async () => {
    const f = mixedFake({ items: bothHalves(in20h), men: 0, women: 0 })
    f.ledger['1'] = { event_id: MEN, date: '2026-11-24', n48: { at: 'x' } }
    await f.go()
    expect(f.log.cancels).toHaveLength(2)
    expect(f.log.limits).toHaveLength(0)
    expect(f.log.notices).toHaveLength(1)
  })

  it('a record without the mixed field (older service) is skipped and Ron is told once', async () => {
    const f = mixedFake({ items: bothHalves(in20h), men: 0, women: 0, records: [{ id: 7, courts: 3, cr_event_id: MEN }] })
    const r = await f.go()
    expect(r.rows[0].outcome).toMatch(/^SKIPPED/)
    expect(f.log.cancels).toHaveLength(0)
    expect(f.log.notices).toHaveLength(0)
    expect(f.log.posts).toHaveLength(2) // one per half, each once
    await f.go()
    expect(f.log.posts).toHaveLength(2)
  })

  it('a mixed half whose other half has no occurrence is skipped', async () => {
    const f = mixedFake({ items: [half(1, MEN, in20h, [1])], men: 0, women: 0 })
    const r = await f.go()
    expect(r.rows[0].outcome).toMatch(/^SKIPPED.*other half/)
    expect(f.log.cancels).toHaveLength(0)
    expect(f.log.notices).toHaveLength(0)
  })

  it('the record and the calendar disagreeing on the court count is skipped', async () => {
    const f = mixedFake({ items: bothHalves(in20h, [1], [2]), men: 0, women: 0 })
    const r = await f.go()
    expect(r.rows[0].outcome).toMatch(/^SKIPPED/)
    expect(f.log.cancels).toHaveLength(0)
  })

  it('a pair is never paired by name: with no mixed record the halves are two ordinary contracts', async () => {
    const f = mixedFake({ items: bothHalves(in40h), men: 0, women: 0, records: [] })
    const r = await f.go(false)
    expect(r.rows).toHaveLength(2)
  })

  it('an unreadable contract record stops the run rather than judging halves alone', async () => {
    const f = mixedFake({ items: bothHalves(in40h), men: 0, women: 0 })
    const cr = { schedule: async () => bothHalves(in40h), contractTimeRecords: async () => { throw new Error('503') } } as unknown as CourtReserveClient
    await expect(runContractTime(cr, { live: true, rest: null, memory: { load: () => ({}), save: () => {} }, log: () => {}, now: NOW })).rejects.toThrow(/contract records/)
    expect(f.log.cancels).toHaveLength(0)
  })

  it('three releases in a row for ONE contract is one streak, counted on the contract', () => {
    const l: ContractLedger = {}
    for (const [i, d] of ['2026-11-03', '2026-11-10', '2026-11-17'].entries()) {
      l[String(i + 1)] = { event_id: MEN, contract_id: '7', date: d, seen24: true, w24: { at: 'x', released: 1, kept: 2, emailed: true } }
    }
    expect(releaseStreak(l, MEN).run).toBe(3)
  })
})
