import type { SessionPriorityPayload } from '../priority'
import type {
  ScheduleItem,
  BookRequest,
  MoveRequest,
  MoveRegistrantRequest,
  CancelRequest,
  SetCourtsRequest,
  FixCourtRequest,
  WaitlistOccurrence,
  CheckinCandidate,
  RegistrationOccurrence,
  CheckinResult,
  RosterEntry,
  StandingLedgerPayload,
  RecordStandingBookingRequest,
  ContractOwner,
  ContractOwnerNoticeRequest,
  ContractOwnerNoticeResult,
  ContractTimeRecord,
  MixedContractNoticeRequest,
  HalvesLimitRequest,
  HalvesLimitResult,
} from './types'
import type { FixedEvent } from '../policy'
import type { MembershipRulesPayload } from '../membershipRules'

/**
 * HTTP client for the `courtreserve-api` service — the fleet's single Court Reserve
 * boundary. There is **no Playwright/browser here**: all CR access happens in one
 * process (the service on the Mac mini), so this repo is immune to the browser /
 * Playwright version drift that used to break the Python scheduler.
 *
 * Methods mirror the service endpoints (see courtreserve-api `service.py`).
 */
export class CourtReserveClient {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly timeoutMs = 180_000, // a live CR call drives a browser server-side
  ) {}

  /** Deduplicated schedule for a date range. Dates are M/D/YYYY (no leading zeros). */
  async schedule(start: string, end: string): Promise<ScheduleItem[]> {
    const q = new URLSearchParams({ start, end })
    const data = await this.request<{ items: ScheduleItem[] }>('GET', `/schedule?${q}`)
    return data.items
  }

  /** The standing weekly pattern (D-0056) — Postgres-backed, written by the mini on a
   *  dashboard confirm; read here over HTTP rather than from policy.json directly.
   *
   *  The service wraps the rows in `items`, like every other list endpoint here
   *  (`schedule()` above, `waitlists()` below) — see courtreserve-api
   *  `queries.fixed_events`. This used to read `data.events`, which is a key the
   *  endpoint has never sent: the read "succeeded" with `undefined`, Pass 0 then
   *  iterated an empty pattern, and NOTHING alerted — the whole standing weekly
   *  schedule silently stopped being booked. So a payload without an `items`
   *  array is a FAILED read and throws, which routes `resolveFixedEvents` to its
   *  cache and fires the Discord alert instead of booking nothing in silence. */
  async fixedEvents(): Promise<FixedEvent[]> {
    const data = await this.request<{ items?: FixedEvent[] }>('GET', '/fixed-events')
    const items = data?.items
    if (!Array.isArray(items)) {
      throw new Error(
        'courtreserve-api GET /fixed-events -> no `items` array in the payload: ' +
          `${JSON.stringify(data ?? null).slice(0, 200)}`,
      )
    }
    return items
  }

  /** How weekly sessions rank for courts (daemon D-0416). A payload of any other shape throws. */
  async sessionPriority(): Promise<SessionPriorityPayload> {
    const data = await this.request<SessionPriorityPayload>('GET', '/session-priority')
    if (
      typeof data?.enabled !== 'boolean' ||
      !Number.isInteger(data.lead_days) ||
      !Array.isArray(data.events) ||
      !Array.isArray(data.weeks)
    ) {
      throw new Error(`courtreserve-api GET /session-priority -> unexpected payload: ${JSON.stringify(data ?? null).slice(0, 200)}`)
    }
    return data
  }

  /** The plans' price lists (`GET /membership-rules`). The caller picks out what it needs
   *  (`membershipRules.ts` reads the Morning Crew window); a payload with no `plans` object is a
   *  FAILED read and throws, so a quiet empty answer never reads as "no window". */
  async membershipRules(): Promise<MembershipRulesPayload> {
    const data = await this.request<MembershipRulesPayload>('GET', '/membership-rules')
    if (!data || typeof data.plans !== 'object' || data.plans === null) {
      throw new Error(
        `courtreserve-api GET /membership-rules -> no \`plans\` object: ${JSON.stringify(data ?? null).slice(0, 200)}`,
      )
    }
    return data
  }

  /** What the booking robot recorded for the standing pattern in `[from, to]` (YYYY-MM-DD),
   *  plus `ledger_started_on` — the sweep's fail-closed cutoff (courtreserve-api #714). A payload
   *  without an `items` array is a FAILED read and throws: an unreadable ledger must never look
   *  like an empty one, because an empty one means "nothing was ever booked". */
  async standingLedger(from: string, to: string): Promise<StandingLedgerPayload> {
    const q = new URLSearchParams({ from, to })
    const data = await this.request<StandingLedgerPayload>('GET', `/standing-bookings/ledger?${q}`)
    if (!Array.isArray(data?.items)) {
      throw new Error(
        `courtreserve-api GET /standing-bookings/ledger -> no \`items\` array: ${JSON.stringify(data ?? null).slice(0, 200)}`,
      )
    }
    return data
  }

  /** Record one booking the robot made for a standing pattern. Idempotent on the service side. */
  recordStandingBooking(req: RecordStandingBookingRequest): Promise<unknown> {
    return this.request('POST', '/standing-bookings/ledger', req)
  }

  /** Full occurrences with a waitlist in the next `days` days, for the given events. */
  async waitlists(eventIds: number[], days: number): Promise<WaitlistOccurrence[]> {
    const q = new URLSearchParams({ event_ids: eventIds.join(','), days: String(days) })
    const data = await this.request<{ items: WaitlistOccurrence[] }>('GET', `/waitlists?${q}`)
    return data.items
  }

  /**
   * Every in-window occurrence of the given events, with its live cap
   * (`registered / max_people / open_slots / waitlist`) and its courts.
   *
   * One Court Reserve page load PER EVENT, so a 29-event sweep runs for minutes
   * and holds the service's browser lock the whole time — hence the explicit,
   * much larger timeout than the client default. The service's window is
   * `(today, today + days]`: today itself is excluded, which is correct for a
   * heal (an occurrence starting in an hour is not something to rewrite).
   */
  async registrations(
    eventIds: number[],
    days: number,
    timeoutMs = 900_000,
  ): Promise<RegistrationOccurrence[]> {
    const q = new URLSearchParams({ event_ids: eventIds.join(','), days: String(days) })
    const data = await this.request<{ items?: RegistrationOccurrence[] }>(
      'GET',
      `/events/registrations?${q}`,
      undefined,
      timeoutMs,
    )
    const items = data?.items
    if (!Array.isArray(items)) {
      throw new Error(
        'courtreserve-api GET /events/registrations -> no `items` array: ' +
          `${JSON.stringify(data ?? null).slice(0, 200)}`,
      )
    }
    return items
  }

  /** Past occurrences with registrants that may need check-in (read-only). */
  async checkinScan(eventIds: number[], daysBack: number): Promise<CheckinCandidate[]> {
    const q = new URLSearchParams({ event_ids: eventIds.join(','), days_back: String(daysBack) })
    const data = await this.request<{ items: CheckinCandidate[] }>('GET', `/checkin/scan?${q}`)
    return data.items
  }

  /** Check in every not-yet-checked-in registrant for one occurrence (mutating). */
  checkin(eventId: number, resId: string): Promise<CheckinResult> {
    return this.request<CheckinResult>('POST', '/checkin', {
      event_id: String(eventId),
      res_id: String(resId),
    })
  }

  /**
   * Who is registered on one occurrence. `start`/`end` are M/D/YYYY and must
   * bracket the occurrence's own date — the service resolves the roster through
   * the same report read `courtreserve.play` is built from, and answers 400 if
   * the occurrence turns out to belong to a different event.
   *
   * This read names people and carries their emails, so it stays on the service
   * side of the line: nothing here logs a roster, and only the member ids are
   * used (to move them). Never cached, never indexed — a roster is live state.
   */
  async roster(
    eventId: number,
    occurrenceId: number,
    start: string,
    end: string,
  ): Promise<RosterEntry[]> {
    const q = new URLSearchParams({
      occurrence_id: String(occurrenceId),
      start,
      end,
    })
    const data = await this.request<{ items?: RosterEntry[] }>(
      'GET',
      `/events/${eventId}/roster?${q}`,
    )
    const items = data?.items
    if (!Array.isArray(items)) {
      throw new Error(
        `courtreserve-api GET /events/${eventId}/roster -> no \`items\` array: ` +
          `${JSON.stringify(data ?? null).slice(0, 200)}`,
      )
    }
    return items
  }

  /**
   * Who owns a Contract Time event: the "Contract Time Owner" field read off its edit page and
   * resolved to ONE member (courtreserve-api #920). Read-only; the service keeps it off its MCP
   * surface because it returns an email. Anything but `status: 'ok'` means no recipient.
   */
  async contractOwner(eventId: number): Promise<ContractOwner> {
    const data = await this.request<ContractOwner>('GET', `/events/${eventId}/contract-owner`)
    if (!data || typeof data !== 'object') {
      throw new Error(`courtreserve-api GET /events/${eventId}/contract-owner -> empty payload`)
    }
    return data
  }

  /** Email the Contract Time owner. Idempotent per (event, date, checkpoint) on the service side. */
  sendContractOwnerNotice(eventId: number, req: ContractOwnerNoticeRequest): Promise<ContractOwnerNoticeResult> {
    return this.request<ContractOwnerNoticeResult>('POST', `/events/${eventId}/contract-owner/notice`, req)
  }

  /**
   * The accepted Contract Time records, which say which two events are halves of ONE mixed contract
   * (courtreserve-api #1040). Read-only. Pairing never comes from event names.
   */
  async contractTimeRecords(): Promise<ContractTimeRecord[]> {
    const data = await this.request<{ items?: ContractTimeRecord[] }>('GET', '/contract-time?active=true')
    if (!Array.isArray(data?.items)) {
      throw new Error(`courtreserve-api GET /contract-time -> no \`items\` array: ${JSON.stringify(data ?? null).slice(0, 200)}`)
    }
    return data.items
  }

  /** One email for a whole mixed contract; idempotent per (contract, date, checkpoint) on the service. */
  sendMixedContractNotice(contractId: string, req: MixedContractNoticeRequest): Promise<ContractOwnerNoticeResult> {
    return this.request<ContractOwnerNoticeResult>('POST', `/contract-time/${encodeURIComponent(contractId)}/owner-notice`, req)
  }

  /** Lower both halves' caps by 2 per released court — both or neither (409 names the refusal). */
  changeHalvesLimit(req: HalvesLimitRequest): Promise<HalvesLimitResult> {
    return this.request<HalvesLimitResult>('POST', '/contract-time/halves/limit', req)
  }

  /** Move one member between two occurrences of one event. See MoveRegistrantRequest. */
  moveRegistrant(req: MoveRegistrantRequest): Promise<unknown> {
    return this.request('POST', '/events/registrations/move', req)
  }

  book(req: BookRequest): Promise<unknown> {
    return this.request('POST', '/book', req)
  }
  move(req: MoveRequest): Promise<unknown> {
    return this.request('POST', '/move', req)
  }
  cancel(req: CancelRequest): Promise<unknown> {
    return this.request('POST', '/cancel', req)
  }
  setCourts(req: SetCourtsRequest): Promise<unknown> {
    return this.request('POST', '/events/courts', req)
  }
  fixCourt(req: FixCourtRequest): Promise<unknown> {
    return this.request('POST', '/events/fix-court', req)
  }

  async health(): Promise<boolean> {
    try {
      await this.request('GET', '/health')
      return true
    } catch {
      return false
    }
  }

  private async request<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs: number = this.timeoutMs,
  ): Promise<T> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        method,
        signal: controller.signal,
        headers: {
          'X-API-Key': this.apiKey,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      })
      const text = await res.text()
      if (!res.ok) {
        throw new Error(`courtreserve-api ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`)
      }
      return (text ? JSON.parse(text) : undefined) as T
    } finally {
      clearTimeout(timer)
    }
  }
}
