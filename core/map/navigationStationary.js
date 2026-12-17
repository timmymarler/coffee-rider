export const STATIONARY_CONFIRM_MS = 5000;
export const STATIONARY_SAMPLE_MAX_AGE_MS = 5000;

export function getStationaryLocationIssue(location, now) {
  const speed = location?.coords?.speed;
  const accuracy = location?.coords?.accuracy;
  const timestamp = location?.timestamp;
  if (!Number.isFinite(speed) || speed < 0) return 'speed unavailable';
  if (speed > 0.5) return 'moving';
  if (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 50) return 'location accuracy unavailable';
  if (!Number.isFinite(timestamp) || timestamp > now || now - timestamp > STATIONARY_SAMPLE_MAX_AGE_MS) return 'location stale';
  return null;
}

export function updateStationarySample(previous, location, now) {
  if (getStationaryLocationIssue(location, now)) return null;
  const timestamp = location.timestamp;
  const since = previous && timestamp >= previous.last && timestamp - previous.last <= STATIONARY_SAMPLE_MAX_AGE_MS
    ? previous.since
    : timestamp;
  return { since, last: timestamp };
}

export function isNavigationStationary(sample, now) {
  return Boolean(sample && now >= sample.last &&
    now - sample.last <= STATIONARY_SAMPLE_MAX_AGE_MS &&
    sample.last - sample.since >= STATIONARY_CONFIRM_MS);
}