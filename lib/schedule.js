// Schedule and clock helpers shared by the plugin and the settings page server.
// The device holds 6 weekday periods (Mon-Fri) and 2 weekend periods (Sat-Sun). Each period is a
// start time and a setpoint that holds until the next period starts.

export const WEEKDAY_SLOTS = 6;
export const WEEKEND_SLOTS = 2;

// Week loop (high nibble of the mode byte, as read). Decoded on the BEOK 2026-12-17 by setting each
// option in the BEOK app. In Auto the low nibble repeats the loop code; in manual it is 0.
export const LOOPS = {
  1: { label: '12345,67', work: 'Mon–Fri', rest: 'Sat–Sun', workDays: 5 },
  2: { label: '123456,7', work: 'Mon–Sat', rest: 'Sun', workDays: 6 },
  3: { label: '1234567', work: 'Every day', rest: null, workDays: 7 },
};

/** Pick the schedule out of a full status, with plain numbers only. */
export function scheduleFromStatus(s) {
  const pick = ({ startHour, startMinute, temp }) => ({ startHour, startMinute, temp });
  return { weekDay: s.weekDay.map(pick), weekEnd: s.weekEnd.map(pick) };
}

/**
 * Check a schedule before it is written. Returns a list of problems (empty = valid).
 * minTemp/maxTemp come from the device's svl/svh limits.
 */
export function validateSchedule(sched, { minTemp = 5, maxTemp = 35 } = {}) {
  const errors = [];
  const check = (list, n, label) => {
    if (!Array.isArray(list) || list.length !== n) {
      errors.push(`${label}: expected ${n} periods`);
      return;
    }
    let prev = -1;
    list.forEach((p, i) => {
      const name = `${label} period ${i + 1}`;
      const { startHour: h, startMinute: m, temp: t } = p ?? {};
      if (!Number.isInteger(h) || h < 0 || h > 23) errors.push(`${name}: hour must be 0-23`);
      if (!Number.isInteger(m) || m < 0 || m > 59) errors.push(`${name}: minute must be 0-59`);
      if (typeof t !== 'number' || !Number.isFinite(t) || t * 2 !== Math.round(t * 2)) {
        errors.push(`${name}: temperature must be in 0.5 steps`);
      } else if (t < minTemp || t > maxTemp) {
        errors.push(`${name}: temperature must be ${minTemp}-${maxTemp}`);
      }
      const at = h * 60 + m;
      if (Number.isFinite(at)) {
        if (at <= prev) errors.push(`${name}: must start after period ${i}`);
        prev = at;
      }
    });
  };
  check(sched?.weekDay, WEEKDAY_SLOTS, 'Weekday');
  check(sched?.weekEnd, WEEKEND_SLOTS, 'Weekend');
  return errors;
}

export function sameSchedule(a, b) {
  return JSON.stringify(scheduleFromStatus(a)) === JSON.stringify(scheduleFromStatus(b));
}

/** Device day numbering: 1 = Monday ... 7 = Sunday. */
export function deviceDay(date) {
  return ((date.getDay() + 6) % 7) + 1;
}

/**
 * Seconds between the device clock (status hour/min/sec/dayofweek) and `now`, both local time,
 * across the week (so a wrong weekday counts as a big drift). Positive = device is ahead.
 */
export function clockDrift(s, now = new Date()) {
  const week = 7 * 86400;
  const dev = ((s.dayofweek - 1) * 86400) + s.hour * 3600 + s.min * 60 + s.sec;
  const ref = ((deviceDay(now) - 1) * 86400) + now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
  let d = (dev - ref) % week;
  if (d > week / 2) d -= week;
  if (d < -week / 2) d += week;
  return d;
}

/**
 * The setpoint the schedule wants right now, from a full status (device clock, week loop and
 * periods). null if the week loop is not one of the known codes.
 */
export function scheduledTemp(s) {
  const loop = LOOPS[s.loopMode];
  if (!loop || !(s.dayofweek >= 1 && s.dayofweek <= 7)) return null;
  const periodsOf = (day) => (day <= loop.workDays ? s.weekDay : s.weekEnd);
  const now = s.hour * 60 + s.min;
  const today = periodsOf(s.dayofweek);
  let current = null;
  for (const p of today) if (p.startHour * 60 + p.startMinute <= now) current = p;
  if (!current) {
    // Before today's first period: yesterday's last period still runs.
    const yesterday = periodsOf(s.dayofweek === 1 ? 7 : s.dayofweek - 1);
    current = yesterday[yesterday.length - 1];
  }
  return current.temp;
}
