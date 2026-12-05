import { describe, expect, it } from 'vitest';
import { REMINDER_SUBSCRIPTION_STATUSES } from './reminder-constants.js';
import { feeNeedsReminder, gymSkipReason, recipientSkipReason } from './reminder-eligibility.js';

const TODAY = '2026-12-04';
const gym = (over = {}) => ({ status: 'ACTIVE', subscriptionStatus: 'ACTIVE', whatsappEnabled: true, ...over });
const membership = (over = {}) => ({ role: 'MEMBER', status: 'ACTIVE', whatsappConsent: true, userId: 'u1', ...over });
const account = (over = {}) => ({
  status: 'ACTIVE',
  deletedAt: null,
  phoneVerifiedAt: new Date('2026-01-01T00:00:00Z'),
  dateOfBirth: '1995-06-15',
  ...over,
});
const fee = (over = {}) => ({ status: 'PENDING', amountPaise: 150_000, paidPaise: 0, dueDate: TODAY, ...over });

describe('gymSkipReason', () => {
  it('allows only enabled, active gyms with a TRIAL, ACTIVE or GRACE subscription', () => {
    expect(REMINDER_SUBSCRIPTION_STATUSES).toEqual(['TRIAL', 'ACTIVE', 'GRACE']);
    for (const subscriptionStatus of ['TRIAL', 'ACTIVE', 'GRACE']) expect(gymSkipReason(gym({ subscriptionStatus }))).toBeNull();
    expect(gymSkipReason(gym({ subscriptionStatus: 'READ_ONLY' }))).toBe('GYM_NOT_ALLOWED');
    expect(gymSkipReason(gym({ subscriptionStatus: null }))).toBe('GYM_NOT_ALLOWED');
    expect(gymSkipReason(gym({ status: 'SUSPENDED' }))).toBe('GYM_NOT_ALLOWED');
    expect(gymSkipReason(gym({ whatsappEnabled: false }))).toBe('GYM_NOT_ENABLED');
    expect(gymSkipReason(gym({ whatsappEnabled: false, status: 'SUSPENDED' }))).toBe('GYM_NOT_ENABLED');
  });
});

describe('feeNeedsReminder', () => {
  it('follows the fees module: never for paid, overpaid or waived fees', () => {
    expect(feeNeedsReminder(fee(), TODAY)).toBe(true);
    expect(feeNeedsReminder(fee({ status: 'PARTIAL', paidPaise: 50_000 }), TODAY)).toBe(true);
    expect(feeNeedsReminder(fee({ dueDate: '2026-11-20' }), TODAY)).toBe(true); // overdue
    expect(feeNeedsReminder(fee({ status: 'OVERDUE', dueDate: '2026-11-20' }), TODAY)).toBe(true); // stored OVERDUE
    expect(feeNeedsReminder(fee({ status: 'PAID', paidPaise: 150_000 }), TODAY)).toBe(false);
    expect(feeNeedsReminder(fee({ status: 'PARTIAL', paidPaise: 160_000 }), TODAY)).toBe(false); // overpaid
    expect(feeNeedsReminder(fee({ status: 'WAIVED' }), TODAY)).toBe(false);
    expect(feeNeedsReminder(fee({ status: 'WAIVED', dueDate: '2026-11-20' }), TODAY)).toBe(false);
  });
});

describe('recipientSkipReason', () => {
  it('accepts an adult, consenting member with an active, verified account', () => {
    expect(recipientSkipReason(membership(), account(), TODAY)).toBeNull();
  });

  it('returns each reason, checked in a fixed order', () => {
    expect(recipientSkipReason(membership({ status: 'REMOVED' }), account(), TODAY)).toBe('NOT_ACTIVE_MEMBER');
    expect(recipientSkipReason(membership({ role: 'TRAINER' }), account(), TODAY)).toBe('NOT_ACTIVE_MEMBER');
    expect(recipientSkipReason(membership({ userId: null }), null, TODAY)).toBe('NO_ACCOUNT');
    expect(recipientSkipReason(membership(), null, TODAY)).toBe('NO_ACCOUNT');
    expect(recipientSkipReason(membership({ whatsappConsent: false }), account(), TODAY)).toBe('NO_CONSENT');
    expect(recipientSkipReason(membership(), account({ status: 'SUSPENDED' }), TODAY)).toBe('ACCOUNT_INACTIVE');
    expect(recipientSkipReason(membership(), account({ status: 'DELETED' }), TODAY)).toBe('ACCOUNT_INACTIVE');
    expect(recipientSkipReason(membership(), account({ deletedAt: new Date() }), TODAY)).toBe('ACCOUNT_INACTIVE');
    expect(recipientSkipReason(membership(), account({ phoneVerifiedAt: null }), TODAY)).toBe('PHONE_NOT_VERIFIED');
    expect(recipientSkipReason(membership(), account({ dateOfBirth: null }), TODAY)).toBe('NO_DATE_OF_BIRTH');
    expect(recipientSkipReason(membership(), account({ dateOfBirth: '2010-01-01' }), TODAY)).toBe('UNDER_18');
    // The first failure wins.
    expect(recipientSkipReason(membership({ whatsappConsent: false }), account({ dateOfBirth: '2010-01-01' }), TODAY)).toBe('NO_CONSENT');
    expect(recipientSkipReason(membership(), account({ phoneVerifiedAt: null, dateOfBirth: null }), TODAY)).toBe('PHONE_NOT_VERIFIED');
  });

  it('treats the 18th birthday as 18, including a 29 February birthday', () => {
    expect(recipientSkipReason(membership(), account({ dateOfBirth: '2008-12-05' }), TODAY)).toBe('UNDER_18');
    expect(recipientSkipReason(membership(), account({ dateOfBirth: '2008-12-04' }), TODAY)).toBeNull();
    expect(recipientSkipReason(membership(), account({ dateOfBirth: '2008-02-29' }), '2026-02-28')).toBe('UNDER_18');
    expect(recipientSkipReason(membership(), account({ dateOfBirth: '2008-02-29' }), '2026-03-01')).toBeNull();
  });

  it('treats an unreadable date of birth as missing', () => {
    expect(recipientSkipReason(membership(), account({ dateOfBirth: 'not-a-date' }), TODAY)).toBe('NO_DATE_OF_BIRTH');
  });
});
