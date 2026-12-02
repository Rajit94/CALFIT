import { addDays } from '../common/date-only.js';

// The streak rules, with no database. All dates are IST calendar days written as YYYY-MM-DD, which also
// compare correctly as strings.
//
//  - The streak counts check-in days only (one valid check-in per person per day, across all gyms).
//  - A day is EXCUSED when every gym that counts for the person that day has a holiday (see holidayRule).
//  - Between two check-ins, the days that are not excused are MISSED:
//      0 missed            -> the streak continues (+1)
//      1 missed, rest free -> the streak continues (+1); that day is recorded as the rest day used
//      anything else       -> the streak starts again at 1
//  - "Rest free" means rest days are allowed and no rest day was used in the previous windowDays days.

export interface RestDayConfig {
  windowDays: number; // 1-30
  allowed: 0 | 1; // the schema stores one rest day per window, so at most 1
}

export interface StreakState {
  current: number;
  longest: number;
  start: string | null;
  lastCheckIn: string | null;
  lastRest: string | null;
  total: number;
}

export const EMPTY_STREAK: StreakState = {
  current: 0,
  longest: 0,
  start: null,
  lastCheckIn: null,
  lastRest: null,
  total: 0,
};

export type IsExcused = (day: string) => boolean;

export type EngineEventType = 'INCREMENT' | 'RESET' | 'REST_DAY_USED';

// Every check-in writes exactly one INCREMENT (the run went on) or RESET (a run started) dated on the check-in
// day, plus a REST_DAY_USED dated on the forgiven day when one was used.
export interface EngineEvent {
  type: EngineEventType;
  eventDate: string;
  streakAfter: number;
  note: string | null;
}

export interface StoredEvent {
  type: EngineEventType | 'RECALCULATED';
  eventDate: string;
  streakAfter: number;
}

export type StreakStatus = 'NONE' | 'CHECKED_IN_TODAY' | 'ALIVE' | 'BROKEN';

export interface StreakView {
  status: StreakStatus;
  current: number; // what to show: 0 when broken
  restDayPending: boolean; // alive only because one missed day will be forgiven at the next check-in
}

// ------------------------------------------------------------------ helpers

export function restAvailable(lastRest: string | null, missedDay: string, config: RestDayConfig): boolean {
  if (config.allowed < 1) return false;
  return lastRest === null || addDays(lastRest, config.windowDays) <= missedDay;
}

// The days strictly between `after` and `before` that are not excused, stopping once `limit` are found
// (the rules never need to know more than "0, 1 or more").
export function missedDaysBetween(after: string, before: string, excused: IsExcused, limit = 2): string[] {
  const missed: string[] = [];
  for (let day = addDays(after, 1); day < before; day = addDays(day, 1)) {
    if (excused(day)) continue;
    missed.push(day);
    if (missed.length >= limit) break;
  }
  return missed;
}

export interface MembershipSpan {
  gymId: string;
  joinedOn: string | null; // IST date of joinedAt; null counts from the beginning
}

// A day is excused only if the person has at least one gym that counts that day and ALL of them are on holiday.
// A gym counts from its joinedOn date. No gyms at all means no excuse, so a streak cannot live forever.
export function holidayRule(
  memberships: readonly MembershipSpan[],
  holidays: ReadonlyArray<{ gymId: string; date: string }>,
): IsExcused {
  const closed = new Set(holidays.map((h) => `${h.gymId}|${h.date}`));
  return (day) => {
    const gyms = memberships.filter((m) => m.joinedOn === null || m.joinedOn <= day);
    return gyms.length > 0 && gyms.every((m) => closed.has(`${m.gymId}|${day}`));
  };
}

// ------------------------------------------------------------------ one check-in

export function applyCheckIn(
  state: StreakState,
  day: string,
  excused: IsExcused,
  config: RestDayConfig,
): { state: StreakState; events: EngineEvent[] } {
  if (state.lastCheckIn !== null && day <= state.lastCheckIn) {
    throw new Error('Check-ins must be applied in date order, one per day');
  }
  const total = state.total + 1;

  if (state.lastCheckIn === null) {
    const next = { ...state, current: 1, longest: Math.max(state.longest, 1), start: day, lastCheckIn: day, total };
    return { state: next, events: [{ type: 'RESET', eventDate: day, streakAfter: 1, note: 'First check-in' }] };
  }

  const missed = missedDaysBetween(state.lastCheckIn, day, excused);
  if (missed.length === 0 || (missed.length === 1 && restAvailable(state.lastRest, missed[0]!, config))) {
    const current = state.current + 1;
    const lastRest = missed.length === 1 ? missed[0]! : state.lastRest;
    const next = { ...state, current, longest: Math.max(state.longest, current), lastCheckIn: day, lastRest, total };
    const events: EngineEvent[] = [];
    if (missed.length === 1) {
      events.push({ type: 'REST_DAY_USED', eventDate: missed[0]!, streakAfter: current, note: 'Missed day forgiven' });
    }
    events.push({ type: 'INCREMENT', eventDate: day, streakAfter: current, note: null });
    return { state: next, events };
  }

  const next = { ...state, current: 1, longest: Math.max(state.longest, 1), start: day, lastCheckIn: day, total };
  return {
    state: next,
    events: [{ type: 'RESET', eventDate: day, streakAfter: 1, note: 'Started again after missed days' }],
  };
}

export function replay(
  state: StreakState,
  days: readonly string[],
  excused: IsExcused,
  config: RestDayConfig,
): { state: StreakState; events: EngineEvent[] } {
  let current = state;
  const events: EngineEvent[] = [];
  for (const day of days) {
    const step = applyCheckIn(current, day, excused, config);
    current = step.state;
    events.push(...step.events);
  }
  return { state: current, events };
}

// ------------------------------------------------------------------ reading

// What to show today, without writing anything. Today itself is never a missed day: there is still time.
export function viewStreak(state: StreakState, today: string, excused: IsExcused, config: RestDayConfig): StreakView {
  if (state.lastCheckIn === null) return { status: 'NONE', current: 0, restDayPending: false };
  if (state.lastCheckIn >= today) return { status: 'CHECKED_IN_TODAY', current: state.current, restDayPending: false };
  const missed = missedDaysBetween(state.lastCheckIn, today, excused);
  if (missed.length === 0) return { status: 'ALIVE', current: state.current, restDayPending: false };
  if (missed.length === 1 && restAvailable(state.lastRest, missed[0]!, config)) {
    return { status: 'ALIVE', current: state.current, restDayPending: true };
  }
  return { status: 'BROKEN', current: 0, restDayPending: false };
}

// ------------------------------------------------------------------ voids

// The state just before `day`, rebuilt from the stored events of earlier check-ins (so earlier runs keep the
// result they had when they happened). Returns null when the events do not explain the check-ins, for example
// rows written outside this module; the caller then replays instead.
export function stateBefore(
  day: string,
  validDays: readonly string[], // valid check-in days, ascending
  events: readonly StoredEvent[],
): StreakState | null {
  const before = validDays.filter((d) => d < day);
  const last = before[before.length - 1];
  if (last === undefined) return { ...EMPTY_STREAK };

  const runEvents = events.filter((e) => (e.type === 'INCREMENT' || e.type === 'RESET') && e.eventDate < day);
  const lastEvent = runEvents.find((e) => e.eventDate === last);
  const start = runEvents
    .filter((e) => e.type === 'RESET' && e.eventDate <= last)
    .map((e) => e.eventDate)
    .sort()
    .pop();
  if (!lastEvent || start === undefined) return null;

  const lastRest =
    events
      .filter((e) => e.type === 'REST_DAY_USED' && e.eventDate < last)
      .map((e) => e.eventDate)
      .sort()
      .pop() ?? null;
  return {
    current: lastEvent.streakAfter,
    longest: Math.max(...runEvents.map((e) => e.streakAfter)),
    start,
    lastCheckIn: last,
    lastRest,
    total: before.length,
  };
}

export interface Recalculation {
  state: StreakState;
  events: EngineEvent[]; // new events for check-ins on or after the voided day
  runEventsFrom: string; // delete INCREMENT and RESET events dated on or after this day
  restEventsAfter: string | null; // delete REST_DAY_USED events dated after this day (all of them when null)
}

// After a check-in on `voidedDay` was voided: rebuild the state before that day, then replay the valid
// check-ins from that day on. `validDays` must no longer contain the voided check-in.
export function recalculate(
  voidedDay: string,
  validDays: readonly string[],
  events: readonly StoredEvent[],
  excused: IsExcused,
  config: RestDayConfig,
): Recalculation {
  const before = validDays.filter((d) => d < voidedDay);
  const base = stateBefore(voidedDay, validDays, events) ?? replay({ ...EMPTY_STREAK }, before, excused, config).state;
  const result = replay(base, validDays.filter((d) => d >= voidedDay), excused, config);
  return {
    state: result.state,
    events: result.events,
    runEventsFrom: voidedDay,
    restEventsAfter: base.lastCheckIn,
  };
}

// ------------------------------------------------------------------ badges

export interface BadgeRule {
  id: number;
  streakThreshold: number;
}

export function badgesToAward(current: number, badges: readonly BadgeRule[], owned: ReadonlySet<number>): number[] {
  return badges.filter((b) => b.streakThreshold <= current && !owned.has(b.id)).map((b) => b.id);
}

export function badgesToRemove(longest: number, badges: readonly BadgeRule[], owned: ReadonlySet<number>): number[] {
  return badges.filter((b) => b.streakThreshold > longest && owned.has(b.id)).map((b) => b.id);
}
