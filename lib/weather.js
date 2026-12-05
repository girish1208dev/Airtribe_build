// Weather data for /api/schedule, with fallbacks so a hosted server keeps working.
//
// Open-Meteo is the main source (free, no key). Its free tier limits requests per IP address,
// and shared cloud servers (e.g. Render's free plan) can hit that limit because many apps share
// one outgoing IP. So:
//  - common cities have built-in coordinates (no place lookup needed),
//  - results are cached (places for a day, forecasts for 15 minutes),
//  - if Open-Meteo refuses, the forecast comes from MET Norway (api.met.no, free, no key) and
//    place search from OpenStreetMap Nominatim. Both ask callers to identify themselves.

const UA = "TurfHost/1.0 (+https://github.com/girish1208dev/Airtribe_build)";
const TIMEOUT_MS = 12_000;

// City -> [lat, lon]. All in India (time zone Asia/Kolkata).
const CITIES = {
  bengaluru: [12.97194, 77.59369], bangalore: [12.97194, 77.59369], mumbai: [19.07283, 72.88261],
  delhi: [28.65195, 77.23149], "new delhi": [28.63576, 77.22445], chennai: [13.08784, 80.27847],
  hyderabad: [17.38405, 78.45636], pune: [18.51957, 73.85535], kolkata: [22.56263, 88.36304],
  ahmedabad: [23.02579, 72.58727], kochi: [9.93988, 76.26022], mysuru: [12.29791, 76.63925],
  mysore: [12.29791, 76.63925], mangaluru: [12.91723, 74.85603], jaipur: [26.91962, 75.78781],
  goa: [15.49093, 73.82785], coimbatore: [11.00555, 76.96612], chandigarh: [30.73629, 76.7884],
  lucknow: [26.83928, 80.92313], indore: [22.71792, 75.8333], noida: [28.58, 77.33], gurugram: [28.4601, 77.02635],
};

const placeCache = new Map(); // query -> { at, value }
const forecastCache = new Map(); // "lat,lon" -> { at, value }
const cached = (map, key, ttl) => {
  const hit = map.get(key);
  return hit && Date.now() - hit.at < ttl ? hit.value : undefined;
};

async function getJson(url, label) {
  const res = await fetch(url, { headers: { "user-agent": UA, accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${label} HTTP ${res.status}`);
  return res.json();
}

// ---------- Places ----------

const title = (s) => s.replace(/\b\w/g, (c) => c.toUpperCase());

async function openMeteoPlace(q, countryCode) {
  const url = new URL("https://geocoding-api.open-meteo.com/v1/search");
  url.search = new URLSearchParams({ name: q, count: "1", language: "en", format: "json", ...(countryCode && { countryCode }) });
  const r = (await getJson(url, "Open-Meteo geocoding")).results?.[0];
  return r && { name: r.name, label: [r.name, r.admin1, r.country].filter(Boolean).join(", "), latitude: r.latitude, longitude: r.longitude, timezone: r.timezone };
}

async function nominatimPlace(q, countryCode) {
  const url = new URL("https://nominatim.openstreetmap.org/search");
  url.search = new URLSearchParams({ q, format: "jsonv2", limit: "1", addressdetails: "1", "accept-language": "en", ...(countryCode && { countrycodes: countryCode.toLowerCase() }) });
  const r = (await getJson(url, "Nominatim"))[0];
  if (!r) return null;
  const a = r.address || {};
  const name = r.name || q;
  return {
    name, label: [name, a.state, a.country].filter(Boolean).join(", "),
    latitude: Number(r.lat), longitude: Number(r.lon),
    timezone: a.country_code === "in" ? "Asia/Kolkata" : undefined,
  };
}

async function lookup(q) {
  const errors = [];
  for (const source of [openMeteoPlace, nominatimPlace]) {
    try {
      // Organizers are India-first: search India, then worldwide.
      const hit = (await source(q, "IN")) || (await source(q));
      if (hit) return hit;
      return null; // the service answered: nothing found
    } catch (e) {
      errors.push(e.message);
    }
  }
  throw new Error(`Place search failed: ${errors.join("; ")}`);
}

/** "Whitefield, Bengaluru" style input: try the whole text, then each part. */
export async function findPlace(query) {
  const key = query.toLowerCase().trim();
  const hit = cached(placeCache, key, 24 * 3600_000);
  if (hit !== undefined) return hit;

  let place = null;
  const city = CITIES[key];
  if (city) {
    place = { name: title(key), label: `${title(key)}, India`, latitude: city[0], longitude: city[1], timezone: "Asia/Kolkata" };
  } else {
    const tries = [query, ...query.split(",").map((s) => s.trim())].filter(Boolean);
    for (const q of tries) {
      place = await lookup(q);
      if (place) break;
    }
  }
  if (place) placeCache.set(key, { at: Date.now(), value: place });
  return place;
}

// ---------- Forecast ----------
// Shape: { hours: [{ time: "YYYY-MM-DDTHH:00" local, tempC, feelsC, rainChance, rainMm, code, gustKmh }],
//          now: "YYYY-MM-DDTHH:mm" local, timezone, provider }

async function openMeteoForecast(place, days) {
  const url = new URL("https://api.open-meteo.com/v1/forecast");
  url.search = new URLSearchParams({
    latitude: String(place.latitude), longitude: String(place.longitude),
    hourly: "temperature_2m,apparent_temperature,precipitation_probability,precipitation,weather_code,wind_gusts_10m",
    timezone: place.timezone || "auto", forecast_days: String(days), wind_speed_unit: "kmh",
  });
  const data = await getJson(url, "Open-Meteo forecast");
  const h = data.hourly;
  const n = (arr, i) => arr?.[i] ?? 0;
  return {
    provider: "Open-Meteo",
    timezone: data.timezone,
    now: new Date(Date.now() + data.utc_offset_seconds * 1000).toISOString().slice(0, 16),
    hours: h.time.map((time, i) => ({
      time,
      tempC: n(h.temperature_2m, i), feelsC: n(h.apparent_temperature, i),
      rainChance: n(h.precipitation_probability, i), rainMm: n(h.precipitation, i),
      code: n(h.weather_code, i), gustKmh: n(h.wind_gusts_10m, i),
    })),
  };
}

// MET Norway symbol codes -> WMO weather codes (the scale Open-Meteo uses).
function symbolToCode(symbol = "") {
  const s = symbol.replace(/_(day|night|polartwilight)$/, "");
  if (s.includes("thunder")) return 95;
  if (s.includes("snow") || s.includes("sleet")) return 71;
  if (s === "heavyrain") return 65;
  if (s === "heavyrainshowers") return 82;
  if (s === "rain") return 63;
  if (s === "rainshowers") return 81;
  if (s === "lightrain") return 61;
  if (s === "lightrainshowers") return 80;
  if (s === "fog") return 45;
  if (s === "cloudy") return 3;
  if (s === "partlycloudy") return 2;
  if (s === "fair") return 1;
  return 0;
}

// Local wall-clock "YYYY-MM-DDTHH:mm" for a UTC instant in a time zone.
function localTime(date, timeZone) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(date).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

async function metNorwayForecast(place, days) {
  const url = `https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=${place.latitude.toFixed(4)}&lon=${place.longitude.toFixed(4)}`;
  const data = await getJson(url, "MET Norway forecast");
  // Without a known zone, approximate one from longitude (Etc/GMT signs are inverted).
  let tz = place.timezone;
  if (!tz) {
    const off = Math.round(place.longitude / 15);
    tz = off === 0 ? "UTC" : `Etc/GMT${off > 0 ? "-" : "+"}${Math.abs(off)}`;
  }

  // Entries are hourly for ~2.5 days, then every 6 hours. Expand to hourly by carrying the
  // latest entry forward; spread 6-hour rain totals evenly.
  const series = data.properties.timeseries.map((t) => {
    const d = t.data, inst = d.instant.details;
    const next = d.next_1_hours || d.next_6_hours || d.next_12_hours;
    const span = d.next_1_hours ? 1 : d.next_6_hours ? 6 : 12;
    const mm = (next?.details?.precipitation_amount ?? 0) / span;
    const prob = next?.details?.probability_of_precipitation;
    return {
      at: Date.parse(t.time), span,
      tempC: inst.air_temperature, feelsC: inst.apparent_air_temperature ?? inst.air_temperature,
      rainMm: mm,
      // MET's compact data often has no rain probability; estimate one from the amount.
      rainChance: prob ?? (mm >= 0.5 ? 70 : mm > 0 ? 40 : 5),
      code: symbolToCode(next?.summary?.symbol_code),
      gustKmh: (inst.wind_speed_of_gust ?? inst.wind_speed * 1.5) * 3.6,
    };
  });
  const hours = [];
  const end = Date.now() + days * 24 * 3600_000;
  for (let i = 0; i < series.length; i++) {
    const s = series[i];
    const stop = Math.min(series[i + 1]?.at ?? s.at + s.span * 3600_000, end);
    for (let t = s.at; t < stop; t += 3600_000) {
      const { at, span, ...w } = s;
      hours.push({ time: localTime(new Date(t), tz).slice(0, 13) + ":00", ...w });
    }
  }
  return { provider: "MET Norway", timezone: tz, now: localTime(new Date(), tz), hours };
}

export async function getForecast(place, days) {
  const key = `${place.latitude.toFixed(3)},${place.longitude.toFixed(3)}`;
  const hit = cached(forecastCache, key, 15 * 60_000);
  if (hit) return hit;
  const errors = [];
  for (const source of [openMeteoForecast, metNorwayForecast]) {
    try {
      const value = await source(place, days);
      forecastCache.set(key, { at: Date.now(), value });
      return value;
    } catch (e) {
      errors.push(e.message);
    }
  }
  throw new Error(`Forecast failed: ${errors.join("; ")}`);
}

export function describe(code) {
  if (code === 0) return "Clear sky";
  if (code <= 2) return "Partly cloudy";
  if (code === 3) return "Overcast";
  if (code === 45 || code === 48) return "Fog";
  if (code >= 51 && code <= 57) return "Drizzle";
  if (code >= 61 && code <= 67) return code >= 65 ? "Heavy rain" : "Rain";
  if (code >= 71 && code <= 77) return "Snow";
  if (code >= 80 && code <= 82) return code === 82 ? "Violent rain showers" : "Rain showers";
  if (code >= 95) return "Thunderstorm";
  return "Cloudy";
}
