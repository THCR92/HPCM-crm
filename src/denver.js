// Shop time (America/Denver), daylight saving included (Tyler 2026-12-23). Dates are 'YYYY-MM-DD'
// strings of the shop's calendar; times are real instants (Date).
const TZ = 'America/Denver';
const parts = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', weekday: 'short',
});
const WEEKDAY = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

// The shop's calendar date, clock and weekday at an instant.
function local(d) {
  const p = Object.fromEntries(parts.formatToParts(new Date(d)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, weekday: WEEKDAY[p.weekday], hour: Number(p.hour), minute: Number(p.minute) };
}
const today = (now = new Date()) => local(now).date;

// The instant a shop clock time happens on a shop date. On the spring-forward day a time in the
// skipped hour moves on an hour; on fall-back the first 1:xx is used.
function at(date, time = '00:00') {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = String(time).split(':').map(Number);
  const want = Date.UTC(y, m - 1, d, hh, mm);
  let guess = want + 7 * 3600000;                     // MST
  for (let i = 0; i < 3; i += 1) {
    const l = local(guess);
    const [ly, lm, ld] = l.date.split('-').map(Number);
    const got = Date.UTC(ly, lm - 1, ld, l.hour, l.minute);
    if (got === want) return new Date(guess);
    guess += want - got;
  }
  return new Date(guess);
}

function addDays(date, n) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
const weekday = (date) => new Date(`${date}T12:00:00Z`).getUTCDay();
const startOfWeek = (date) => addDays(date, -((weekday(date) + 6) % 7));   // Monday

module.exports = { TZ, local, today, at, addDays, weekday, startOfWeek };
