const EARTH_RADIUS_METERS = 6371000;
const DIRECTION_BEARINGS = { N: 0, E: 90, S: 180, W: 270 };

export function isRoundTripStart(waypoint) {
  return waypoint?.source === 'round-trip-start';
}

export function isRoundTripWaypoint(waypoint) {
  return isRoundTripStart(waypoint) || waypoint?.source === 'round-trip';
}

export function getStartWaypointArrivalDistance(waypoint, defaultDistance) {
  return isRoundTripStart(waypoint) ? 20 : defaultDistance;
}

export function needsRoundTripStartApproach(waypoint, distanceMeters) {
  return isRoundTripStart(waypoint) && (!Number.isFinite(distanceMeters) || distanceMeters > 20);
}

function hasRouteGeometry(polyline) {
  if (!Array.isArray(polyline) || polyline.length < 2) return false;
  if (polyline.some(point =>
    !Number.isFinite(point?.latitude) || Math.abs(point.latitude) > 90 ||
    !Number.isFinite(point?.longitude) || Math.abs(point.longitude) > 180
  )) return false;
  const first = polyline[0];
  return polyline.some(point => point.latitude !== first.latitude || point.longitude !== first.longitude);
}

function offsetPoint(origin, bearingDegrees, distanceMeters) {
  const radians = Math.PI / 180;
  const bearing = bearingDegrees * radians;
  const latitude = origin.latitude * radians;
  const longitude = origin.longitude * radians;
  const angularDistance = distanceMeters / EARTH_RADIUS_METERS;
  const resultLatitude = Math.asin(
    Math.sin(latitude) * Math.cos(angularDistance) +
      Math.cos(latitude) * Math.sin(angularDistance) * Math.cos(bearing),
  );
  const resultLongitude = longitude + Math.atan2(
    Math.sin(bearing) * Math.sin(angularDistance) * Math.cos(latitude),
    Math.cos(angularDistance) - Math.sin(latitude) * Math.sin(resultLatitude),
  );
  return {
    latitude: resultLatitude / radians,
    longitude: ((resultLongitude / radians + 540) % 360) - 180,
  };
}

export function createRoundTripItineraries(origin, distance, unit, direction) {
  const latitude = origin?.latitude;
  const longitude = origin?.longitude;
  const amount = Number(distance);
  const directionBearing = DIRECTION_BEARINGS[direction];
  if (!Number.isFinite(latitude) || Math.abs(latitude) > 90 || !Number.isFinite(longitude) || Math.abs(longitude) > 180 ||
      !Number.isFinite(amount) || amount <= 0 || directionBearing === undefined || !['metric', 'imperial'].includes(unit)) {
    throw new Error('Invalid round trip settings');
  }

  const start = { latitude, longitude };
  const meters = amount * (unit === 'metric' ? 1000 : 1609.344);
  const radius = meters * 0.8 / (3 * Math.sqrt(3));
  return [-25, 0, 25].map((variation) => {
    const bearing = directionBearing + variation;
    const center = offsetPoint(start, bearing, radius);
    return {
      origin: start,
      destination: start,
      waypoints: [
        offsetPoint(center, bearing + 300, radius),
        offsetPoint(center, bearing + 60, radius),
      ],
    };
  });
}

export async function planRoundTrips({ origin, distance, unit, direction, hilliness, windingness, avoidOptions, routeTypeMap, fetchRoute }) {
  if (!['low', 'normal', 'high'].includes(hilliness) || !['low', 'normal', 'high'].includes(windingness) || typeof fetchRoute !== 'function') {
    throw new Error('Invalid round trip settings');
  }
  const itineraries = createRoundTripItineraries(origin, distance, unit, direction);
  const routes = [];
  const errors = [];
  const fingerprints = new Set();
  for (const [index, itinerary] of itineraries.entries()) {
    try {
      const result = await fetchRoute({
        ...itinerary,
        travelMode: 'motorcycle',
        routeType: 'curvy',
        routeTypeMap,
        customHilliness: hilliness,
        customWindingness: windingness,
        avoidOptions: { ...avoidOptions, alreadyUsedRoads: true },
        avoidMotorways: Boolean(avoidOptions?.motorways),
        useCache: false,
        includeAlternatives: false,
      });
      if (!hasRouteGeometry(result?.polyline)) throw new Error('Route geometry is incomplete');
      const fingerprint = result.routeFingerprint || Array.from({ length: 16 }, (_, sampleIndex) => {
        const point = result.polyline[Math.round(sampleIndex * (result.polyline.length - 1) / 15)];
        return `${Number(point.latitude).toFixed(4)},${Number(point.longitude).toFixed(4)}`;
      }).join('|');
      if (fingerprints.has(fingerprint)) throw new Error('Duplicate round trip');
      fingerprints.add(fingerprint);
      routes.push({ id: `round-trip-${index + 1}`, label: `Route ${index + 1}`, itinerary, result });
    } catch (error) {
      errors.push(error);
    }
  }
  return { routes, errors };
}

export async function restoreRoundTripRoute(route, { hilliness, windingness, avoidOptions, routeTypeMap, fetchRoute, hasNativeRoute }) {
  if (route.result.nativeRouteId && await hasNativeRoute(route.result.nativeRouteId)) return route;
  const result = await fetchRoute({
    ...route.itinerary,
    travelMode: 'motorcycle',
    routeType: 'curvy',
    routeTypeMap,
    customHilliness: hilliness,
    customWindingness: windingness,
    avoidOptions: { ...avoidOptions, alreadyUsedRoads: true },
    avoidMotorways: Boolean(avoidOptions?.motorways),
    useCache: false,
    includeAlternatives: false,
  });
  if (!result?.nativeRouteId || !hasRouteGeometry(result.polyline)) {
    throw new Error('Unable to restore the selected round trip.');
  }
  return { ...route, result };
}

export function getRoundTripRouteState(itinerary, startTitle) {
  const start = { ...itinerary.origin, title: startTitle || 'Round trip start', source: 'round-trip-start' };
  const waypoints = [start, ...itinerary.waypoints.map((point, index) => ({
    ...point, title: `Round trip waypoint ${index + 1}`, source: 'round-trip',
  }))].map(point => ({ lat: point.latitude, lng: point.longitude, title: point.title, source: point.source }));
  return { start, destination: { ...itinerary.destination, title: start.title }, waypoints };
}