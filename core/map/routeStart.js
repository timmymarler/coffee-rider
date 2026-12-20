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

export function withManualNavigationStart(start, waypoints, position, distanceBetweenMeters, visitedIndices = []) {
  const result = Array.isArray(waypoints) ? [...waypoints] : [];
  const selectedStart = coordinates(start);
  if (!selectedStart) return result;

  const index = result.findIndex(waypoint => {
    const waypointCoordinates = coordinates(waypoint);
    if (!waypointCoordinates) return false;
    const distance = distanceBetweenMeters(selectedStart, waypointCoordinates);
    return Number.isFinite(distance) && distance <= ROUTE_START_ARRIVAL_METERS;
  });
  const reached = !needsRouteStartApproach(selectedStart, position, distanceBetweenMeters);
  if (reached || (index >= 0 && visitedIndices.includes(index))) {
    if (index >= 0) result.splice(index, 1);
    return result;
  }
  if (index === 0) return result;
  const startWaypoint = index >= 0 ? result.splice(index, 1)[0] : start;
  return [startWaypoint, ...result];
}

export function canFollowSelectedRoute(routeCoords, routeSteps, position, distanceBetweenMeters, plannedOrigin = null) {
  return Array.isArray(routeCoords) && routeCoords.length > 1 && Boolean(coordinates(routeCoords[0])) &&
    Array.isArray(routeSteps) && routeSteps.length > 0 &&
    Boolean(getInviteStart({ position, routeCoords, plannedOrigin, distanceBetweenMeters }).start);
}

export function combineSharedRouteApproach(approach, shared, distanceBetweenMeters) {
  if (!Array.isArray(approach?.polyline) || approach.polyline.length < 2 ||
      !Array.isArray(approach.steps) || approach.steps.length < 2 ||
      !Array.isArray(shared?.polyline) || shared.polyline.length < 2 ||
      !Array.isArray(shared.steps) || shared.steps.length === 0 ||
      approach.polyline.some(point => !coordinates(point)) || shared.polyline.some(point => !coordinates(point)) ||
      typeof distanceBetweenMeters !== 'function') {
    throw new Error('Route guidance is incomplete.');
  }
  const junctionDistance = distanceBetweenMeters(approach.polyline[approach.polyline.length - 1], shared.polyline[0]);
  if (!Number.isFinite(junctionDistance) || junctionDistance > ROUTE_START_ARRIVAL_METERS) {
    throw new Error('Approach does not connect to the shared route.');
  }
  const approachSteps = approach.steps.slice(0, -1).map(step => ({ ...step }));
  const lastApproachStep = approachSteps[approachSteps.length - 1];
  lastApproachStep.nextManeuver = 'STRAIGHT';
  lastApproachStep.nextInstruction = 'Continue to the ride start';
  lastApproachStep.nextStreetName = null;
  lastApproachStep.nextArrivalDetails = null;
  return {
    polyline: [...approach.polyline, ...shared.polyline],
    steps: [...approachSteps, ...shared.steps],
  };
}

export function getInviteStart({ explicitStart, position, routeCoords, plannedOrigin, distanceBetweenMeters }) {
  const plannedStart = coordinates(plannedOrigin) || coordinates(routeCoords?.[0]);
  const selectedStart = coordinates(explicitStart);
  if (selectedStart) return { start: selectedStart, needsReplan: false };
  const currentPosition = coordinates(position);
  if (!currentPosition || !plannedStart) return { start: null, needsReplan: false };
  const reportedAccuracy = Math.max(
    Number.isFinite(position?.accuracy) ? position.accuracy : 0,
    Number.isFinite(plannedOrigin?.accuracy) ? plannedOrigin.accuracy : 0,
    0,
  );
  const allowedDistance = ROUTE_START_ARRIVAL_METERS + Math.min(reportedAccuracy, 80);
  const movedDistance = distanceBetweenMeters(plannedStart, currentPosition);
  if (!Number.isFinite(movedDistance) || movedDistance > allowedDistance) {
    return { start: null, needsReplan: true };
  }
  return { start: currentPosition, needsReplan: false };
}

export function isSharedRideReady({ pendingRideId, activeRideId, userLocation, mapReady, routeDestination, waypointCount }) {
  return Boolean(pendingRideId && activeRideId === pendingRideId && coordinates(userLocation) && mapReady &&
    (routeDestination || waypointCount > 0));
}