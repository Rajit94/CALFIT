import { describe, expect, it } from 'vitest';
import { addDays } from '../common/date-only.js';
import {
  EMPTY_STREAK,
  applyCheckIn,
  badgesToAward,
  badgesToRemove,
  holidayRule,
  missedDaysBetween,
  recalculate,
  replay,
  restAvailable,
  stateBefore,
  viewStreak,
} from './streak-engine.js';
import type { IsExcused, RestDayConfig, StoredEvent, StreakState } from './streak-engine.js';

const CONFIG: RestDayConfig = { windowDays: 7, allowed: 1 };
const NO_HOLIDAYS: IsExcused = () => false;
const MON = '2026-11-02';
const day = (n: number) => addDays(MON, n); // day(0) = Monday
const [TUE, WED, THU, FRI, SAT] = [day(1), day(2), day(3), day(4), day(5)];

const run = (days: string[], excused: IsExcused = NO_HOLIDAYS, config = CONFIG) =>
  replay({ ...EMPTY_STREAK }, days, excused, config);
const types = (events: Array<{ type: string; eventDate: string }>) => events.map((e) => `${e.type}@${e.eventDate}`);

describe('applyCheckIn: the worked examples', () => {
  it('1. consecutive days count 1, 2, 3', () => {
    const { state, events } = run([MON, TUE, WED]);
    expect(state).toEqual({ current: 3, longest: 3, start: MON, lastCheckIn: WED, lastRest: null, total: 3 });
    expect(types(events)).toEqual([`RESET@${MON}`, `INCREMENT@${TUE}`, `INCREMENT@${WED}`]);
  });

  it('2. one missed day is forgiven and recorded as the rest day', () => {
    const { state, events } = run([MON, TUE, THU]);
    expect(state).toMatchObject({ current: 3, lastRest: WED, start: MON });
    expect(types(events).slice(-2)).toEqual([`REST_DAY_USED@${WED}`, `INCREMENT@${THU}`]);
    expect(events.find((e) => e.type === 'REST_DAY_USED')!.streakAfter).toBe(3);
  });

  it('3. a second missed day within 7 days of the rest day starts again at 1', () => {
    const { state, events } = run([MON, TUE, THU, SAT]); // Fri missed, rest day was Wed
    expect(state).toMatchObject({ current: 1, longest: 3, start: SAT, lastRest: WED, total: 4 });
    expect(events.at(-1)).toMatchObject({ type: 'RESET', eventDate: SAT, streakAfter: 1 });
  });

  it('4. a rest day is free again 7 days after the last one', () => {
    expect(restAvailable(day(3), day(10), CONFIG)).toBe(true);
    expect(restAvailable(day(3), day(9), CONFIG)).toBe(false);
    expect(restAvailable(null, day(1), CONFIG)).toBe(true);
    expect(restAvailable(null, day(1), { windowDays: 7, allowed: 0 })).toBe(false);
    const days = [day(0), day(1), day(2), day(4), ...[5, 6, 7, 8, 9].map(day), day(11)]; // day 3 and day 10 missed
    expect(run(days).state).toMatchObject({ current: 10, lastRest: day(10) });
  });

  it('5. two missed days in a row start again, even with a rest day free', () => {
    expect(run([TUE, FRI]).state).toMatchObject({ current: 1, start: FRI, lastRest: null });
  });

  it('6. a holiday keeps the streak without using the rest day', () => {
    const excused: IsExcused = (d) => d === WED;
    expect(run([TUE, THU], excused).state).toMatchObject({ current: 2, lastRest: null });
  });

  it('7. a holiday followed by a missed day uses the rest day', () => {
    const excused: IsExcused = (d) => d === WED;
    const { state, events } = run([TUE, FRI], excused);
    expect(state).toMatchObject({ current: 2, lastRest: THU });
    expect(types(events)).toContain(`REST_DAY_USED@${THU}`);
  });

  it('counts check-in days only: holidays and rest days do not add to the streak', () => {
    const excused: IsExcused = (d) => d === TUE;
    expect(run([MON, WED, FRI], excused).state.current).toBe(3); // Tue holiday, Thu rest day
  });

  it('refuses check-ins out of date order', () => {
    const { state } = run([TUE]);
    expect(() => applyCheckIn(state, TUE, NO_HOLIDAYS, CONFIG)).toThrow('date order');
    expect(() => applyCheckIn(state, MON, NO_HOLIDAYS, CONFIG)).toThrow('date order');
  });

  it('keeps longest across runs', () => {
    expect(run([MON, TUE, WED, SAT, day(6)]).state).toMatchObject({ current: 2, longest: 3 });
  });
});

describe('holidayRule: several gyms', () => {
  const A = 'gym-a';
  const B = 'gym-b';

  it('8. a holiday at only one of two gyms does not excuse the day', () => {
    const excused = holidayRule([{ gymId: A, joinedOn: MON }, { gymId: B, joinedOn: MON }], [{ gymId: A, date: WED }]);
    expect(excused(WED)).toBe(false);
    expect(run([TUE, THU], excused).state).toMatchObject({ current: 2, lastRest: WED }); // used the rest day
  });

  it('9. a holiday at every gym excuses the day', () => {
    const excused = holidayRule(
      [{ gymId: A, joinedOn: MON }, { gymId: B, joinedOn: MON }],
      [{ gymId: A, date: WED }, { gymId: B, date: WED }],
    );
    expect(excused(WED)).toBe(true);
    expect(run([TUE, THU], excused).state).toMatchObject({ current: 2, lastRest: null });
  });

  it('11. a gym joined after the day does not count for that day', () => {
    const excused = holidayRule([{ gymId: A, joinedOn: MON }, { gymId: B, joinedOn: THU }], [{ gymId: A, date: WED }]);
    expect(excused(WED)).toBe(true);
    expect(excused(THU)).toBe(false);
  });

  it('12. with no gyms, nothing is excused', () => {
    expect(holidayRule([], [{ gymId: A, date: WED }])(WED)).toBe(false);
    expect(holidayRule([{ gymId: A, joinedOn: FRI }], [{ gymId: A, date: WED }])(WED)).toBe(false);
  });

  it('a gym with no join date counts from the beginning', () => {
    expect(holidayRule([{ gymId: A, joinedOn: null }], [{ gymId: A, date: WED }])(WED)).toBe(true);
  });

  it('stops looking once two missed days are found', () => {
    let calls = 0;
    const counting: IsExcused = () => {
      calls += 1;
      return false;
    };
    expect(missedDaysBetween(MON, addDays(MON, 400), counting)).toEqual([TUE, WED]);
    expect(calls).toBe(2);
  });
});

describe('viewStreak', () => {
  const state: StreakState = { current: 5, longest: 9, start: day(-4), lastCheckIn: MON, lastRest: null, total: 20 };

  it('NONE before the first check-in, CHECKED_IN_TODAY on the day', () => {
    expect(viewStreak({ ...EMPTY_STREAK }, TUE, NO_HOLIDAYS, CONFIG)).toEqual({ status: 'NONE', current: 0, restDayPending: false });
    expect(viewStreak(state, MON, NO_HOLIDAYS, CONFIG)).toEqual({ status: 'CHECKED_IN_TODAY', current: 5, restDayPending: false });
  });

  it('ALIVE the next day; today is never a missed day', () => {
    expect(viewStreak(state, TUE, NO_HOLIDAYS, CONFIG)).toEqual({ status: 'ALIVE', current: 5, restDayPending: false });
  });

  it('13. ALIVE with the rest day pending after one missed day, BROKEN (0) after two', () => {
    expect(viewStreak(state, WED, NO_HOLIDAYS, CONFIG)).toEqual({ status: 'ALIVE', current: 5, restDayPending: true });
    expect(viewStreak(state, THU, NO_HOLIDAYS, CONFIG)).toEqual({ status: 'BROKEN', current: 0, restDayPending: false });
    expect(viewStreak({ ...state, lastRest: day(-2) }, WED, NO_HOLIDAYS, CONFIG).status).toBe('BROKEN');
  });

  it('holidays keep it alive', () => {
    expect(viewStreak(state, THU, (d) => d === TUE, CONFIG)).toEqual({ status: 'ALIVE', current: 5, restDayPending: true });
  });
});

describe('voids: stateBefore and recalculate', () => {
  const eventsOf = (days: string[], excused: IsExcused = NO_HOLIDAYS): StoredEvent[] =>
    run(days, excused).events.map(({ type, eventDate, streakAfter }) => ({ type, eventDate, streakAfter }));

  it('rebuilds the state before a day from the stored events', () => {
    const days = [MON, TUE, THU, FRI];
    const events = eventsOf(days);
    expect(stateBefore(FRI, days, events)).toEqual(run([MON, TUE, THU]).state);
    expect(stateBefore(THU, days, events)).toEqual(run([MON, TUE]).state);
    expect(stateBefore(MON, days, events)).toEqual(EMPTY_STREAK);
  });

  it('returns null when the events do not explain the check-ins', () => {
    expect(stateBefore(WED, [MON, TUE], [])).toBeNull();
  });

  it('14. voiding the middle day uses the rest day: 3 becomes 2', () => {
    const all = [MON, TUE, WED];
    const result = recalculate(TUE, [MON, WED], eventsOf(all), NO_HOLIDAYS, CONFIG);
    expect(result.state).toMatchObject({ current: 2, longest: 2, lastRest: TUE, total: 2, start: MON });
    expect(types(result.events)).toEqual([`REST_DAY_USED@${TUE}`, `INCREMENT@${WED}`]);
    expect([result.runEventsFrom, result.restEventsAfter]).toEqual([TUE, MON]);
  });

  it('15. voiding when the rest day was used recently starts the run again; longest keeps earlier runs', () => {
    // An earlier run of 4 (days -10..-7), a break, then day 0, day 1, (day 2 forgiven), day 3, day 4, day 5.
    const all = [-10, -9, -8, -7, 0, 1, 3, 4, 5].map(day);
    const events = eventsOf(all);
    expect(run(all).state).toMatchObject({ current: 5, longest: 5, lastRest: day(2) });

    const result = recalculate(day(4), all.filter((d) => d !== day(4)), events, NO_HOLIDAYS, CONFIG);
    // Day 4 is now missed, and the rest day (day 2) was used 2 days before: the run starts again on day 5.
    expect(result.state).toMatchObject({ current: 1, start: day(5), longest: 4, lastRest: day(2), total: 8 });
    expect(types(result.events)).toEqual([`RESET@${day(5)}`]);
  });

  it('falls back to replaying when events are missing', () => {
    const result = recalculate(WED, [MON, TUE, THU], [], NO_HOLIDAYS, CONFIG);
    expect(result.state).toMatchObject({ current: 3, lastRest: WED, total: 3 });
  });

  it('voiding the only check-in leaves an empty streak and deletes every rest event', () => {
    const result = recalculate(MON, [], eventsOf([MON]), NO_HOLIDAYS, CONFIG);
    expect(result.state).toEqual(EMPTY_STREAK);
    expect(result.restEventsAfter).toBeNull();
  });
});

describe('badges', () => {
  const rules = [7, 14, 30].map((t, i) => ({ id: i + 1, streakThreshold: t }));

  it('awards every badge reached and not yet owned', () => {
    expect(badgesToAward(6, rules, new Set())).toEqual([]);
    expect(badgesToAward(7, rules, new Set())).toEqual([1]);
    expect(badgesToAward(15, rules, new Set([1]))).toEqual([2]);
  });

  it('16. removes badges above the recalculated longest', () => {
    expect(badgesToRemove(6, rules, new Set([1]))).toEqual([1]);
    expect(badgesToRemove(14, rules, new Set([1, 2]))).toEqual([]);
  });
});
