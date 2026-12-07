export const ROUTE_START_ARRIVAL_METERS = 20;

function coordinates(point) {
  const latitude = point?.latitude ?? point?.lat;
  const longitude = point?.longitude ?? point?.lng;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  return { latitude, longitude };
}

export function isSavedRouteStart(waypoint) {
  return waypoint?.source === 'saved-route-start' || waypoint?.source === 'round-trip-start';
}

export function withSavedRouteStart(origin, waypoints, distanceBetweenMeters) {
  const start = coordinates(origin);
  const result = Array.isArray(waypoints) ? [...waypoints] : [];
  if (!start) return result;

  const first = coordinates(result[0]);
  if (first && distanceBetweenMeters(start, first) <= ROUTE_START_ARRIVAL_METERS) {
    result[0] = { ...result[0], source: isSavedRouteStart(result[0]) ? result[0].source : 'saved-route-start' };
  } else {
    result.unshift({ ...start, title: origin.title || 'Route start', source: 'saved-route-start' });
  }
  return result;
}

export function omitReachedRouteStart(origin, waypoints, distanceBetweenMeters) {
  if (!Array.isArray(waypoints) || !isSavedRouteStart(waypoints[0])) return waypoints;
  const start = coordinates(waypoints[0]);
  const position = coordinates(origin);
  if (!start || !position) return waypoints;
  const distance = distanceBetweenMeters(start, position);
  return Number.isFinite(distance) && distance <= ROUTE_START_ARRIVAL_METERS ? waypoints.slice(1) : waypoints;
}

export function needsRouteStartApproach(start, position, distanceBetweenMeters) {
  const startCoordinates = coordinates(start);
  if (!startCoordinates) return false;
  const currentCoordinates = coordinates(position);
  if (!currentCoordinates) return true;
  const distance = distanceBetweenMeters(startCoordinates, currentCoordinates);
  return !Number.isFinite(distance) || distance > ROUTE_START_ARRIVAL_METERS;
}

export function canFollowSelectedRoute(routeCoords, routeSteps, position, distanceBetweenMeters) {
  return Array.isArray(routeCoords) && routeCoords.length > 1 && Boolean(coordinates(routeCoords[0])) &&
    Array.isArray(routeSteps) && routeSteps.length > 0 &&
    !needsRouteStartApproach(routeCoords[0], position, distanceBetweenMeters);
}

export function getInviteStart({ explicitStart, position, routeCoords, distanceBetweenMeters }) {
  const plannedStart = coordinates(routeCoords?.[0]);
  const selectedStart = coordinates(explicitStart);
  if (selectedStart) return { start: selectedStart, needsReplan: false };
  const currentPosition = coordinates(position);
  if (!currentPosition || !plannedStart) return { start: null, needsReplan: false };
  if (needsRouteStartApproach(plannedStart, currentPosition, distanceBetweenMeters)) {
    return { start: null, needsReplan: true };
  }
  return { start: currentPosition, needsReplan: false };
}

export function isSharedRideReady({ pendingRideId, activeRideId, userLocation, mapReady, routeDestination, waypointCount }) {
  return Boolean(pendingRideId && activeRideId === pendingRideId && coordinates(userLocation) && mapReady &&
    (routeDestination || waypointCount > 0));
}