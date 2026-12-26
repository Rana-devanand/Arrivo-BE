import { AppError, badRequest } from './errors.js';

/**
 * One way to write a number, "+919876543210", so the same number typed with spaces or "00" is recognised.
 * Without its country code a number could belong to several people, so that is refused.
 */
export function normalizePhone(typed: string): string {
  const t = typed.trim();
  const digits = t.replace(/\D/g, '').replace(t.startsWith('+') ? /^$/ : /^00/, '');
  const international = t.startsWith('+') || t.startsWith('00');
  if (!international || !/^[1-9]\d{6,14}$/.test(digits)) {
    throw badRequest('Enter your phone number with its country code, like +91 98765 43210.');
  }
  return `+${digits}`;
}

export const phoneTaken = () =>
  new AppError(409, 'phone_taken', 'This phone number is already used by another Arrivo account.');
