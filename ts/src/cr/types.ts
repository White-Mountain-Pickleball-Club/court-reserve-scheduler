/**
 * Court Reserve payload shapes as exposed by the `courtreserve-api` service.
 * CR's report data is loosely typed, so `ScheduleItem` is intentionally open.
 */
export interface ScheduleItem {
  Id?: number
  EventId?: number
  StartDateTime?: string
  EndDateTime?: string
  Courts?: string
  EventName?: string
  [key: string]: unknown
}

/** One full occurrence with a waitlist, from GET /waitlists. */
export interface WaitlistOccurrence {
  res_id: string
  event_id: number
  date: string // ISO "YYYY-MM-DD"
  date_text: string
  time_text: string
  courts_text: string
  registered: number
  max_people: number
  waitlist: number
}

/**
 * One occurrence's capacity, from `GET /events/registrations`.
 *
 * The `/schedule` feed does NOT carry MaxPeople — it has `MembersCount` and
 * nothing else about capacity — so this is the only read that can say what cap
 * an occurrence is actually carrying. Same occurrences-grid scan the waitlist
 * read uses, unfiltered: every in-window occurrence rather than only the full
 * ones with somebody waiting.
 */
export interface RegistrationOccurrence {
  res_id: string
  event_id: number
  /** ISO `YYYY-MM-DD`. */
  date: string
  date_text: string
  time_text: string
  courts_text: string
  registered: number
  max_people: number
  open_slots: number
  waitlist: number
  is_full: boolean
  status: string
}

/** A past occurrence with registrants (from GET /checkin/scan). */
export interface CheckinCandidate {
  res_id: string
  event_id: number
  date: string // ISO "YYYY-MM-DD"
  date_text: string
  registrations: string
}

/** Result of POST /checkin for one occurrence. */
export interface CheckinResult {
  success: boolean
  checked_in: number
  total: number
  names: string[]
  error: string | null
}

/** One registered participant on an occurrence, from GET /events/{id}/roster. */
export interface RosterEntry {
  org_member_id: number
  member_name: string
  email: string | null
  has_email: boolean
}

/**
 * Move ONE member between two occurrences of the SAME event
 * (courtreserve-api `POST /events/registrations/move`).
 *
 * The service registers the destination and verifies it BEFORE withdrawing the
 * source, so a half-finished move leaves the member on both rosters — visible,
 * one click to undo — rather than on neither, and answers 409 naming which half
 * landed. It also reads what the member paid off the source row rather than
 * assuming the move is free.
 */
export interface MoveRegistrantRequest {
  event_id: number
  from_res_id: number
  to_res_id: number
  org_member_id: number
  /**
   * Court Reserve's own confirmation email. The service defaults this to TRUE
   * (Ron, 2026-10-14: registration emails go via CR), but a duplicate cleanup
   * passes FALSE — Ron, 2026-10-25: "I am ok with them getting an email because
   * I don't think there is a way to prevent that -- but if there is one -- then
   * use it". There is one, so a member is not emailed about a tidy-up they did
   * not ask for.
   */
  notify?: boolean
  reason?: string
  allow_waitlist_promotion?: boolean
  max_cost?: number
}

/** Request bodies mirror courtreserve-api's endpoints (service.py). */
export interface BookRequest {
  event_id: string
  date: string // M/D/YYYY
  start_time: string // e.g. "2:00 PM"
  end_time: string
  /** ONE court. Kept for callers that only ever book one; `/book` reads it as a list of one. */
  court_id?: string
  /**
   * EVERY court the occurrence should hold (courtreserve-api #409). Court Reserve books an
   * occurrence on one court and assigns the rest by editing it, and a caller that did that
   * itself — one `/book` per court — produced TWO half-capacity events on the member panel
   * three times in October. The endpoint owns both steps now; asking for N courts and
   * getting fewer comes back as a failure, never a partial success (daemon D-0166).
   */
  court_ids?: string[]
  /** The cap for the whole occurrence, applied in the same edit as the courts. */
  max_people?: number
  dry_run?: boolean
}
export interface MoveRequest {
  event_id: string        // the parent event (needed to open the occurrences grid)
  occurrence_id: string   // the reservation/occurrence being moved
  current_date: string    // M/D/YYYY the occurrence sits on today
  new_date: string        // M/D/YYYY to move it to (== current_date for a same-day retime)
  new_start: string
  new_end: string
  new_court_id?: string | null
  event_name?: string
  edit_series?: boolean    // same-day only: apply to the whole series forward
}
/**
 * Cancel ONE occurrence (courtreserve-api `POST /cancel`).
 *
 * THREE facts, not one. The parent event selects the occurrences grid, the
 * occurrence id picks the row in it, and the date names the screenshot the
 * service keeps as evidence. This interface used to carry only `res_id`, so
 * every cancel this repo ever sent came back `422` — the service's own
 * `CancelReq` docstring says it keeps `res_id` as an accepted spelling
 * "so the existing TypeScript client does not break — it now gets a clear 422
 * asking for the two missing fields instead of a 500". We were the client it
 * was talking about: the duplicate cleanup could not remove anything, and
 * `jobs/fixImbalance.ts` had never once cancelled an extra session.
 */
export interface CancelRequest {
  /** The reservation/occurrence being cancelled. */
  res_id: string
  /** The parent event — without it the service cannot open the occurrences grid. */
  event_id: string
  /** `M/D/YYYY`, the occurrence's own date. */
  date: string
  /** Still checks sign-ups live; only skips the write. */
  dry_run?: boolean
  /** Why, for the service's own record of cancels. */
  reason?: string
}
export interface SetCourtsRequest {
  res_id: string
  court_ids: string[]
  max_people: number
  event_id: string // selects the occurrence's edit grid (required by the service)
}
export interface FixCourtRequest {
  event_id: string
  date: string
  start_time: string
  court_id: string
}

/**
 * Normalized result of a CR mutation (book / move / setCourts). Verified against
 * the live `courtreserve-api` (`courtreserve_api/booking.py`): `/book` returns the
 * `book_event` dict `{success, occurrence_id, error, …}` and `/events/courts`
 * returns `edit_occurrence_multi_court` `{success, error, …}`. `normalizeCrResult`
 * (execute.ts) coerces those (plus tolerant aliases) into this shape.
 */
export interface CrActionResult {
  success: boolean
  occurrence_id?: number
  error?: string
}

/** One booking the robot recorded for a standing pattern (courtreserve-api #714). */
export interface StandingBookingRow {
  pattern_key: string
  occurrence_date: string // YYYY-MM-DD
  start_time: string // "HH:MM:SS"
  cr_event_id: string | null
  cr_occurrence_id: string | null
  booked_by: 'daily' | 'catch_up' | 'gap_sweep'
  booked_at?: string
}

/** `GET /standing-bookings/ledger` — the window's rows plus when the ledger began. */
export interface StandingLedgerPayload {
  items: StandingBookingRow[]
  /** YYYY-MM-DD of the earliest recorded booking; null while the ledger is empty. */
  ledger_started_on: string | null
}

export interface RecordStandingBookingRequest {
  pattern_key: string
  occurrence_date: string // YYYY-MM-DD
  start_time: string // "HH:MM"
  cr_event_id?: string | null
  cr_occurrence_id?: string | null
  booked_by: 'daily' | 'catch_up' | 'gap_sweep'
}

/**
 * `GET /events/{id}/contract-owner` (courtreserve-api #920). One match → `ok` with the owner's
 * name, member id and email. Anything else — the field empty, the name matching nobody or
 * several people, or a member with no email on file — is NOT `ok`, and nothing is sent.
 */
export interface ContractOwner {
  owner_name: string | null
  member_id?: number | null
  email?: string | null
  status?: 'ok' | 'empty' | 'ambiguous' | 'not_found' | 'no_email'
  candidates?: unknown[]
}

export type ContractCheckpoint = '48h' | '24h'

/** `POST /events/{id}/contract-owner/notice` — the service resolves the recipient and writes the words. */
export interface ContractOwnerNoticeRequest {
  occurrence_date: string // YYYY-MM-DD
  checkpoint: ContractCheckpoint
  players_signed_up: number
  courts: number
  courts_at_risk: number
  courts_released: number
  /** 24h only: courts kept because someone is on them, though they hold fewer than 4. */
  courts_kept_under_4: number
}

export interface ContractOwnerNoticeResult {
  suppressed?: boolean
  [key: string]: unknown
}

/**
 * One row of `GET /contract-time?active=true`. `mixed`, `mens_event_id`, `womens_event_id` and
 * `odd_court_half` come from the contract record (courtreserve-api #1040) — a row WITHOUT a `mixed`
 * key is from a service that predates them, and its pairing is unknown.
 */
export interface ContractTimeRecord {
  id: number | string
  courts?: number | null
  cr_event_id?: number | string | null
  mixed?: boolean | null
  mens_event_id?: number | string | null
  womens_event_id?: number | string | null
  odd_court_half?: 'men' | 'women' | null
}

/** One half's facts in a mixed-contract notice; the service sums the five counts across both. */
export interface ContractHalfFacts {
  event_id: number
  players_signed_up: number
  courts: number
  courts_at_risk: number
  courts_released: number
  courts_kept_under_4: number
}

/** `POST /contract-time/{contract_id}/owner-notice` — one email per mixed contract. */
export interface MixedContractNoticeRequest {
  occurrence_date: string // YYYY-MM-DD
  checkpoint: ContractCheckpoint
  halves: ContractHalfFacts[]
}

export interface ContractHalfRef {
  event_id: number
  occurrence_id: number
}

/** `POST /contract-time/halves/limit` — lower BOTH halves' caps by 2 per released court, or neither. */
export interface HalvesLimitRequest {
  date: string // M/D/YYYY
  men: ContractHalfRef
  women: ContractHalfRef
  released_courts: number
  dry_run?: boolean
}

export interface HalvesLimitResult {
  halves: { men: { from: number; to: number }; women: { from: number; to: number } }
  [key: string]: unknown
}
