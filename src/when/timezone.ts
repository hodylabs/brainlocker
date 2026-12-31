/**
 * Anchoring a date-only or offsetless `when` in an IANA zone (config.TIMEZONE)
 * rather than always UTC. A bare "2026-06-15" means that calendar date
 * wherever the brain is configured to live, not the date UTC happened to be
 * showing — the earlier UTC-anchored version turned "overdue" at 8pm the
 * evening before for a US Eastern user, so a push notification would fire a
 * night early.
 *
 * DST-aware by construction: the offset is derived for the target date
 * itself via Intl.DateTimeFormat, not a fixed shortcut, since the same zone
 * can differ by an hour depending on the time of year.
 */

/**
 * The wall-clock reading of `utcMs` in `timezone`, reinterpreted as if that
 * reading were itself a UTC instant. Not a real instant — a bookkeeping
 * number used only to measure the zone's offset at `utcMs` (see
 * zonedTimeMs below).
 */
function wallClockAsUtcMs(timezone: string, utcMs: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(utcMs);
  const get = (type: string) => Number(parts.find(p => p.type === type)?.value ?? 0);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
}

/**
 * The UTC instant at which the wall clock in `timezone` reads exactly
 * year-month0-day hour:minute:second. One correction pass: guess the instant
 * as if the wall-clock digits were themselves UTC, measure that guess's real
 * offset in the target zone, then shift by it. Only wrong within the same
 * calendar day as a DST transition that lands on this exact wall-clock time,
 * an edge case not worth a second correction pass for a due-date anchor.
 */
export function zonedTimeMs(
  year: number, month0: number, day: number,
  hour: number, minute: number, second: number,
  timezone: string,
): number {
  const guess = Date.UTC(year, month0, day, hour, minute, second);
  if (timezone === "UTC") return guess;
  const offset = wallClockAsUtcMs(timezone, guess) - guess;
  return guess - offset;
}

/** Midnight of year-month0-day in `timezone`. */
export function zonedMidnightMs(year: number, month0: number, day: number, timezone: string): number {
  return zonedTimeMs(year, month0, day, 0, 0, 0, timezone);
}

export interface ZonedDateParts {
  year: number;
  month0: number;
  day: number;
  /** 0 = Sunday, matching Date.prototype.getDay(). */
  weekday: number;
}

const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

// Intl.DateTimeFormat construction is expensive relative to the rest of this
// module's work, and parseTimePhrase calls zonedDateParts once per recall —
// thousands of times in a corpus eval run. Formatters are stateless per
// timezone, so one per zone is cached and reused for the process lifetime.
const dateFormatterCache = new Map<string, Intl.DateTimeFormat>();
function dateFormatterFor(timezone: string): Intl.DateTimeFormat {
  let formatter = dateFormatterCache.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric", month: "2-digit", day: "2-digit", weekday: "short",
    });
    dateFormatterCache.set(timezone, formatter);
  }
  return formatter;
}

/** The calendar date and weekday of `utcMs`, as read on a wall clock in `timezone`. */
export function zonedDateParts(utcMs: number, timezone: string): ZonedDateParts {
  // The default zone, without a formatter: making the first one is 5 to 9 ms of the 10 the free plan gives a request.
  if (timezone === "UTC") {
    const d = new Date(utcMs);
    return { year: d.getUTCFullYear(), month0: d.getUTCMonth(), day: d.getUTCDate(), weekday: d.getUTCDay() };
  }
  const parts = dateFormatterFor(timezone).formatToParts(utcMs);
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? "";
  return {
    year: Number(get("year")),
    month0: Number(get("month")) - 1,
    day: Number(get("day")),
    weekday: WEEKDAY_INDEX[get("weekday")] ?? 0,
  };
}

/** Whether the day an ISO date begins with is in the calendar. Date.parse and Date.UTC move February 29 to March 1 in silence. */
export function dayExists(iso: string): boolean {
  const m = /^(\d{4}-\d{2}-(\d{2}))/.exec(iso);
  return !m || new Date(`${m[1]}T00:00:00Z`).getUTCDate() === Number(m[2]);
}

/** An ISO date and time with an explicit UTC ("Z") or numeric offset. */
const OFFSET_DATETIME_RE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))$/i;

/**
 * The instant an ISO 8601 date and time with its own offset names, or null when it has another shape or does not exist.
 * One reading for `when`, `valid_from`, `valid_until` and `as_of`.
 */
export function msFromOffsetIso(raw: string): number | null {
  const m = OFFSET_DATETIME_RE.exec(raw);
  if (!m || !dayExists(m[1])) return null;
  // Always with the "T": with a space, Date.parse reads the year 0050 as 1950.
  const ms = Date.parse(`${m[1]}T${m[2]}`);
  return Number.isNaN(ms) ? null : ms;
}

/** Matches a bare ISO date or datetime with no offset — the two shapes this module anchors. */
const BARE_DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/;

/**
 * Parses a bare ("no offset") ISO 8601 date or datetime string and anchors it
 * in `timezone`, or null if the string is not one of those two shapes —
 * callers with an offset already (a "Z" or "+02:00") should not route
 * through this at all; msFromOffsetIso above reads those.
 */
export function zonedMsFromBareIso(raw: string, timezone: string): number | null {
  const m = BARE_DATE_TIME_RE.exec(raw);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  // Date.UTC carries a time that is out of range on to the next day. 24:00 is the end of a day.
  if (!dayExists(raw) || (h && Number.isNaN(Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${s ?? "00"}Z`)))) return null;
  return zonedTimeMs(
    Number(y), Number(mo) - 1, Number(d),
    h ? Number(h) : 0, mi ? Number(mi) : 0, s ? Number(s) : 0,
    timezone,
  );
}
