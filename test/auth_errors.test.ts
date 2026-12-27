import { describe, expect, it } from 'vitest';

import { isPassing } from '../src/db/supabaseDb.js';

describe('a failed sign-in check', () => {
  it('is only about the token when the sign-in service answered that', () => {
    for (const status of [400, 401, 403, 404]) expect(isPassing({ status })).toBe(false);
  });
  it('is a passing problem when it is down, unreachable or busy', () => {
    for (const status of [undefined, 0, 429, 500, 503]) expect(isPassing({ status })).toBe(true);
  });
});
