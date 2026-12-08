export type ComputedSolarSchedule = {
  sunriseMinute: number;
  sunsetMinute: number;
  sunrise: string;
  sunset: string;
};

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const SOLAR_ZENITH_DEG = 90.833;
const JULIAN_UNIX_EPOCH = 2440587.5;
const JULIAN_J2000 = 2451545.0;

function toRadians(deg: number): number {
  return deg * DEG_TO_RAD;
}

function toDegrees(rad: number): number {
  return rad * RAD_TO_DEG;
}

function normalizeDegrees(deg: number): number {
  const mod = deg % 360;
  return mod < 0 ? mod + 360 : mod;
}

function formatMinuteOfDay(minute: number): string {
  const clamped = Math.max(0, Math.min(1439, Math.round(minute)));
  const hh = String(Math.floor(clamped / 60)).padStart(2, '0');
  const mm = String(clamped % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

type SolarEphemeris = {
  declinationRad: number;
  eqTimeMinutes: number;
};

function computeEphemeris(julianDay: number): SolarEphemeris {
  const t = (julianDay - JULIAN_J2000) / 36525.0;
  const l0 = normalizeDegrees(280.46646 + t * (36000.76983 + t * 0.0003032));
  const m = 357.52911 + t * (35999.05029 - 0.0001537 * t);
  const e = 0.016708634 - t * (0.000042037 + 0.0000001267 * t);

  const mRad = toRadians(m);
  const equationOfCenter =
    Math.sin(mRad) * (1.914602 - t * (0.004817 + 0.000014 * t))
    + Math.sin(2 * mRad) * (0.019993 - 0.000101 * t)
    + Math.sin(3 * mRad) * 0.000289;

  const trueLon = l0 + equationOfCenter;
  const omega = 125.04 - 1934.136 * t;
  const apparentLon = trueLon - 0.00569 - 0.00478 * Math.sin(toRadians(omega));

  const meanObliquitySec = 21.448 - t * (46.815 + t * (0.00059 - t * 0.001813));
  const meanObliquity = 23 + (26 + meanObliquitySec / 60) / 60;
  const correctedObliquity = meanObliquity + 0.00256 * Math.cos(toRadians(omega));

  const obliqRad = toRadians(correctedObliquity);
  const declinationRad = Math.asin(Math.sin(obliqRad) * Math.sin(toRadians(apparentLon)));

  const y = Math.tan(obliqRad / 2) ** 2;
  const l0Rad = toRadians(l0);
  const eqTimeRad =
    y * Math.sin(2 * l0Rad)
    - 2 * e * Math.sin(mRad)
    + 4 * e * y * Math.sin(mRad) * Math.cos(2 * l0Rad)
    - 0.5 * y * y * Math.sin(4 * l0Rad)
    - 1.25 * e * e * Math.sin(2 * mRad);

  return {
    declinationRad,
    eqTimeMinutes: 4 * toDegrees(eqTimeRad),
  };
}

function computeHourAngleDeg(latitudeDeg: number, declinationRad: number): number | null {
  const latRad = toRadians(latitudeDeg);
  const cosLat = Math.cos(latRad);
  const cosDecl = Math.cos(declinationRad);
  if (Math.abs(cosLat) < 1e-12 || Math.abs(cosDecl) < 1e-12) return null;

  const cosHourAngle =
    Math.cos(toRadians(SOLAR_ZENITH_DEG)) / (cosLat * cosDecl)
    - Math.tan(latRad) * Math.tan(declinationRad);

  if (!Number.isFinite(cosHourAngle) || cosHourAngle < -1 || cosHourAngle > 1) {
    return null;
  }
  return toDegrees(Math.acos(cosHourAngle));
}

function solveSolarEventMinutes(
  jdMidnightUtc: number,
  latitude: number,
  longitude: number,
  utcOffsetMinutes: number,
  sign: -1 | 1,
): number | null {
  // First pass at approximate local solar noon, second pass at event instant (NOAA refinement).
  let jdEstimate = jdMidnightUtc + 0.5 - utcOffsetMinutes / 1440 - longitude / 360;
  let minutes = 0;

  for (let pass = 0; pass < 2; pass += 1) {
    const { declinationRad, eqTimeMinutes } = computeEphemeris(jdEstimate);
    const hourAngleDeg = computeHourAngleDeg(latitude, declinationRad);
    if (hourAngleDeg === null) return null;
    const utcMinutes = 720 - 4 * (longitude + sign * hourAngleDeg) - eqTimeMinutes;
    minutes = utcMinutes + utcOffsetMinutes;
    jdEstimate = jdMidnightUtc + utcMinutes / 1440;
  }

  return minutes;
}

/**
 * Computes local sunrise and sunset times using the NOAA solar position algorithm.
 * Returns `null` for polar day/night or invalid coordinates/dates.
 */
export function computeSolarSchedule(
  latitude: number,
  longitude: number,
  date: Date,
  utcOffsetSeconds: number,
): ComputedSolarSchedule | null {
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) return null;
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) return null;
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) return null;
  if (!Number.isFinite(utcOffsetSeconds) || utcOffsetSeconds < -43200 || utcOffsetSeconds > 50400) {
    return null;
  }

  const utcOffsetMinutes = utcOffsetSeconds / 60;
  const localShifted = new Date(date.getTime() + utcOffsetSeconds * 1000);
  const year = localShifted.getUTCFullYear();
  const month = localShifted.getUTCMonth();
  const day = localShifted.getUTCDate();
  const utcMidnightMs = Date.UTC(year, month, day);
  const jdMidnightUtc = utcMidnightMs / 86_400_000 + JULIAN_UNIX_EPOCH;

  const rawSunrise = solveSolarEventMinutes(jdMidnightUtc, latitude, longitude, utcOffsetMinutes, 1);
  const rawSunset = solveSolarEventMinutes(jdMidnightUtc, latitude, longitude, utcOffsetMinutes, -1);
  if (rawSunrise === null || rawSunset === null) return null;

  const sunriseMinute = Math.round(rawSunrise);
  const sunsetMinute = Math.round(rawSunset);
  if (
    sunriseMinute < 0
    || sunriseMinute >= 1440
    || sunsetMinute < 0
    || sunsetMinute >= 1440
    || sunsetMinute <= sunriseMinute
  ) {
    return null;
  }

  return {
    sunriseMinute,
    sunsetMinute,
    sunrise: formatMinuteOfDay(sunriseMinute),
    sunset: formatMinuteOfDay(sunsetMinute),
  };
}
