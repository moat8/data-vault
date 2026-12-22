/**
 * **The formatters, and why none of them is a typed English string**.
 *
 *  These functions produce *fragments* that
 * sentences interpolate — `20 minutes ago`, `24 hours`, `1,834`, `5 August 2026` — and they are
 * here rather than there for one reason: `Intl` **generates** them from a value, so no English word
 * is authored. That matters most for the retention window: the sentence *contents are
 * swept after `<window>`* has to be true for any configured window from 1 hour to 30 days, and a
 * hand-written `"24 hours"` is exactly the defect an env var turns into a lie.
 *
 * **The locale is fixed to `en`, deliberately.** This app has one language and no i18n framework, so `undefined` — the browser's locale — would produce Spanish month names inside
 * English sentences and a comma decimal separator inside an English count. Rejected: passing
 * `undefined` and calling the result "future-proof"; a second language is a different effort with
 * different machinery, and it starts by making the locale an argument, not by leaving it unset.
 */

const LOCALE = "en";

const RELATIVE = new Intl.RelativeTimeFormat(LOCALE, { numeric: "auto" });
const COUNT = new Intl.NumberFormat(LOCALE);
const CALENDAR_DATE = new Intl.DateTimeFormat(LOCALE, { day: "numeric", month: "long", year: "numeric" });

/** Largest first, so the biggest unit that fits is the one used. */
const UNITS: ReadonlyArray<readonly [Intl.RelativeTimeFormatUnit, number]> = [
  ["year", 365 * 86_400_000],
  ["month", 30 * 86_400_000],
  ["week", 7 * 86_400_000],
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
];

/**
 * `20 minutes ago`, `in 23 hours`, `now`.
 *
 * Both directions, because the same helper answers *last read* (past) and *the code stops working*
 * (future). Under a minute collapses to `now` rather than counting seconds: a second-resolution
 * readout on a screen that refreshes at the server's pulse interval would
 * be precise about a number it cannot keep current.
 *
 * `now` is passed in rather than read from the clock so the derived-line tests are deterministic.
 */
export function relativeTime(iso: string, now: number = Date.now()): string {
  const then = Date.parse(iso);
  // The schema is `z.iso.datetime()`, so this cannot happen through the wire edge — but a formatter
  // that can emit `Invalid Date` into a sentence is a formatter that eventually does.
  if (Number.isNaN(then)) return RELATIVE.format(0, "minute");

  const delta = then - now;
  for (const [unit, ms] of UNITS) {
    if (Math.abs(delta) >= ms) return RELATIVE.format(Math.trunc(delta / ms), unit);
  }
  return RELATIVE.format(0, "second");
}

/** Whole units, largest that divides evenly. `86_400 → 24 hours`, `5_400 → 90 minutes`. */
const DURATION_UNITS: ReadonlyArray<readonly [Intl.NumberFormatOptions["unit"], number]> = [
  ["day", 86_400],
  ["hour", 3_600],
  ["minute", 60],
];

/**
 * A span of seconds as words: `24 hours`, `90 minutes`, `7 days`.
 *
 * The unit is chosen so the number stays whole — a 90-minute retention window must not round into
 * `2 hours`, because the sentence built from it is a claim about when somebody's file contents stop
 * existing. Anything under a minute reports in minutes and floors to one,
 * which cannot happen for the two callers (the window's floor is 1 hour, a Setup code's is minutes)
 * and is stated so the fallback is not mistaken for a case that occurs.
 */
export function duration(seconds: number): string {
  for (const [unit, size] of DURATION_UNITS) {
    // `>= 2 * size` rather than `>= size`, so a 24-hour window reads as *24 hours* and not as
    // *1 day*. A unit with `1` in front of it is a unit the sentence would have been better off
    // spelling in the smaller one, and this sentence is a promise somebody is reading carefully.
    if (seconds >= 2 * size && seconds % size === 0) return countedUnit(seconds / size, unit);
  }
  // Not evenly divisible: report in the largest unit that still yields a whole number of its own,
  // rounding *down* so the promise never overstates how long something lasts.
  for (const [unit, size] of DURATION_UNITS) {
    if (seconds >= size) return countedUnit(Math.floor(seconds / size), unit);
  }
  return countedUnit(Math.max(1, Math.floor(seconds / 60)), "minute");
}

function countedUnit(value: number, unit: Intl.NumberFormatOptions["unit"]): string {
  return new Intl.NumberFormat(LOCALE, { style: "unit", unit, unitDisplay: "long" }).format(value);
}

/** `1,834`. Grouped, because a file count is the one number on a card and it is often large. */
export function count(value: number): string {
  return COUNT.format(value);
}

/** Paddle amounts are integer minor units; keep large totals exact. */
export function money(amount: string, currency: string): string {
  const formatter = new Intl.NumberFormat(LOCALE, { style: "currency", currency });
  const digits = formatter.resolvedOptions().maximumFractionDigits ?? 2;
  const scale = 10n ** BigInt(digits);
  const value = BigInt(amount);
  return formatter.formatToParts(value / scale).map((part) => part.type === "fraction"
    ? (value % scale).toString().padStart(digits, "0") : part.value).join("");
}

/**
 * `June 11, 2026`, from a bare `yyyy-mm-dd` — **read in UTC, deliberately**.
 *
 * The one value shaped like this is a **whole UTC day**: how far back a source's archive reaches, and
 * the day the reader's own horizon setting asks for. `Date.parse` reads a bare date as UTC midnight
 * and `Intl` would then render it in the browser's zone, so every reader west of Greenwich would be
 * shown the day before — a floor off by one, on the sentence whose whole job is to be exact about a
 * date. {@link calendarDate} keeps the local reading, because what it formats is an instant.
 */
const CALENDAR_DAY = new Intl.DateTimeFormat(LOCALE, {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

export function calendarDay(isoDate: string): string {
  const parsed = Date.parse(isoDate);
  if (Number.isNaN(parsed)) return "";
  return CALENDAR_DAY.format(parsed);
}

/** `5 August 2026`. A date, not a time — nothing on these screens acts on the hour it happened. */
export function calendarDate(iso: string): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return "";
  return CALENDAR_DATE.format(parsed);
}

/**
 * `14:32` — minutes and seconds left. for a deadline a person is watching run out (a pairing link. Digits only, so it is a fragment and not a sentence: the sentence
 * around it is `copy.ts`'s. Never negative; a whole number of seconds, rounded up, so it reads `0:00`
 * only once the deadline has passed.
 */
export function countdown(secondsLeft: number): string {
  const whole = Math.max(0, Math.ceil(secondsLeft));
  const minutes = Math.floor(whole / 60);
  const seconds = whole % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}
