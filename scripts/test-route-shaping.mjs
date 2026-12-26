import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../core/map/routeShaping.js', import.meta.url), 'utf8');
const { getRouteInsertionIndex, prepareRouteWaypointInsertion, projectOntoRoute } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);

const route = [0, 0.01, 0.02, 0.03].map(longitude => ({ latitude: 52, longitude }));
const points = [{ latitude: 52, longitude: 0.01 }, { latitude: 52, longitude: 0.025 }];
assert.equal(getRouteInsertionIndex(route, points, { latitude: 52, longitude: 0.005 }), 0);
assert.equal(getRouteInsertionIndex(route, points, { latitude: 52, longitude: 0.015 }), 1);
assert.equal(getRouteInsertionIndex(route, points, { latitude: 52, longitude: 0.029 }), 2);
assert.equal(getRouteInsertionIndex(route, points, { latitude: 53, longitude: 0.015 }), null);
assert.equal(getRouteInsertionIndex(route, [...points].reverse(), { latitude: 52, longitude: 0.015 }), null);
assert.equal(getRouteInsertionIndex(route, [{ latitude: 53, longitude: 0.01 }], { latitude: 52, longitude: 0.015 }), null, 'Stops too far from the route are not silently reordered');
assert.equal(projectOntoRoute([{ latitude: 52, longitude: 0 }, { latitude: 52, longitude: 0 }], points[0]), null);
const overlapping = [route[0], route[3], route[0]];
assert.equal(projectOntoRoute(overlapping, points[0]).ambiguous, true);
assert.equal(getRouteInsertionIndex(overlapping, [], points[0]), null);
const loop = [
	{ latitude: 52, longitude: 0 },
	{ latitude: 52, longitude: 0.02 },
	{ latitude: 52.01, longitude: 0.02 },
	{ latitude: 52.01, longitude: 0 },
	{ latitude: 52, longitude: 0 },
];
const roundTripStart = { ...loop[0], source: 'round-trip-start' };
assert.equal(getRouteInsertionIndex(loop, [roundTripStart], { latitude: 52.005, longitude: 0.02 }), 1, 'Round-trip starts remain first even when their coordinate appears again at the end');
assert.equal(getRouteInsertionIndex(loop, [{ ...loop[0], source: 'manual' }], { latitude: 52.005, longitude: 0.02 }), null, 'Ambiguous ordinary waypoints are not silently reordered');
const inserted = prepareRouteWaypointInsertion({ route, waypoints: points, pressedPoint: { latitude: 52, longitude: 0.015 }, droppedPoint: { latitude: 52.01, longitude: 0.016 }, hasDestination: true });
assert.equal(inserted.index, 1);
assert.equal(inserted.waypoints[0], points[0]);
assert.equal(inserted.waypoints[2], points[1]);
assert.deepEqual(inserted.waypoint, { latitude: 52.01, longitude: 0.016, title: 'Dropped pin', source: 'manual' });
assert.equal(points.length, 2, 'The original waypoint list is not mutated');
const implicitDestination = prepareRouteWaypointInsertion({ route, waypoints: points, pressedPoint: { latitude: 52, longitude: 0.029 }, droppedPoint: { latitude: 52.01, longitude: 0.029 }, hasDestination: false });
assert.equal(implicitDestination.index, 1, 'A waypoint-only route retains its final destination');
assert.equal(implicitDestination.waypoints[2], points[1]);
assert.equal(prepareRouteWaypointInsertion({ route, waypoints: points, pressedPoint: points[0], droppedPoint: { latitude: 91, longitude: 0 }, hasDestination: true }), null);
const screen = fs.readFileSync(new URL('../core/screens/MapScreenRN-TomTom.js', import.meta.url), 'utf8');
const dragSource = screen.match(/async function applyRouteDrag\(pressedPoint, droppedPoint\) \{[\s\S]*?\n  \}\n\n  async function handleRoute/)?.[0];
assert.ok(dragSource, 'Route drag handler exists');
const createDragHandler = new Function('state', 'prepareRouteWaypointInsertion', `
	const routeCoords = state.route, waypoints = state.waypoints, routeDestination = state.destination;
	const followUser = state.follow.current, activeRide = state.activeRide.current;
	const followUserStateRef = state.follow, activeRideRef = state.activeRide, routeDragPlanningRef = { current: false };
	const routeDragSelectedPlaceRef = state.selection, routeDragWaypointsRef = state.waypointsRef;
	const isGeneratingRoute = false, routeRequestId = state.requestId, skipNextRebuildRef = {};
	const requireAdvancedRoutingAccess = () => state.allowed;
	const enforceDailyRoutePlanLimit = async () => state.limitAllowed;
	const buildRoute = async options => { state.options = options; return state.build(options); };
	const insertWaypoint = (waypoint, index) => { state.inserted = { waypoint, index }; };
	const setShowPlaceRouteActions = value => { state.showActions = value; };
	const Alert = { alert: () => { state.alerts++; } }, console = { warn() {} };
	${dragSource.replace(/\n\n  async function handleRoute$/, '')}
	return applyRouteDrag;
`);
const makeDragState = () => ({ route, waypoints: points, waypointsRef: { current: points }, selection: { current: null }, destination: { latitude: 52, longitude: 0.03 }, follow: { current: false }, activeRide: { current: null }, requestId: { current: 0 }, allowed: true, limitAllowed: true, alerts: 0, build: async () => true });
const dragStart = { latitude: 52, longitude: 0.015 };
const dragEnd = { latitude: 52.01, longitude: 0.016 };
const success = makeDragState();
await createDragHandler(success, prepareRouteWaypointInsertion)(dragStart, dragEnd);
assert.equal(success.inserted.index, 1, 'Successful plans insert at the selected segment');
assert.equal(success.options.waypointsOverride.length, 3);
assert.equal(success.showActions, true);
const failed = makeDragState();
failed.build = async () => false;
await createDragHandler(failed, prepareRouteWaypointInsertion)(dragStart, dragEnd);
assert.equal(failed.inserted, undefined, 'Failed planning leaves the waypoint list unchanged');
const riding = makeDragState();
riding.follow.current = true;
await createDragHandler(riding, prepareRouteWaypointInsertion)(dragStart, dragEnd);
assert.equal(riding.options, undefined, 'Route drag is disabled while following');
const activeRide = makeDragState();
activeRide.activeRide.current = { rideId: 'ride' };
await createDragHandler(activeRide, prepareRouteWaypointInsertion)(dragStart, dragEnd);
assert.equal(activeRide.options, undefined, 'Route drag is disabled during an active ride');
const interrupted = makeDragState();
interrupted.build = async options => { interrupted.follow.current = true; return options.shouldApply(); };
await createDragHandler(interrupted, prepareRouteWaypointInsertion)(dragStart, dragEnd);
assert.equal(interrupted.inserted, undefined, 'Starting navigation discards the pending drag');
const stale = makeDragState();
stale.build = async options => { stale.requestId.current += 1; return options.shouldApply(); };
await createDragHandler(stale, prepareRouteWaypointInsertion)(dragStart, dragEnd);
assert.equal(stale.inserted, undefined, 'A newer route discards the pending drag');
for (const change of [state => { state.selection.current = 'other-place'; }, state => { state.waypointsRef.current = [...points]; }]) {
	const changed = makeDragState();
	changed.build = async options => { change(changed); return options.shouldApply(); };
	await createDragHandler(changed, prepareRouteWaypointInsertion)(dragStart, dragEnd);
	assert.equal(changed.inserted, undefined, 'A newer selection or waypoint edit discards the pending drag');
}
assert.match(screen, /if \(shouldApply && !shouldApply\(\)\) return false;[\s\S]*?setRouteCoordsWithFlush\(simplified/, 'A cancelled drag cannot replace the map route');
assert.match(screen, /if \(!shouldApply\) updateBuildTracking\(\);[\s\S]*?const mapped = await mapRoute\([\s\S]*?if \(mapped && shouldApply\) updateBuildTracking\(\);/, 'Failed drag planning leaves route-build tracking unchanged');
assert.match(screen, /async function selectTomTomAlternative\(alternative\) \{\s*if \(routeDragPlanningRef\.current\) return;/, 'Alternative selection cannot replace an in-flight drag');
assert.equal((screen.match(/routeEditingEnabled=\{!followUser && !activeRide && !selectedPlace && !hidePolylines && !isGeneratingRoute && routeCoords\.length > 1\}/g) || []).length, 2, 'Both maps disable route editing while riding');
const android = fs.readFileSync(new URL('../android/app/src/main/java/com/timmy/marler/coffeerider/CoffeeRiderTomTomMapViewManager.kt', import.meta.url), 'utf8');
const ios = fs.readFileSync(new URL('../ios/CoffeeRider/CoffeeRiderRouteGestureView.m', import.meta.url), 'utf8');
assert.match(android, /if \(!routeEditingEnabled \|\| followNavigation \|\| routeCoordinates\.size < 2\) return@Runnable/);
assert.match(android, /distanceToRouteMeters\(coordinate\) <= radius/);
assert.match(android, /routeDragStart != null\) return@MapLongClickListener true/);
assert.match(ios, /if \(!self\.routeEditingEnabled \|\| self\.routeCoordinates\.count < 2/);
assert.match(ios, /if \(closest > 32\) return NO/);
console.log('Passed: ordered route insertion, distance limits, invalid routes, and overlapping-route ambiguity');