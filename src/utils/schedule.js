// Scheduling helpers for church automations.
//
// A church thinks in local wall-clock time ("Sunday service at 09:00 in Lagos")
// while the servers run in UTC. Everything that decides *when* an automation
// fires — the cron job and the "Next: ..." label in the UI — goes through this
// module so the two can never disagree.
//
// Two reminder shapes are supported:
//   * leadMinutes          — relative to the service start (what the UI saves)
//   * daysBefore + atTime  — a fixed clock time some days before (older records)

const DEFAULT_TIMEZONE = 'Africa/Lagos';

// The cron job ticks every minute. A small window keeps a tick from being
// missed when the process is busy or the clock drifts; the execution record is
// still unique per day, so a re-tick can never double-send.
const DUE_WINDOW_MINUTES = 5;

const WEEKDAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const DEFAULT_START_MINUTES = 9 * 60;
const DEFAULT_REMINDER_MINUTES = 10 * 60;

const formatters = new Map();

function getFormatter(timeZone) {
  if (!formatters.has(timeZone)) {
    formatters.set(timeZone, new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
      weekday: 'short',
    }));
  }
  return formatters.get(timeZone);
}

// Accepts any IANA zone a church may have stored, falling back to Lagos for
// typos or old data rather than throwing on every scheduler tick.
function resolveTimeZone(timeZone) {
  const zone = typeof timeZone === 'string' && timeZone.trim() ? timeZone.trim() : DEFAULT_TIMEZONE;
  if (formatters.has(zone)) return zone;
  try {
    getFormatter(zone);
    return zone;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

// The wall-clock parts of `date` in a church's timezone.
function getZonedParts(date, timeZone) {
  const zone = resolveTimeZone(timeZone);
  const parts = {};
  for (const part of getFormatter(zone).formatToParts(date)) {
    parts[part.type] = part.value;
  }
  const hour = Number(parts.hour) % 24;
  const minute = Number(parts.minute);
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour,
    minute,
    second: Number(parts.second),
    minutes: hour * 60 + minute,
    dayOfWeek: WEEKDAY_INDEX[parts.weekday] ?? 0,
    date: `${parts.year}-${parts.month}-${parts.day}`,
  };
}

function parseTime(value, fallbackMinutes = 0) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim());
  if (!match) return fallbackMinutes;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return fallbackMinutes;
  return hours * 60 + minutes;
}

function formatMinutes(totalMinutes) {
  const safe = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  const hours = String(Math.floor(safe / 60)).padStart(2, '0');
  const minutes = String(safe % 60).padStart(2, '0');
  return `${hours}:${minutes}`;
}

function clampDayOfWeek(value) {
  const day = Number(value);
  return Number.isInteger(day) && day >= 0 && day <= 6 ? day : 0;
}

function getReminderConfig(automation) {
  const reminder = automation?.reminder || {};
  const rawLead = reminder.leadMinutes;
  const lead = Number(rawLead);
  const hasLead = rawLead !== null && rawLead !== undefined && Number.isFinite(lead) && lead >= 0;
  const rawDays = Number(reminder.daysBefore);

  return {
    mode: hasLead ? 'relative' : 'fixed',
    leadMinutes: hasLead ? Math.round(lead) : null,
    daysBefore: Number.isFinite(rawDays) && rawDays >= 0 ? Math.round(rawDays) : 1,
    atTime: reminder.atTime || formatMinutes(DEFAULT_REMINDER_MINUTES),
  };
}

// Which day + minute (in the church's timezone) the reminder should go out.
function scheduleTarget(automation) {
  const serviceDay = clampDayOfWeek(automation?.dayOfWeek);
  const serviceStart = parseTime(automation?.startTime, DEFAULT_START_MINUTES);
  const config = getReminderConfig(automation);

  if (config.mode === 'relative') {
    let dayShift = 0;
    let minutes = serviceStart - config.leadMinutes;
    while (minutes < 0) {
      minutes += 1440;
      dayShift -= 1;
    }
    while (minutes >= 1440) {
      minutes -= 1440;
      dayShift += 1;
    }
    return { dayOfWeek: ((serviceDay + dayShift) % 7 + 7) % 7, minutes };
  }

  return {
    dayOfWeek: ((serviceDay - config.daysBefore) % 7 + 7) % 7,
    minutes: parseTime(config.atTime, DEFAULT_REMINDER_MINUTES),
  };
}

// Is this automation due in the current tick? `occurrenceDate` is the local
// date of the send, used as the unique key so an occurrence runs once.
function getDueState(now, automation) {
  if (automation?.trigger !== 'schedule' || automation?.status === 'paused') {
    return { due: false, occurrenceDate: null };
  }

  const local = getZonedParts(now, automation.timezone);
  const target = scheduleTarget(automation);
  const diff = local.minutes - target.minutes;
  const due = local.dayOfWeek === target.dayOfWeek && diff >= 0 && diff < DUE_WINDOW_MINUTES;

  return { due, occurrenceDate: local.date };
}

function formatDisplayDate(dateStr) {
  const date = new Date(`${dateStr}T00:00:00Z`);
  return date.toLocaleDateString('en-NG', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
}

// Convert a wall-clock date/time in a zone to the matching UTC instant.
// Two passes so zones with a nearby DST boundary still land correctly.
function zonedWallClockToUtc(dateStr, timeStr, timeZone) {
  const zone = resolveTimeZone(timeZone);
  const [year, month, day] = dateStr.split('-').map(Number);
  const minutes = parseTime(timeStr);
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  const naive = Date.UTC(year, month - 1, day, hour, minute);

  const offsetAt = (instantMs) => {
    const parts = getZonedParts(new Date(instantMs), zone);
    const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    return asUtc - Math.floor(instantMs / 1000) * 1000;
  };

  const guess = naive - offsetAt(naive);
  return new Date(naive - offsetAt(guess));
}

// The next time this automation will send, for the "Next: ..." label.
function getNextRun(now, automation) {
  if (automation?.trigger !== 'schedule' || automation?.status === 'paused') return null;

  const local = getZonedParts(now, automation.timezone);
  const target = scheduleTarget(automation);
  let daysAhead = (target.dayOfWeek - local.dayOfWeek + 7) % 7;
  if (daysAhead === 0 && local.minutes >= target.minutes) daysAhead = 7;

  const base = new Date(`${local.date}T00:00:00Z`);
  base.setUTCDate(base.getUTCDate() + daysAhead);
  const date = base.toISOString().slice(0, 10);
  const time = formatMinutes(target.minutes);

  return {
    date,
    time,
    at: zonedWallClockToUtc(date, time, automation.timezone).toISOString(),
    display: `${formatDisplayDate(date)} · ${time}`,
  };
}

module.exports = {
  DEFAULT_TIMEZONE,
  DUE_WINDOW_MINUTES,
  getZonedParts,
  parseTime,
  formatMinutes,
  getReminderConfig,
  scheduleTarget,
  getDueState,
  getNextRun,
  zonedWallClockToUtc,
};
