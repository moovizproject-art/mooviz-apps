/**
 * Formatters — פורמטרים
 * Date, currency, and distance formatting utilities.
 * כלי עיזר לעיצוב תאריך, מטבע ומרחק
 */

import { strings } from '../i18n/strings';

// ──────────────────────────────────────────────
// Date formatters
// ──────────────────────────────────────────────

/** Coerce Firestore Timestamps, strings, or Dates into a JS Date. */
function toDate(value: unknown): Date {
  if (!value) return new Date(NaN);
  if (value instanceof Date) return value;
  if (typeof (value as any).toDate === 'function') return (value as any).toDate();
  if (typeof value === 'string') return new Date(value);
  return new Date(NaN);
}

/**
 * Format a date for display (DD/MM/YYYY).
 * עיצוב תאריך לתצוגה
 */
export function formatDate(date: Date | string): string {
  const d = toDate(date);
  if (isNaN(d.getTime())) return '—';

  const day = d.getDate().toString().padStart(2, '0');
  const month = (d.getMonth() + 1).toString().padStart(2, '0');
  const year = d.getFullYear();

  return `${day}/${month}/${year}`;
}

/**
 * Format a date with time (DD/MM/YYYY HH:MM).
 * עיצוב תאריך עם שעה
 */
export function formatDateTime(date: Date | string): string {
  const d = toDate(date);
  if (isNaN(d.getTime())) return '—';

  const dateStr = formatDate(d);
  const hours = d.getHours().toString().padStart(2, '0');
  const minutes = d.getMinutes().toString().padStart(2, '0');

  return `${dateStr} ${hours}:${minutes}`;
}

/**
 * Format time only (HH:MM).
 * עיצוב שעה בלבד
 */
export function formatTime(date: Date | string): string {
  const d = toDate(date);
  if (isNaN(d.getTime())) return '—';

  const hours = d.getHours().toString().padStart(2, '0');
  const minutes = d.getMinutes().toString().padStart(2, '0');

  return `${hours}:${minutes}`;
}

/**
 * Format relative date (e.g., "לפני 5 דקות", "אתמול").
 * עיצוב תאריך יחסי
 */
export function formatRelativeDate(date: Date | string): string {
  const d = toDate(date);
  if (isNaN(d.getTime())) return '—';

  const now = new Date();
  const diffMs = now.getTime() - d.getTime();
  const diffMinutes = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  if (diffMinutes < 1) return strings.time.now.he;
  if (diffMinutes < 60) return strings.time.minutesAgo.he.replace('{n}', String(diffMinutes));
  if (diffHours < 24) return strings.time.hoursAgo.he.replace('{n}', String(diffHours));
  if (diffDays === 1) return strings.time.yesterday.he;
  if (diffDays < 7) return strings.time.daysAgo.he.replace('{n}', String(diffDays));
  return formatDate(d);
}

// ──────────────────────────────────────────────
// Currency formatters
// ──────────────────────────────────────────────

/**
 * Add thousand separators (commas) to an integer.
 * Manual fallback for Hermes engines where toLocaleString may not work.
 */
function addThousandSeparators(n: number): string {
  const s = Math.round(n).toString();
  return s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * Format amount as Israeli Shekel (₪).
 * עיצוב סכום בשקלים ישראליים
 */
export function formatCurrency(amount: number): string {
  if (isNaN(amount)) return '₪0';
  return `₪${addThousandSeparators(amount)}`;
}

/**
 * Format amount with decimals.
 * עיצוב סכום עם עשרוניות
 */
export function formatCurrencyDecimal(amount: number): string {
  if (isNaN(amount)) return '₪0.00';
  return `₪${amount.toLocaleString('he-IL', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

// ──────────────────────────────────────────────
// Distance formatters
// ──────────────────────────────────────────────

/**
 * Format distance in kilometers.
 * עיצוב מרחק בקילומטרים
 */
export function formatDistance(distanceKm: number): string {
  if (isNaN(distanceKm)) return '—';

  if (distanceKm < 1) {
    const meters = Math.round(distanceKm * 1000);
    return `${meters} ${strings.commonExtra.meters.he}`;
  }

  return `${distanceKm.toFixed(1)} ${strings.commonExtra.km.he}`;
}

/**
 * Format a phone number for display.
 * עיצוב מספר טלפון לתצוגה
 */
export function formatPhoneNumber(phone: string): string {
  // +972501234567 -> 050-123-4567
  const cleaned = phone.replace(/[^\d+]/g, '');

  if (cleaned.startsWith('+972')) {
    const local = '0' + cleaned.substring(4);
    return `${local.slice(0, 3)}-${local.slice(3, 6)}-${local.slice(6)}`;
  }

  if (cleaned.startsWith('0') && cleaned.length === 10) {
    return `${cleaned.slice(0, 3)}-${cleaned.slice(3, 6)}-${cleaned.slice(6)}`;
  }

  return phone;
}

/**
 * Compact count for badges, max 4 chars: 999, 1k, 1.1k, 10k, 999k, 1M.
 * Truncates (never rounds up) so 1999 -> "1.9k", not "2k".
 */
export function formatCompactCount(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0';
  const trunc = (v: number, unit: string): string => {
    const t = Math.floor(v * 10) / 10;
    return `${t % 1 === 0 ? t.toFixed(0) : t.toFixed(1)}${unit}`;
  };
  if (n < 1000) return String(Math.floor(n));
  if (n < 10000) return trunc(n / 1000, 'k');
  if (n < 1000000) return `${Math.floor(n / 1000)}k`;
  if (n < 10000000) return trunc(n / 1000000, 'M');
  return `${Math.min(Math.floor(n / 1000000), 999)}M`;
}
