// Demand Forecast agent: data side.
// Reads the match history in data/demand_forecast_matches.csv and turns it into a compact
// demand profile: how full matches got by day of week and start time, and how holidays,
// paydays, long weekends, cricket matches and rain changed that. The profile is what Claude
// sees (not 1,000 raw rows), and it also gives a rules-only estimate when Claude is unavailable.

export const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// Public holidays after the data's window (Jun–Nov 2026). Lunar-calendar dates are approximate.
export const UPCOMING_HOLIDAYS = {
  "2026-12-25": "Christmas",
  "2027-01-01": "New Year's Day",
  "2027-01-15": "Makara Sankranti",
  "2027-01-26": "Republic Day",
  "2027-03-06": "Maha Shivaratri",
  "2027-04-07": "Ugadi",
};

// Turf Host runs outdoor turf games, so match formats come from the football and box cricket history.
export const TURF_SPORTS = ["Football", "Box cricket"];
export const SKILLS = ["Beginner", "Intermediate", "Advanced"];
const MIN_N = 8; // fewer matches than this is too thin to trust

export const dayTypeOf = (weekendOrHoliday) => (weekendOrHoliday ? "weekend/holiday" : "weekday");
export const partOf = (time) => (Number(time.slice(0, 2)) >= 16 ? "evening" : "morning");

export function parseCsv(text) {
  const [head, ...lines] = text.trim().split(/\r?\n/);
  const cols = head.split(",");
  return lines.map((line) => {
    const cells = line.split(","); // the file has no quoted commas
    return Object.fromEntries(cols.map((c, i) => [c, cells[i] ?? ""]));
  });
}

const avg = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
const fillOf = (rows) => avg(rows.map((r) => Number(r.fill_rate_pct)));
const ratio = (a, b) => {
  const x = fillOf(a), y = fillOf(b);
  return x && y ? x / y : 1;
};

export function buildProfile(rows) {
  const dayType = (r) => (r.is_weekend === "1" ? "weekend" : "weekday");

  // Fill by exact day of week + start hour, and by weekday/weekend + hour (used when a cell is thin).
  const cell = new Map();
  const add = (key, r) => (cell.get(key) ?? cell.set(key, []).get(key)).push(r);
  for (const r of rows) {
    add(`${r.day_of_week}|${r.start_time}`, r);
    add(`${dayType(r)}|${r.start_time}`, r);
  }
  const stat = (key) => {
    const rs = cell.get(key) ?? [];
    return { n: rs.length, fill: rs.length ? Math.round(fillOf(rs)) : null, high: rs.filter((r) => r.demand_level === "High").length };
  };

  const pick = (f) => rows.filter(f);
  const outdoor = pick((r) => r.venue_type === "outdoor");
  const factors = {
    holiday: ratio(pick((r) => r.is_holiday === "1"), pick((r) => r.is_holiday === "0")),
    longWeekend: ratio(pick((r) => r.is_long_weekend === "1"), pick((r) => r.is_weekend === "1" && r.is_long_weekend === "0")),
    payday: ratio(pick((r) => r.is_payday_week === "1"), pick((r) => r.is_payday_week === "0")),
    cricket: ratio(pick((r) => r.competing_event), pick((r) => !r.competing_event && Number(r.start_time.slice(0, 2)) >= 14)),
    lightRainOutdoor: ratio(outdoor.filter((r) => r.weather === "Light rain"), outdoor.filter((r) => Number(r.rain_mm) === 0)),
    heavyRainOutdoor: ratio(outdoor.filter((r) => ["Heavy rain", "Thunderstorm"].includes(r.weather)), outdoor.filter((r) => Number(r.rain_mm) === 0)),
  };

  const bySport = {};
  for (const r of rows) (bySport[r.sport] ??= []).push(r);

  // Match format and skill level: fill by kind of day (weekday vs weekend/holiday) and part of day.
  const turf = rows.filter((r) => TURF_SPORTS.includes(r.sport));
  const formats = new Map(); // "Football 5-a-side" -> players
  const fmt = new Map();
  const put = (key, r) => (fmt.get(key) ?? fmt.set(key, []).get(key)).push(r);
  for (const r of turf) {
    const f = `${r.sport} ${r.match_type}`;
    formats.set(f, Number(r.max_players));
    const b = `${dayTypeOf(r.is_weekend === "1" || r.is_holiday === "1")}|${partOf(r.start_time)}`;
    put(`${b}|format|${f}`, r);
    put(`${b}|skill|${r.skill_level}`, r);
    put(`all|${f}|${r.skill_level}`, r);
  }
  const fmtStat = (key) => {
    const rs = fmt.get(key) ?? [];
    return { n: rs.length, fill: rs.length ? Math.round(fillOf(rs)) : null };
  };

  return {
    rows: rows.length, stat, factors, formats, fmtStat,
    sports: Object.fromEntries(Object.entries(bySport).map(([k, v]) => [k, Math.round(fillOf(v))])),
  };
}

/** Rules-only pick: the format and skill level that filled best for this kind of day and time. */
export function recommendFormat(profile, date, time) {
  const c = calendarFor(date);
  const b = `${dayTypeOf(c.weekend || !!c.holiday)}|${partOf(time)}`;
  const best = (kind, options) =>
    options
      .map((o) => ({ o, ...profile.fmtStat(`${b}|${kind}|${o}`) }))
      .filter((x) => x.n >= MIN_N)
      .sort((x, y) => y.fill - x.fill)[0];
  const f = best("format", [...profile.formats.keys()]);
  const k = best("skill", SKILLS);
  return f && k ? { matchType: f.o, skill: k.o, formatFill: f.fill, skillFill: k.fill } : null;
}

/** Calendar facts for a date that the history shows matter for demand. */
export function calendarFor(date) {
  const d = new Date(`${date}T00:00:00Z`);
  const shift = (k) => { const x = new Date(d); x.setUTCDate(x.getUTCDate() + k); return x; };
  const iso = (x) => x.toISOString().slice(0, 10);
  const weekend = (x) => x.getUTCDay() === 0 || x.getUTCDay() === 6;
  const holiday = UPCOMING_HOLIDAYS[date] || "";
  const near = [-1, 0, 1].map(shift);
  const longWeekend = near.some((x) => UPCOMING_HOLIDAYS[iso(x)]) && near.some(weekend) && (holiday || weekend(d));
  return { weekday: DAY_NAMES[d.getUTCDay()], weekend: weekend(d), holiday, longWeekend: !!longWeekend, payday: d.getUTCDate() <= 7 };
}

/** Rules-only expected fill % for a slot (before weather), from the history. */
export function expectedFill(profile, date, time) {
  const c = calendarFor(date);
  let s = profile.stat(`${c.weekday}|${time}`);
  if (s.n < 6) s = profile.stat(`${c.weekend ? "weekend" : "weekday"}|${time}`);
  if (s.fill == null) return { fill: null, n: 0, calendar: c };
  let fill = s.fill;
  if (c.holiday) fill *= profile.factors.holiday;
  if (c.longWeekend) fill *= profile.factors.longWeekend;
  if (c.payday) fill *= profile.factors.payday;
  return { fill: Math.min(100, Math.round(fill)), n: s.n, calendar: c };
}

export const demandLevel = (fill) => (fill >= 90 ? "high" : fill >= 60 ? "medium" : "low");

/** The profile as short text for Claude. */
export function profileText(profile, times) {
  const pct = (x) => `${Math.round((x - 1) * 100) >= 0 ? "+" : ""}${Math.round((x - 1) * 100)}%`;
  const days = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
  const grid = days.map((d) =>
    `${d.slice(0, 3)}: ` + times.map((t) => { const s = profile.stat(`${d}|${t}`); return `${t} ${s.fill ?? "-"}%${s.n ? ` (n${s.n})` : ""}`; }).join(", ")).join("\n");
  const f = profile.factors;
  return `Match history: ${profile.rows} past pay-and-join matches in Bengaluru (Jun–Nov 2026). Average fill rate (% of spots taken) by day and start time, n = matches:
${grid}
Effects on fill rate: public holiday ${pct(f.holiday)}; long weekend vs a normal weekend ${pct(f.longWeekend)} (players travel); payday week (1st–7th) ${pct(f.payday)}; big India cricket match on TV ${pct(f.cricket)}; outdoor light rain ${pct(f.lightRainOutdoor)}; outdoor heavy rain or storm ${pct(f.heavyRainOutdoor)}.
Average fill by sport: ${Object.entries(profile.sports).map(([k, v]) => `${k} ${v}%`).join(", ")}.
Demand levels: high = 90%+ full, medium = 60–89%, low = under 60%.

Outdoor turf formats (football and box cricket history only). Average fill by kind of day and part of day (morning = before 16:00):
${["weekday", "weekend/holiday"].flatMap((d) => ["morning", "evening"].map((p) => {
    const b = `${d}|${p}`;
    const list = (kind, opts) => opts.map((o) => { const s = profile.fmtStat(`${b}|${kind}|${o}`); return `${o} ${s.fill ?? "-"}% (n${s.n})`; }).join(", ");
    return `${d} ${p}: formats: ${list("format", [...profile.formats.keys()])}; skill: ${list("skill", SKILLS)}`;
  })).join("\n")}
Format and skill combined (all days): ${[...profile.formats.keys()].flatMap((f) => SKILLS.map((k) => { const s = profile.fmtStat(`all|${f}|${k}`); return `${f} ${k} ${s.fill ?? "-"}% (n${s.n})`; })).join(", ")}.
Players per format: ${[...profile.formats].map(([f, n]) => `${f} ${n}`).join(", ")}.`;
}
