// Adds calendar months in UTC. If the target month is shorter, the day is clamped to its last day.
export function addCalendarMonths(date: Date, months: number): Date {
  const first = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months, 1));
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(
    Date.UTC(
      first.getUTCFullYear(),
      first.getUTCMonth(),
      Math.min(date.getUTCDate(), lastDay),
      date.getUTCHours(),
      date.getUTCMinutes(),
      date.getUTCSeconds(),
      date.getUTCMilliseconds(),
    ),
  );
}

export function trialDaysLeft(trialEndsAt: Date, now: Date): number {
  return Math.max(0, Math.ceil((trialEndsAt.getTime() - now.getTime()) / 86_400_000));
}

export function trialHasExpired(status: string | null | undefined, trialEndsAt: Date | null | undefined, now = new Date()): boolean {
  return status === 'TRIAL' && trialEndsAt instanceof Date && trialEndsAt.getTime() <= now.getTime();
}

// The status to act on and to show: a TRIAL whose time is up counts as READ_ONLY from that moment, even before the
// scheduled job has stored it. Null when the gym has no subscription row.
export function effectiveSubscriptionStatus(
  subscription: { status: string; trialEndsAt?: Date | null } | null | undefined,
  now = new Date(),
): string | null {
  if (!subscription) return null;
  return trialHasExpired(subscription.status, subscription.trialEndsAt, now) ? 'READ_ONLY' : subscription.status;
}

