const METERS_PER_DEGREE = 111320;
const AMBIGUOUS_DISTANCE_METERS = 2;
const AMBIGUOUS_PROGRESS_METERS = 50;
const MAX_WAYPOINT_SNAP_DISTANCE_METERS = 250;

function coordinates(point) {
  const latitude = point?.latitude ?? point?.lat;
  const longitude = point?.longitude ?? point?.lng;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  return { latitude, longitude };
}

export function projectOntoRoute(route, point) {
  const target = coordinates(point);
  if (!target || !Array.isArray(route) || route.length < 2) return null;

  let progress = 0;
  let best = null;
  const candidates = [];
  for (let index = 0; index < route.length - 1; index += 1) {
    const start = coordinates(route[index]);
    const end = coordinates(route[index + 1]);
    if (!start || !end) return null;
    const longitudeScale = METERS_PER_DEGREE * Math.cos((start.latitude * Math.PI) / 180);
    const segmentX = (end.longitude - start.longitude) * longitudeScale;
    const segmentY = (end.latitude - start.latitude) * METERS_PER_DEGREE;
    const targetX = (target.longitude - start.longitude) * longitudeScale;
    const targetY = (target.latitude - start.latitude) * METERS_PER_DEGREE;
    const lengthSquared = segmentX * segmentX + segmentY * segmentY;
    if (lengthSquared === 0) continue;
    const length = Math.sqrt(lengthSquared);
    const fraction = Math.max(0, Math.min(1, (targetX * segmentX + targetY * segmentY) / lengthSquared));
    const candidate = {
      progressMeters: progress + fraction * length,
      distanceMeters: Math.hypot(targetX - fraction * segmentX, targetY - fraction * segmentY),
    };
    candidates.push(candidate);
    if (!best || candidate.distanceMeters < best.distanceMeters) best = candidate;
    progress += length;
  }
  if (!best) return null;
  const ambiguous = candidates.some(candidate =>
    candidate.distanceMeters <= best.distanceMeters + AMBIGUOUS_DISTANCE_METERS &&
    Math.abs(candidate.progressMeters - best.progressMeters) > AMBIGUOUS_PROGRESS_METERS
  );
  return { ...best, ambiguous };
}

export function getRouteInsertionIndex(route, orderedPoints, pressedPoint, maximumDistanceMeters = 35) {
  const pressed = projectOntoRoute(route, pressedPoint);
  if (!pressed || pressed.ambiguous || pressed.distanceMeters > maximumDistanceMeters || !Array.isArray(orderedPoints)) return null;

  let previousProgress = -Infinity;
  let insertionIndex = orderedPoints.length;
  for (let index = 0; index < orderedPoints.length; index += 1) {
    const projected = projectOntoRoute(route, orderedPoints[index]);
    if (!projected || projected.distanceMeters > MAX_WAYPOINT_SNAP_DISTANCE_METERS) return null;
    let waypointProgress = projected.progressMeters;
    if (projected.ambiguous) {
      const start = coordinates(route[0]);
      const waypoint = coordinates(orderedPoints[index]);
      const isSavedStart = index === 0 && ['saved-route-start', 'round-trip-start'].includes(orderedPoints[index]?.source);
      if (!isSavedStart || !start || !waypoint) return null;
      const longitudeScale = METERS_PER_DEGREE * Math.cos((start.latitude * Math.PI) / 180);
      const distanceFromStart = Math.hypot((waypoint.latitude - start.latitude) * METERS_PER_DEGREE, (waypoint.longitude - start.longitude) * longitudeScale);
      if (distanceFromStart > 20) return null;
      waypointProgress = 0;
    }
    if (waypointProgress < previousProgress) return null;
    previousProgress = waypointProgress;
    if (insertionIndex === orderedPoints.length && pressed.progressMeters < waypointProgress) insertionIndex = index;
  }
  return insertionIndex;
}

export function prepareRouteWaypointInsertion({ route, waypoints, pressedPoint, droppedPoint, hasDestination, maximumDistanceMeters }) {
  const dropped = coordinates(droppedPoint);
  if (!dropped || !Array.isArray(waypoints)) return null;
  const insertionIndex = getRouteInsertionIndex(route, waypoints, pressedPoint, maximumDistanceMeters);
  if (insertionIndex === null) return null;

  const index = hasDestination ? insertionIndex : Math.min(insertionIndex, Math.max(0, waypoints.length - 1));
  const waypoint = { ...dropped, title: 'Dropped pin', source: 'manual' };
  const updatedWaypoints = [...waypoints];
  updatedWaypoints.splice(index, 0, waypoint);
  return { index, waypoint, waypoints: updatedWaypoints };
}