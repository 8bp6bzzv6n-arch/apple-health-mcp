import { and, asc, eq, gte, lt } from "drizzle-orm";
import { metricSamples, workouts } from "@/db/schema";
import { parseHaeDate } from "@/lib/hae-date";

// Per-kilometre splits for one workout. Distance, time and heart rate come from
// the watch's own splits when the export contains them; otherwise they are
// computed from the GPS route. Elevation always comes from the route.
// Coordinates are only used for the calculation and are never returned.

type Point = { t: number; lat: number; lon: number; alt: number | null };
type Sample = { from: number; to: number; v: number };
type Segment = { from: number; seconds: number; length: number; paused: number };
type Km = {
  start: number; end: number; m: number; moving: number;
  avgHr: number | null; minHr: number | null; maxHr: number | null; energy: number | null;
};

const MAX_SAMPLE_MS = 60_000; // workout series are grouped per second or per minute
const MAX_GPS_ERROR_M = 50;

const KM_METRICS = {
  strideLength: "running_stride_length",
  verticalOscillation: "running_vertical_oscillation",
  groundContactTime: "running_ground_contact_time",
  runningPower: "running_power",
  physicalEffort: "physical_effort",
} as const;

const METRES: Record<string, number> = { km: 1000, mi: 1609.344, m: 1, ft: 0.3048 };

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function time(v: unknown): number | null {
  if (typeof v !== "string") return null;
  try {
    return parseHaeDate(v).getTime();
  } catch {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
}

// A workout value object ({ qty, units }) converted to metres.
function metresOf(v: any): number | null {
  return finite(v?.qty) && METRES[v.units] ? v.qty * METRES[v.units] : null;
}

function parseRoute(route: unknown): Point[] {
  if (!Array.isArray(route)) return [];
  const points: Point[] = [];
  for (const p of route as Record<string, unknown>[]) {
    const lat = p?.latitude ?? p?.lat;
    const lon = p?.longitude ?? p?.lon;
    const t = time(p?.timestamp ?? p?.date);
    const error = p?.horizontalAccuracy;
    if (finite(error) && error > MAX_GPS_ERROR_M) continue;
    if (finite(lat) && finite(lon) && t != null) {
      points.push({ t, lat, lon, alt: finite(p.altitude) ? p.altitude : null });
    }
  }
  return points.sort((a, b) => a.t - b.t);
}

function distance(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lon - a.lon) * rad) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

// Turn timestamped values into intervals. The interval width follows the export's
// grouping (the smallest common gap) and is clipped to the workout itself.
function intervals(points: { t: number; v: number }[], start: number, end: number): Sample[] {
  const sorted = [...points].sort((a, b) => a.t - b.t);
  const gaps = sorted.slice(1).map((p, i) => p.t - sorted[i].t).filter((g) => g > 0).sort((a, b) => a - b);
  const width = gaps.length ? Math.min(MAX_SAMPLE_MS, Math.max(1000, gaps[Math.floor(gaps.length / 4)])) : MAX_SAMPLE_MS;
  return sorted
    .map((p) => ({ from: Math.max(p.t, start), to: Math.min(p.t + width, end), v: p.v }))
    .filter((s) => s.to > s.from);
}

function series(raw: unknown, start: number, end: number): Sample[] {
  if (!Array.isArray(raw)) return [];
  const out: { t: number; v: number }[] = [];
  for (const s of raw as Record<string, unknown>[]) {
    const t = time(s?.date);
    const v = s?.Avg ?? s?.qty;
    if (t != null && finite(v)) out.push({ t, v });
  }
  return intervals(out, start, end);
}

const overlap = (s: Sample, from: number, to: number) => Math.max(0, Math.min(s.to, to) - Math.max(s.from, from));

// Time-weighted mean of samples within [from, to).
function mean(samples: Sample[], from: number, to: number): number | null {
  let sum = 0;
  let weight = 0;
  for (const s of samples) {
    const o = overlap(s, from, to);
    sum += s.v * o;
    weight += o;
  }
  return weight ? sum / weight : null;
}

// Share of counted values (steps) that falls within [from, to).
function total(samples: Sample[], from: number, to: number): number {
  return samples.reduce((sum, s) => sum + (s.v * overlap(s, from, to)) / (s.to - s.from), 0);
}

// Mark exactly as much time as paused as the workout itself reports (elapsed
// minus duration): recording gaps first, then the slowest stretches.
function applyPauses(segments: Segment[], pausedSeconds: number) {
  const speed = (s: Segment) => s.length / s.seconds;
  const gap = (s: Segment) => (s.seconds > 3 ? 0 : 1);
  const candidates = segments
    .filter((s) => s.seconds > 0 && (s.seconds > 3 || speed(s) < 1.5))
    .sort((a, b) => gap(a) - gap(b) || speed(a) - speed(b));
  let left = pausedSeconds;
  for (const s of candidates) {
    if (left <= 0) break;
    s.paused = Math.min(s.seconds, left);
    left -= s.paused;
  }
}

// The watch's own kilometre splits ("splits" in the workout export).
function watchSplits(raw: Record<string, any>): Km[] {
  const list = Array.isArray(raw.splits) ? raw.splits : [];
  const items = list.find((s: any) => s?.targetDistance?.units === "km" && s.targetDistance.qty === 1)?.items;
  if (!Array.isArray(items)) return [];
  const out: Km[] = [];
  for (const item of items) {
    const start = time(item?.start);
    const end = time(item?.end);
    const m = item?.metrics?.distance?.qty;
    const moving = item?.activeDuration;
    if (start == null || end == null || !finite(m) || !finite(moving)) return []; // incomplete: fall back to GPS
    const value = (key: string) => (finite(item.metrics[key]?.qty) ? (item.metrics[key].qty as number) : null);
    out.push({
      start, end, m, moving,
      avgHr: value("heartRateAverage"), minHr: value("heartRateMinimum"), maxHr: value("heartRateMaximum"),
      energy: value("activeEnergy"),
    });
  }
  return out.sort((a, b) => a.start - b.start);
}

// Kilometre splits computed from the route, for exports without watch splits.
function gpsSplits(segments: Segment[], end: number): Km[] {
  const out: Km[] = [];
  let km = { start: segments[0].from, m: 0, moving: 0 };
  const close = (until: number) => {
    out.push({ ...km, end: until, avgHr: null, minHr: null, maxHr: null, energy: null });
    km = { start: until, m: 0, moving: 0 };
  };
  for (const s of segments) {
    // A segment may cross one or more kilometre marks: split it proportionally.
    const moving = s.seconds - s.paused;
    let used = 0;
    while (s.length > 0 && km.m + (s.length - used) >= 1000) {
      const part = 1000 - km.m;
      used += part;
      km.m += part;
      km.moving += (moving * part) / s.length;
      close(s.from + (s.seconds * 1000 * used) / s.length);
    }
    const rest = s.length - used;
    km.m += rest;
    km.moving += s.length > 0 ? (moving * rest) / s.length : moving;
  }
  if (km.m >= 20) close(end); // final partial kilometre
  return out;
}

// Climb and descent per split. The watch's altitude is already filtered, and
// summing every change matches its recorded total ascent closely.
function elevation(points: Point[], splits: Km[]): { gain: number; loss: number }[] | null {
  if (!splits.length || !points.some((p) => finite(p.alt))) return null;
  const out = splits.map(() => ({ gain: 0, loss: 0 }));
  let previous: number | null = null;
  let k = 0;
  for (const p of points) {
    if (!finite(p.alt)) continue;
    while (k < splits.length - 1 && p.t > splits[k].end) k++;
    if (previous != null) {
      if (p.alt > previous) out[k].gain += p.alt - previous;
      else out[k].loss += previous - p.alt;
    }
    previous = p.alt;
  }
  return out;
}

// Heart rate drop in the minutes after the workout ended.
function recovery(raw: unknown, end: number): { after1min: number | null; after2min: number | null } {
  const samples = series(raw, -Infinity, Infinity);
  const around = (t: number) => {
    const near = samples.filter((s) => Math.abs(s.from - t) <= 10_000).map((s) => s.v);
    return near.length ? near.reduce((a, b) => a + b, 0) / near.length : null;
  };
  const first = around(end);
  const drop = (ms: number) => {
    const later = around(end + ms);
    return first == null || later == null ? null : Math.round(first - later);
  };
  return { after1min: drop(60_000), after2min: drop(120_000) };
}

const qty = (v: any): number | null => (finite(v?.qty) ? v.qty : null);

const round = (v: number | null, digits = 0) => (v == null || !Number.isFinite(v) ? null : Number(v.toFixed(digits)));

const pace = (seconds: number, m: number) => {
  const perKm = Math.round((seconds / m) * 1000);
  return `${Math.floor(perKm / 60)}:${String(perKm % 60).padStart(2, "0")}`;
};

export async function workoutSplits(db: any, args: { id: string }) {
  const [w] = await db.select().from(workouts).where(eq(workouts.id, args.id));
  if (!w) return { error: "Workout not found" };
  const raw = (w.raw ?? {}) as Record<string, any>;
  const points = parseRoute(w.route);
  const fromWatch = watchSplits(raw);
  if (!fromWatch.length && points.length < 2) {
    return { error: "No kilometre splits and no GPS route stored for this workout. Re-export it with route data enabled." };
  }

  const start = w.start ? new Date(w.start).getTime() : (fromWatch[0]?.start ?? points[0].t);
  const end = w.end ? new Date(w.end).getTime() : (fromWatch.at(-1)?.end ?? points[points.length - 1].t);
  const duration = w.durationS == null ? null : Number(w.durationS);
  const recorded = metresOf(raw.distance);

  let kms = fromWatch;
  if (!kms.length) {
    const segments: Segment[] = points.slice(1).map((p, i) => ({
      from: points[i].t,
      seconds: (p.t - points[i].t) / 1000,
      length: distance(points[i], p),
      paused: 0,
    }));
    const gps = segments.reduce((sum, s) => sum + s.length, 0);
    // Align GPS distance with the recorded workout distance when they roughly agree.
    const scale = recorded && gps && Math.abs(recorded / gps - 1) < 0.1 ? recorded / gps : 1;
    for (const s of segments) s.length *= scale;
    const pausedTotal = duration == null ? 0 : (end - start) / 1000 - duration;
    if (pausedTotal > 5) applyPauses(segments, pausedTotal);
    kms = gpsSplits(segments, points[points.length - 1].t);
  }

  const metric = async (name: string) => {
    const rows = await db
      .select({ date: metricSamples.date, qty: metricSamples.qty, avg: metricSamples.avg, units: metricSamples.units })
      .from(metricSamples)
      .where(and(eq(metricSamples.metricName, name), gte(metricSamples.date, new Date(start - MAX_SAMPLE_MS)), lt(metricSamples.date, new Date(end))))
      .orderBy(asc(metricSamples.date));
    const values = rows
      .map((r: any) => ({ t: new Date(r.date).getTime(), v: Number(r.qty ?? r.avg ?? NaN) }))
      .filter((s: { v: number }) => Number.isFinite(s.v));
    return { samples: intervals(values, start, end), units: (rows[0]?.units as string | undefined) ?? null };
  };

  const running: Record<string, { samples: Sample[]; units: string | null }> = {};
  for (const [key, name] of Object.entries(KM_METRICS)) running[key] = await metric(name);

  let heart = series(raw.heartRateData, start, end);
  if (!heart.length) heart = (await metric("heart_rate")).samples;
  // Only step counts that lie fully inside the workout: the partial first and
  // last minute of an export can contain steps from before or after the run.
  const steps = series(raw.stepCount, -Infinity, Infinity).filter((s) => s.from >= start && s.to <= end);
  const cadence = (km: Km) => {
    if (!steps.length) return null;
    const from = Math.max(km.start, steps[0].from);
    const to = Math.min(km.end, steps[steps.length - 1].to);
    const seconds = km.moving - (from - km.start) / 1000 - (km.end - to) / 1000;
    return to > from && seconds >= 30 ? total(steps, from, to) / (seconds / 60) : null;
  };
  const climbs = points.length > 1 ? elevation(points, kms) : null;

  // Distance divided by steps; the watch's own stride length is used in
  // strideLength when samples at a fine enough grouping are stored.
  const stepLength = (km: Km) => {
    const spm = cadence(km);
    return spm && spm >= 80 && km.moving ? km.m / ((spm * km.moving) / 60) : null;
  };

  // Vertical oscillation relative to stride length (cm per metre = percent).
  const verticalRatio = (from: number, to: number) => {
    const { verticalOscillation: up, strideLength: stride } = running;
    if (up.units !== "cm" || stride.units !== "m") return null;
    const a = mean(up.samples, from, to);
    const b = mean(stride.samples, from, to);
    return a != null && b ? a / b : null;
  };

  const splits = kms.map((km, i) => ({
    km: i + 1,
    distanceM: round(km.m),
    movingSeconds: round(km.moving),
    pausedSeconds: round(Math.max(0, (km.end - km.start) / 1000 - km.moving)),
    pacePerKm: km.moving && km.m ? pace(km.moving, km.m) : null,
    elevationGainM: climbs ? round(climbs[i].gain) : null,
    elevationLossM: climbs ? round(climbs[i].loss) : null,
    avgHr: round(km.avgHr ?? mean(heart, km.start, km.end)),
    minHr: round(km.minHr),
    maxHr: round(km.maxHr),
    activeEnergyKcal: round(km.energy),
    // Steps are exported per minute, so cadence per kilometre is an approximation.
    cadenceSpm: round(cadence(km)),
    stepLengthEstimateM: round(stepLength(km), 2),
    ...Object.fromEntries(Object.entries(running).map(([k, r]) => [k, round(mean(r.samples, km.start, km.end), 2)])),
    verticalRatioPct: round(verticalRatio(km.start, km.end), 1),
  }));

  // VO2max is written shortly after a run.
  const vo2 = await db
    .select({ qty: metricSamples.qty })
    .from(metricSamples)
    .where(and(eq(metricSamples.metricName, "vo2_max"), gte(metricSamples.date, new Date(start)), lt(metricSamples.date, new Date(end + 3_600_000))))
    .orderBy(asc(metricSamples.date));
  const altitudes = points.map((p) => p.alt).filter(finite);
  const summary = {
    temperature: raw.temperature ?? null,
    humidityPct: round(qty(raw.humidity)),
    effortScore: round(qty(raw.effortScore)),
    intensity: raw.intensity ?? null,
    activeEnergy: raw.activeEnergyBurned ?? null,
    flightsClimbed: round(qty(raw.flightsClimbed)),
    minAltitudeM: altitudes.length ? round(altitudes.reduce((a, b) => Math.min(a, b))) : null,
    maxAltitudeM: altitudes.length ? round(altitudes.reduce((a, b) => Math.max(a, b))) : null,
    heartRateDrop: recovery(raw.heartRateRecovery, end),
    vo2max: vo2.length ? round(Number(vo2[vo2.length - 1].qty), 1) : null,
    ...Object.fromEntries(Object.entries(running).map(([k, r]) => [k, round(mean(r.samples, start, end), 2)])),
    verticalRatioPct: round(verticalRatio(start, end), 1),
  };

  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
  return {
    id: w.id,
    name: w.name,
    start: w.start,
    splitSource: fromWatch.length ? "watch" : "gps",
    units: Object.fromEntries(Object.entries(running).map(([k, r]) => [k, r.units])),
    // Compare the splits with what the watch recorded for the whole workout.
    check: {
      recordedDistanceM: round(recorded),
      splitDistanceM: round(sum(kms.map((k) => k.m))),
      recordedSeconds: round(duration),
      splitSeconds: round(sum(kms.map((k) => k.moving))),
      recordedElevationGainM: round(metresOf(raw.elevationUp)),
      splitElevationGainM: climbs ? round(sum(climbs.map((c) => c.gain))) : null,
    },
    workout: summary,
    splits,
  };
}
