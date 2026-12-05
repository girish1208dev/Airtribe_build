// Cloudflare Pages Function (also run by server.js on Render): POST /api/schedule
// Body: { "place": "Bengaluru" }  (optional; defaults to Bengaluru)
//
// Two agents decide the slots shown in "Schedule a match":
// - Weather: the place's real hourly forecast from Open-Meteo (free, no key).
// - Demand Forecast: the match history in data/demand_forecast_matches.csv, summarized
//   into fill rates by day and time plus holiday, payday and rain effects (lib/demand.js).
// Claude weighs both and picks, for each of the next 7 days, the slot most likely to fill
// with playable weather. If Claude is unavailable, fixed rules make the same choice from the
// same data, and the response says so.
import Anthropic from "@anthropic-ai/sdk";
import { buildProfile, calendarFor, demandLevel, expectedFill, parseCsv, profileText, recommendFormat, SKILLS } from "../../lib/demand.js";

const GEOCODE_URL = "https://geocoding-api.open-meteo.com/v1/search";
const FORECAST_URL = "https://api.open-meteo.com/v1/forecast";
const DEMAND_CSV_PATH = "/data/demand_forecast_matches.csv";
const DAYS = 7;
// Start times that appear in the match history, minus the rarely played midday ones.
const TIMES = ["06:00", "07:00", "09:00", "16:00", "18:00", "19:00", "20:00", "21:00"];
const RATINGS = ["good", "moderate", "bad"];
const LEVELS = ["high", "medium", "low"];
// Used when the demand data can't be read.
const DEFAULT_FORMATS = new Map([["Football 5-a-side", 12], ["Football 7-a-side", 16], ["Box cricket 6-a-side", 14], ["Box cricket 8-a-side", 18]]);

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

// ---------- Demand data ----------

let profilePromise = null;

// server.js passes the CSV text in env.DEMAND_CSV; on Cloudflare Pages it is read from the static assets.
async function loadProfile(request, env) {
  profilePromise ??= (async () => {
    let text = env.DEMAND_CSV;
    if (!text && env.ASSETS) {
      const res = await env.ASSETS.fetch(new URL(DEMAND_CSV_PATH, request.url));
      if (res.ok) text = await res.text();
    }
    if (!text) throw new Error("demand data not found");
    return buildProfile(parseCsv(text));
  })();
  try {
    return await profilePromise;
  } catch (e) {
    profilePromise = null; // try again on the next request
    console.error("schedule: demand data unavailable:", e.message);
    return null;
  }
}

// ---------- Open-Meteo ----------

async function geocode(name, countryCode) {
  const url = new URL(GEOCODE_URL);
  url.search = new URLSearchParams({ name, count: "1", language: "en", format: "json", ...(countryCode && { countryCode }) });
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Place search failed (${res.status})`);
  const r = (await res.json()).results?.[0];
  return r && { name: r.name, label: [r.name, r.admin1, r.country].filter(Boolean).join(", "), latitude: r.latitude, longitude: r.longitude };
}

// Organizers are India-first. "Whitefield, Bengaluru" style input: try the whole text, then each part.
async function findPlace(query) {
  const tries = [query, ...query.split(",").map((s) => s.trim())].filter(Boolean);
  for (const q of tries) {
    const hit = (await geocode(q, "IN")) || (await geocode(q));
    if (hit) return hit;
  }
  return null;
}

const FIELDS = ["temperature_2m", "apparent_temperature", "precipitation_probability", "precipitation", "weather_code", "wind_gusts_10m"];

async function forecast(place) {
  const url = new URL(FORECAST_URL);
  url.search = new URLSearchParams({
    latitude: String(place.latitude), longitude: String(place.longitude),
    hourly: FIELDS.join(","), timezone: "auto", forecast_days: String(DAYS + 1), wind_speed_unit: "kmh",
  });
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Weather forecast failed (${res.status})`);
  const data = await res.json();
  const h = data.hourly;
  const n = (arr, i) => arr?.[i] ?? 0;
  const hours = h.time.map((time, i) => ({
    time,
    tempC: n(h.temperature_2m, i), feelsC: n(h.apparent_temperature, i),
    rainChance: n(h.precipitation_probability, i), rainMm: n(h.precipitation, i),
    code: n(h.weather_code, i), gustKmh: n(h.wind_gusts_10m, i),
  }));
  // "Now" in the venue's own time zone, as YYYY-MM-DDTHH:mm.
  const now = new Date(Date.now() + data.utc_offset_seconds * 1000).toISOString().slice(0, 16);
  return { hours, now, timezone: data.timezone };
}

function describe(code) {
  if (code === 0) return "Clear sky";
  if (code <= 2) return "Partly cloudy";
  if (code === 3) return "Overcast";
  if (code === 45 || code === 48) return "Fog";
  if (code >= 51 && code <= 57) return "Drizzle";
  if (code >= 61 && code <= 67) return code >= 65 ? "Heavy rain" : "Rain";
  if (code >= 80 && code <= 82) return code === 82 ? "Violent rain showers" : "Rain showers";
  if (code >= 95) return "Thunderstorm";
  return "Cloudy";
}

// ---------- Slots ----------

function buildSlots({ hours, now }, profile) {
  const index = new Map(hours.map((h, i) => [h.time, i]));
  const today = now.slice(0, 10);
  const dates = Array.from({ length: DAYS }, (_, d) => {
    const day = new Date(`${today}T00:00:00Z`);
    day.setUTCDate(day.getUTCDate() + d);
    return day.toISOString().slice(0, 10);
  });
  const slots = [];
  for (const date of dates) {
    for (const time of TIMES) {
      const start = `${date}T${time}`;
      const i = index.get(start);
      if (start <= now || i === undefined) continue;
      const h = hours[i];
      const rainBefore = hours.slice(Math.max(0, i - 3), i).reduce((s, x) => s + x.rainMm, 0);
      const demand = profile ? expectedFill(profile, date, time) : { fill: null, n: 0, calendar: calendarFor(date) };
      slots.push({
        date, time,
        condition: describe(h.code), thunderstorm: h.code >= 95,
        tempC: Math.round(h.tempC), feelsC: Math.round(h.feelsC),
        rainChance: h.rainChance, rainMm: Math.round(h.rainMm * 10) / 10,
        rainBefore3hMm: Math.round(rainBefore * 10) / 10, gustKmh: Math.round(h.gustKmh),
        histFill: demand.fill, histN: demand.n, calendar: demand.calendar,
      });
    }
  }
  return { dates, slots };
}

// ---------- Fixed rules (fallback and safety check) ----------

function ruleRating(s) {
  if (s.thunderstorm || s.rainChance >= 70 || s.rainMm >= 2 || s.rainBefore3hMm >= 5 || s.gustKmh >= 65 || s.feelsC >= 41) return "bad";
  if (s.rainChance >= 40 || s.rainMm >= 0.5 || s.rainBefore3hMm >= 1 || s.gustKmh >= 45 || s.feelsC >= 35) return "moderate";
  return "good";
}

// Rain keeps players away from outdoor turfs; the history shows the size of the drop.
function ruleFill(s, profile) {
  if (s.histFill == null) return null;
  const w = ruleRating(s);
  const f = profile?.factors;
  const k = w === "bad" ? f?.heavyRainOutdoor ?? 0.5 : w === "moderate" ? f?.lightRainOutdoor ?? 0.8 : 1;
  return Math.min(100, Math.round(s.histFill * k));
}

function ruleReason(s, fill) {
  const c = s.calendar;
  const why = c.holiday ? `${c.holiday} holiday` : c.payday ? "payday week" : `${c.weekday} ${Number(s.time.slice(0, 2)) >= 16 ? "evenings" : "mornings"}`;
  const weather = ruleRating(s) === "good" ? "dry weather" : `${s.condition.toLowerCase()} risk`;
  return fill == null ? `${s.condition}, ${s.tempC}°C.` : `${why} usually fill ~${s.histFill}%; ${weather}.`;
}

function pickByRules(daySlots, profile) {
  const score = (s) => (ruleFill(s, profile) ?? 50) - (ruleRating(s) === "bad" ? 100 : 0);
  return [...daySlots].sort((a, b) => score(b) - score(a))[0];
}

// ---------- Claude ----------

const SYSTEM = `You are the scheduling agent for Turf Host, which helps organizers run casual pay-and-join football and box cricket matches on outdoor turfs in India.
You combine two inputs:
1. Demand Forecast: a summary of the organizer network's past matches (fill rates by day and start time, and how holidays, paydays, long weekends, cricket matches and rain changed them).
2. Weather: the real hourly forecast for each candidate 1-hour slot over the next 7 days.

For each date, pick the single slot most likely to fill up with playable weather. Base the expected fill on the historical rate for that weekday and time, adjusted for the date's calendar (holiday, long weekend, payday week) and the forecast (rain cuts outdoor turnout).
Weather rating: good = dry and comfortable; moderate = playable with a real concern (rain chance about 40-69%, light rain, wet turf, strong gusts, feels-like 35°C+); bad = should not be played outdoors (thunderstorm, rain chance 70%+, heavy rain, dangerous heat or wind). Never pick a bad-weather slot if the day has a playable one.
Demand level from expected fill: high = 90%+, medium = 60-89%, low = under 60%.
Then choose the match format and skill level for that slot: the combination that filled best in the history for that kind of day (weekday vs weekend/holiday) and part of day, using the format and skill tables. Prefer formats and skill levels with enough matches behind them (n of 8 or more).
The reason is one short sentence (under 18 words) a host reads at a glance, naming the demand, format/skill and weather facts that decided it.`;

const schemaFor = (formats) => ({
  type: "object",
  properties: {
    days: {
      type: "array",
      items: {
        type: "object",
        properties: {
          date: { type: "string", description: "YYYY-MM-DD, one of the given dates" },
          time: { type: "string", description: "HH:mm, one of the given slots for that date" },
          match_type: { type: "string", enum: formats },
          skill: { type: "string", enum: SKILLS },
          expected_fill_pct: { type: "integer", description: "Expected % of spots filled, 0-100" },
          demand: { type: "string", enum: LEVELS },
          weather: { type: "string", enum: RATINGS },
          reason: { type: "string" },
        },
        required: ["date", "time", "match_type", "skill", "expected_fill_pct", "demand", "weather", "reason"],
        additionalProperties: false,
      },
    },
  },
  required: ["days"],
  additionalProperties: false,
});

async function planWithClaude(apiKey, placeLabel, slots, profile, formats) {
  const client = new Anthropic({ apiKey });
  const day = (s) => {
    const c = s.calendar;
    return [c.weekday, c.holiday && `holiday: ${c.holiday}`, c.longWeekend && "long weekend", c.payday && "payday week"].filter(Boolean).join(", ");
  };
  const rows = slots.map((s) =>
    `${s.date} (${day(s)}) ${s.time} | history ${s.histFill ?? "?"}% full (n=${s.histN}) | ${s.condition}, ${s.tempC}°C feels ${s.feelsC}°C, rain ${s.rainChance}% / ${s.rainMm} mm, rain 3h before ${s.rainBefore3hMm} mm, gusts ${s.gustKmh} km/h`).join("\n");
  const demand = profile ? profileText(profile, TIMES) : "Demand history is unavailable; judge demand from general patterns (evenings and weekends fill best).";
  const response = await client.beta.messages.create({
    model: "claude-opus-5-5",
    max_tokens: 6000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "low", format: { type: "json_schema", schema: schemaFor([...formats.keys()]) } },
    system: SYSTEM,
    messages: [{ role: "user", content: `${demand}\n\nLocation: ${placeLabel}\nCandidate slots (local time):\n${rows}` }],
  });
  const text = response.content.find((b) => b.type === "text")?.text;
  if (response.stop_reason !== "end_turn" || !text) throw new Error(`No usable answer (${response.stop_reason})`);
  return JSON.parse(text).days;
}

// ---------- Handler ----------

export async function onRequestPost({ request, env }) {
  let body = {};
  try { body = await request.json(); } catch { /* empty body: use defaults */ }
  const query = typeof body.place === "string" && body.place.trim() ? body.place.trim().slice(0, 80) : "Bengaluru";

  let place, fc;
  try {
    place = await findPlace(query);
    if (!place) return json({ error: `Couldn't find "${query}". Try a city name, e.g. Bengaluru.` }, 404);
    fc = await forecast(place);
  } catch {
    return json({ error: "The weather service is not responding. Try again in a minute." }, 502);
  }

  const profile = await loadProfile(request, env);
  const { dates, slots } = buildSlots(fc, profile);
  const byDate = (d) => slots.filter((s) => s.date === d);
  const formats = profile?.formats ?? DEFAULT_FORMATS;

  let picks = null;
  if (env.ANTHROPIC_API_KEY) {
    try { picks = await planWithClaude(env.ANTHROPIC_API_KEY, place.label, slots, profile, formats); } catch (e) { console.error("schedule: Claude failed:", e.message); }
  }

  const days = [];
  for (const date of dates) {
    const options = byDate(date);
    if (!options.length) continue; // e.g. today after the last slot
    const ai = picks?.find((p) => p.date === date);
    let slot = ai && options.find((s) => s.time === ai.time);
    let weather, reason, fill, demand, matchType, skill;
    if (slot && RATINGS.includes(ai.weather) && LEVELS.includes(ai.demand) && formats.has(ai.match_type) && SKILLS.includes(ai.skill)) {
      matchType = ai.match_type;
      skill = ai.skill;
      weather = ai.weather;
      fill = Math.max(0, Math.min(100, Math.round(ai.expected_fill_pct)));
      demand = demandLevel(fill); // keep the level consistent with the number
      reason = String(ai.reason).slice(0, 180);
      // Safety net: never let a thunderstorm or near-certain rain show as good weather.
      if (ruleRating(slot) === "bad" && weather === "good") weather = "bad";
    } else {
      slot = pickByRules(options, profile);
      weather = ruleRating(slot);
      fill = ruleFill(slot, profile);
      demand = fill == null ? null : demandLevel(fill);
      reason = ruleReason(slot, fill);
      const rec = profile && recommendFormat(profile, date, slot.time);
      matchType = rec?.matchType ?? "Football 5-a-side";
      skill = rec?.skill ?? "Intermediate";
    }
    days.push({
      date, time: slot.time, matchType, skill, players: formats.get(matchType) ?? null,
      demand, expectedFill: fill, weather, reason,
      holiday: slot.calendar.holiday || null, condition: slot.condition, tempC: slot.tempC, rainChance: slot.rainChance,
    });
  }

  return json({
    place: place.label,
    // Coordinates and time zone let the dashboard's verify page check the same spot.
    venue: { ...place, timezone: fc.timezone },
    source: picks ? "claude" : "rules",
    demandData: !!profile,
    days,
  });
}
