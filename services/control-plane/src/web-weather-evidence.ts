/** Keep location, observations and dated forecasts separate when projecting a large weather receipt. */
export const WEB_SOURCE_INTERPRETATION_GUIDANCE = "For comparisons, verify that each source represents the requested place and date; inspect returned location/country/coordinates rather than trusting the requested URL. Separate current observations from daily forecasts and source retrieval time; never apply one observation's humidity to an entire day or infer perceived heat from humidity alone. Preserve distinctions such as haze/smoke versus fog, and low rain probability versus guaranteed no rain. Cite registered source labels such as [S1] or the exact retrieved URL including query parameters. Do not shorten a source URL or claim that a third-party forecast is an official city-wide observation.";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function list(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
function text(value: unknown): string | undefined { return typeof value === "string" ? value.slice(0, 160) : undefined; }
function label(value: unknown): string | undefined { return text(record(list(value)[0]).value); }
function number(value: unknown): number | undefined {
  if (typeof value !== "number" && !(typeof value === "string" && /^-?\d+(?:\.\d+)?$/u.test(value))) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function compactWeatherEvidence(content: Record<string, unknown>): Record<string, unknown> | null {
  if (content.ok !== true || typeof content.content !== "string" || content.content.length > 500_000 || content.truncated === true) return null;
  let location: string;
  try {
    const url = new URL(String(content.url || ""));
    if (url.hostname !== "wttr.in" || url.searchParams.get("format") !== "j1") return null;
    location = decodeURIComponent(url.pathname.slice(1)).slice(0, 160);
  } catch { return null; }
  let body: Record<string, unknown>;
  try { body = record(JSON.parse(content.content)); } catch { return null; }
  const observation = record(list(body.current_condition)[0]);
  const area = record(list(body.nearest_area)[0]);
  const forecasts = list(body.weather).slice(0, 3).flatMap(value => {
    const day = record(value);
    if (typeof day.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(day.date)) return [];
    return [{ date: day.date, min_c: number(day.mintempC), max_c: number(day.maxtempC), uv_index: number(day.uvIndex),
      hourly: list(day.hourly).slice(0, 24).map(value => {
        const hour = record(value);
        return { time: text(hour.time), condition: label(hour.weatherDesc), humidity_percent: number(hour.humidity),
          rain_probability_percent: number(hour.chanceofrain), fog_probability_percent: number(hour.chanceoffog),
          feels_like_c: number(hour.FeelsLikeC) };
      }) }];
  });
  if (!forecasts.length || !Object.keys(area).length || !Object.keys(observation).length) return null;
  return {
    requested_location: location,
    returned_location: { name: label(area.areaName), country: label(area.country), region: label(area.region),
      latitude: number(area.latitude), longitude: number(area.longitude) },
    location_scope: "Source representative location; verify its country and coordinates before treating it as the requested city's forecast.",
    current_observation: { observation_time_raw: text(observation.observation_time), timezone: "Not specified in the observation_time field",
      temperature_c: number(observation.temp_C), feels_like_c: number(observation.FeelsLikeC),
      humidity_percent: number(observation.humidity), condition: label(observation.weatherDesc), uv_index: number(observation.uvIndex) },
    forecasts,
  };
}
