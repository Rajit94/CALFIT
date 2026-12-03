// Limits for broadcasts (D9, D10).
export const MAX_BROADCASTS_PER_DAY = 10; // creations per gym per IST day; deleting one does not give it back
export const MAX_PINNED_BROADCASTS = 3; // currently pinned per gym
export const DEFAULT_PIN_DAYS = 7;
export const MAX_PIN_DAYS = 30;

export const TITLE_MIN = 3;
export const TITLE_MAX = 80;
export const BODY_MAX = 1000;

export const PAGE_DEFAULT_LIMIT = 50;
export const PAGE_MAX_LIMIT = 100;

// The audit action whose rows the daily limit counts.
export const BROADCAST_CREATED_ACTION = 'broadcast.created';
