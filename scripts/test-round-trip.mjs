import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../core/map/roundTrip.js', import.meta.url), 'utf8');
const { createRoundTripItineraries, getRoundTripRouteState, getStartWaypointArrivalDistance, isRoundTripStart, isRoundTripWaypoint, needsRoundTripStartApproach, planRoundTrips, restoreRoundTripRoute } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
const tomtomRouting = fs.readFileSync(new URL('../core/map/utils/tomtomRouting.js', import.meta.url), 'utf8');
assert.match(tomtomRouting, /routeTypeId === "curvy" \|\| routeTypeId === "custom"/);
const avoidUsedSource = tomtomRouting.match(/if \(avoidOptions\?\.alreadyUsedRoads\) \{\s*params\.append\("avoid", "alreadyUsedRoads"\);\s*\}/);
assert.ok(avoidUsedSource, 'iOS REST request supports avoiding used roads');
const appendAvoid = new Function('avoidOptions', 'params', avoidUsedSource[0]);
const params = new URLSearchParams();
appendAvoid({ alreadyUsedRoads: true }, params);
appendAvoid(null, params);
assert.deepEqual(params.getAll('avoid'), ['alreadyUsedRoads']);
const nativeModule = fs.readFileSync(new URL('../android/app/src/main/java/com/timmy/marler/coffeerider/TomTomNavigationModule.kt', import.meta.url), 'utf8');
assert.match(nativeModule, /"alreadyUsedRoads" to AvoidType\.AlreadyUsedRoads/);
const bridgeSource = fs.readFileSync(new URL('../core/map/tomtomNavigationSdk.js', import.meta.url), 'utf8');
const planBridgeSource = bridgeSource.match(/export async function planTomTomRoute\([\s\S]*?\n\}\n\nfunction routeAlternativesFor/);
assert.ok(planBridgeSource, 'Native routing bridge exists');
const nativeAvoidCalls = [];
const planBridge = new Function('nativeModule', 'initializeTomTomNavigation', `${planBridgeSource[0].replace('export async function', 'async function').replace(/\nfunction routeAlternativesFor$/, '')}; return planTomTomRoute;`)(
  { planRoute: async (...args) => { nativeAvoidCalls.push(args[7]); return { polyline: [] }; } },
  async () => {},
);
await planBridge({ origin: {}, destination: {}, avoidOptions: { alreadyUsedRoads: true }, includeAlternatives: false });
await planBridge({ origin: {}, destination: {}, avoidOptions: {}, includeAlternatives: false });
assert.deepEqual(nativeAvoidCalls, [['alreadyUsedRoads'], []]);
const routingEngine = fs.readFileSync(new URL('../core/map/routingEngine.js', import.meta.url), 'utf8');
assert.match(routingEngine, /avoidMotorways,\s*vehicleHeading,\s*avoidOptions\s*\)/);
const cacheSource = fs.readFileSync(new URL('../core/utils/routeCache.js', import.meta.url), 'utf8');
assert.match(cacheSource, /"ferries", "alreadyUsedRoads"/);
const cacheKeySource = cacheSource.match(/function generateCacheKey\([\s\S]*?\n\}/);
assert.ok(cacheKeySource, 'Route cache key generator exists');
const cacheKey = new Function(`const CACHE_KEY_PREFIX = 'route_'; ${cacheKeySource[0]}; return generateCacheKey;`)();
const cacheOrigin = { latitude: 52.1, longitude: -0.5 };
const cacheDestination = { latitude: 52.2, longitude: -0.6 };
const ordinaryKey = cacheKey(cacheOrigin, cacheDestination, [], 'curvy', 'motorcycle', false, {});
const roundTripKey = cacheKey(cacheOrigin, cacheDestination, [], 'curvy', 'motorcycle', false, { avoidOptions: { alreadyUsedRoads: true } });
assert.notEqual(ordinaryKey, roundTripKey, 'Routes with used-road avoidance must not reuse ordinary cached routes');
assert.equal(ordinaryKey, cacheKey(cacheOrigin, cacheDestination, [], 'curvy', 'motorcycle', false, { avoidOptions: {} }));
const screen = fs.readFileSync(new URL('../core/screens/MapScreenRN-TomTom.js', import.meta.url), 'utf8');
assert.match(screen, /intermediates\.some\(isRoundTripWaypoint\)/);
assert.match(screen, /if \(isSavedRouteStart\(nextEntry\.waypoint\) \|\| isRoundTripWaypoint\(nextEntry\.waypoint\)/);
assert.match(screen, /setPreserveLoadedRouteForNextRide\(!needsStart\)/);
assert.equal(isRoundTripStart({ source: 'round-trip-start' }), true);
assert.equal(isRoundTripStart({ source: 'round-trip' }), false);
assert.equal(isRoundTripWaypoint({ source: 'round-trip-start' }), true);
assert.equal(isRoundTripWaypoint({ source: 'round-trip' }), true);
assert.equal(isRoundTripWaypoint({ source: 'manual' }), false);
assert.equal(getStartWaypointArrivalDistance({ source: 'round-trip-start' }, 180), 20);
assert.equal(getStartWaypointArrivalDistance({ source: 'manual-start' }, 180), 180);
assert.equal(needsRoundTripStartApproach({ source: 'round-trip-start' }, 1000), true);
assert.equal(needsRoundTripStartApproach({ source: 'round-trip-start' }, 100), true);
assert.equal(needsRoundTripStartApproach({ source: 'round-trip-start' }, 20), false);
assert.equal(needsRoundTripStartApproach({ source: 'round-trip-start' }, null), true);
assert.equal(needsRoundTripStartApproach({ source: 'manual-start' }, 1000), false);
const simplifierSource = screen.match(/function simplifyPolyline\(points, tolerance = 0\.00005\) \{[\s\S]*?\n\}/);
assert.ok(simplifierSource, 'Map route simplifier exists');
const simplifyPolyline = new Function(`${simplifierSource[0]}; return simplifyPolyline;`)();
const loop = [
  { latitude: 52, longitude: -0.5 },
  { latitude: 52.1, longitude: -0.5 },
  { latitude: 52.1, longitude: -0.4 },
  { latitude: 52, longitude: -0.4 },
  { latitude: 52, longitude: -0.5 },
];
const simplifiedLoop = simplifyPolyline(loop, 0.00001);
assert.ok(simplifiedLoop.length >= 4, 'Closed route retains its full extent');
assert.deepEqual(simplifiedLoop[0], simplifiedLoop[simplifiedLoop.length - 1]);
assert.ok(simplifiedLoop.some(point => point.latitude > 52.05));
assert.ok(simplifiedLoop.some(point => point.longitude > -0.45));
assert.equal(simplifyPolyline([{ latitude: 0, longitude: 0 }, { latitude: 0, longitude: 0 }, { latitude: 0, longitude: 0 }]).length, 2);
const origin = { latitude: 52.1356, longitude: -0.4656 };
for (const direction of ['N', 'E', 'S', 'W']) {
  const routes = createRoundTripItineraries(origin, 50, 'imperial', direction);
  assert.equal(routes.length, 3);
  assert.equal(new Set(routes.map(route => JSON.stringify(route.waypoints))).size, 3);
  for (const route of routes) {
    assert.deepEqual(route.origin, origin);
    assert.deepEqual(route.destination, origin);
    assert.equal(route.waypoints.length, 2);
    for (const point of route.waypoints) {
      assert.ok(Number.isFinite(point.latitude) && Math.abs(point.latitude) <= 90);
      assert.ok(Number.isFinite(point.longitude) && Math.abs(point.longitude) <= 180);
    }
  }
  const points = routes[1].waypoints;
  const centerLatitude = (points[0].latitude + points[1].latitude) / 2;
  const centerLongitude = (points[0].longitude + points[1].longitude) / 2;
  if (direction === 'N') assert.ok(centerLatitude > origin.latitude);
  if (direction === 'S') assert.ok(centerLatitude < origin.latitude);
  if (direction === 'E') assert.ok(centerLongitude > origin.longitude);
  if (direction === 'W') assert.ok(centerLongitude < origin.longitude);
}
for (const distance of [30, 50, 75, 100, 150, 200]) {
  for (const unit of ['metric', 'imperial']) {
    assert.equal(createRoundTripItineraries(origin, distance, unit, 'N').length, 3);
  }
}
const metricWaypoint = createRoundTripItineraries(origin, 50, 'metric', 'N')[1].waypoints[0];
const imperialWaypoint = createRoundTripItineraries(origin, 50, 'imperial', 'N')[1].waypoints[0];
assert.ok(imperialWaypoint.latitude > metricWaypoint.latitude);
assert.throws(() => createRoundTripItineraries(origin, 0, 'metric', 'N'));
assert.throws(() => createRoundTripItineraries(origin, 30, 'unknown', 'N'));
assert.throws(() => createRoundTripItineraries(origin, 30, 'metric', 'NW'));
assert.throws(() => createRoundTripItineraries({ latitude: null, longitude: 0 }, 30, 'metric', 'N'));
const requests = [];
const planned = await planRoundTrips({
  origin, distance: 50, unit: 'imperial', direction: 'N', hilliness: 'high', windingness: 'low',
  avoidOptions: { motorways: true },
  fetchRoute: async request => {
    requests.push(request);
    if (requests.length === 2) throw new Error('unavailable');
    return { polyline: [request.origin, ...request.waypoints, request.destination] };
  },
});
assert.equal(requests.length, 3);
assert.deepEqual(planned.routes.map(route => route.id), ['round-trip-1', 'round-trip-3']);
assert.equal(planned.errors.length, 1);
for (const request of requests) {
  assert.equal(request.travelMode, 'motorcycle');
  assert.equal(request.routeType, 'curvy');
  assert.equal(request.customHilliness, 'high');
  assert.equal(request.customWindingness, 'low');
  assert.equal(request.avoidMotorways, true);
  assert.deepEqual(request.avoidOptions, { motorways: true, alreadyUsedRoads: true });
  assert.equal(request.includeAlternatives, false);
  assert.equal(request.useCache, false);
}
await assert.rejects(planRoundTrips({ origin, distance: 50, unit: 'metric', direction: 'N', hilliness: 'bad', windingness: 'low', fetchRoute: async () => ({}) }));
const duplicateRoutes = await planRoundTrips({
  origin, distance: 50, unit: 'metric', direction: 'N', hilliness: 'low', windingness: 'low',
  fetchRoute: async () => ({ polyline: [origin, { latitude: 52.2, longitude: -0.46 }, origin] }),
});
assert.equal(duplicateRoutes.routes.length, 1);
assert.equal(duplicateRoutes.errors.length, 2);
const invalidRoutes = await planRoundTrips({
  origin, distance: 50, unit: 'metric', direction: 'N', hilliness: 'low', windingness: 'low',
  fetchRoute: async () => ({ polyline: [origin, { latitude: null, longitude: 0 }] }),
});
assert.equal(invalidRoutes.routes.length, 0);
assert.equal(invalidRoutes.errors.length, 3);
const collapsedRoutes = await planRoundTrips({
  origin, distance: 50, unit: 'metric', direction: 'N', hilliness: 'low', windingness: 'low',
  fetchRoute: async () => ({ polyline: [origin, origin] }),
});
assert.equal(collapsedRoutes.routes.length, 0);
assert.equal(collapsedRoutes.errors.length, 3);
const nativeRoute = { ...planned.routes[0], result: { ...planned.routes[0].result, nativeRouteId: 'stale' } };
const state = getRoundTripRouteState(nativeRoute.itinerary, 'Coffee stop');
assert.equal(state.waypoints.length, 3);
assert.equal(state.waypoints[0].source, 'round-trip-start');
assert.equal(state.waypoints[1].source, 'round-trip');
assert.equal(state.destination.title, 'Coffee stop');
assert.deepEqual({ latitude: state.destination.latitude, longitude: state.destination.longitude }, origin);
assert.deepEqual(state.waypoints.slice(1).map(point => ({ latitude: point.lat, longitude: point.lng })), nativeRoute.itinerary.waypoints);
const complete = await planRoundTrips({
  origin, distance: 50, unit: 'metric', direction: 'E', hilliness: 'normal', windingness: 'high',
  fetchRoute: async request => ({ polyline: [request.origin, ...request.waypoints, request.destination] }),
});
assert.equal(complete.routes.length, 3);
assert.equal(complete.errors.length, 0);
const restored = await restoreRoundTripRoute(nativeRoute, {
  hilliness: 'high', windingness: 'low', avoidOptions: { motorways: true },
  hasNativeRoute: async () => false,
  fetchRoute: async request => {
    assert.deepEqual(request.waypoints, nativeRoute.itinerary.waypoints);
    assert.equal(request.customHilliness, 'high');
    assert.equal(request.customWindingness, 'low');
    assert.deepEqual(request.avoidOptions, { motorways: true, alreadyUsedRoads: true });
    return { nativeRouteId: 'fresh', polyline: [request.origin, ...request.waypoints, request.destination] };
  },
});
assert.equal(restored.result.nativeRouteId, 'fresh');
assert.equal((await restoreRoundTripRoute(nativeRoute, { hasNativeRoute: async () => true })).result.nativeRouteId, 'stale');
await assert.rejects(restoreRoundTripRoute(planned.routes[0], { fetchRoute: async () => ({}) }));
console.log('Passed: three directional round-trip itineraries, units, and invalid settings');