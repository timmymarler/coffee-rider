import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../core/map/routeStart.js', import.meta.url), 'utf8');
const { canFollowSelectedRoute, combineSharedRouteApproach, getInviteStart, withManualNavigationStart, withSavedRouteStart, omitReachedRouteStart, needsRouteStartApproach, isSavedRouteStart, isSharedRideReady, ROUTE_START_ARRIVAL_METERS } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
const distance = (first, second) => Math.hypot((first.latitude - second.latitude) * 111000, (first.longitude - second.longitude) * 111000);
const origin = { lat: 52.1, lng: -0.5, title: 'Meeting point' };
const later = { lat: 52.2, lng: -0.5, title: 'Stop' };
const fromRemote = withSavedRouteStart(origin, [later], distance);
assert.equal(fromRemote.length, 2);
assert.equal(fromRemote[0].title, 'Meeting point');
assert.equal(fromRemote[0].source, 'saved-route-start');
assert.deepEqual(fromRemote[1], later);
const existingStart = { lat: 52.1, lng: -0.5, title: 'Original start', source: 'round-trip-start' };
const loop = withSavedRouteStart(origin, [existingStart, later], distance);
assert.equal(loop.length, 2);
assert.equal(loop[0].source, 'round-trip-start');
assert.equal(withSavedRouteStart(origin, [], distance).length, 1);
assert.deepEqual(withSavedRouteStart(null, [later], distance), [later]);
assert.equal(isSavedRouteStart({ source: 'saved-route-start' }), true);
assert.equal(isSavedRouteStart({ source: 'round-trip-start' }), true);
assert.equal(isSavedRouteStart({ source: 'manual' }), false);
assert.equal(ROUTE_START_ARRIVAL_METERS, 20);
assert.deepEqual(omitReachedRouteStart({ latitude: 52.3, longitude: -0.5 }, fromRemote, distance), fromRemote);
assert.deepEqual(omitReachedRouteStart({ latitude: 52.1, longitude: -0.5 }, fromRemote, distance), [later]);
assert.deepEqual(omitReachedRouteStart(null, fromRemote, distance), fromRemote);
assert.deepEqual(omitReachedRouteStart({ latitude: 52.1, longitude: -0.5 }, [later], distance), [later]);
assert.equal(needsRouteStartApproach(origin, { latitude: 52.3, longitude: -0.5 }, distance), true);
assert.equal(needsRouteStartApproach(origin, { latitude: 52.1, longitude: -0.5 }, distance), false);
assert.equal(needsRouteStartApproach(origin, null, distance), true);
assert.equal(needsRouteStartApproach(null, { latitude: 52.1, longitude: -0.5 }, distance), false);
const navigationStart = { latitude: 52.15, longitude: -0.5, title: 'Selected start' };
const navigationPosition = { latitude: 52.1, longitude: -0.5 };
const navigationStop = { lat: 52.18, lng: -0.5, title: 'Stop' };
const storedStart = { lat: 52.15, lng: -0.5, title: 'Selected start', source: 'manual-start' };
assert.deepEqual(withManualNavigationStart(navigationStart, [], navigationPosition, distance), [navigationStart], 'A missing remote manual start is restored');
assert.deepEqual(withManualNavigationStart(navigationStart, [storedStart, navigationStop], navigationPosition, distance), [storedStart, navigationStop], 'An existing start is not duplicated');
assert.deepEqual(withManualNavigationStart(navigationStart, [navigationStop, storedStart], navigationPosition, distance), [storedStart, navigationStop], 'A manual start later in the list is promoted without duplicating it');
assert.deepEqual(withManualNavigationStart(navigationStart, [storedStart, navigationStop], navigationStart, distance), [navigationStop], 'A start already reached is not requested again');
assert.deepEqual(withManualNavigationStart(navigationStart, [storedStart, navigationStop], navigationPosition, distance, [0]), [navigationStop], 'An explicitly visited start is not requested again');
assert.deepEqual(withManualNavigationStart(null, [navigationStop], navigationPosition, distance), [navigationStop], 'Routes without a manual start remain unchanged');
const selectedCoords = [{ latitude: 52.1, longitude: -0.5 }, { latitude: 52.2, longitude: -0.5 }];
const sharedLoop = [selectedCoords[0], selectedCoords[1], selectedCoords[0]];
const sharedSteps = [{ nextManeuver: 'TURN_RIGHT', nextInstruction: 'Turn right' }, { nextManeuver: 'ARRIVE' }];
const approachSteps = [{ nextManeuver: 'ARRIVE', nextInstruction: 'Arrive', nextArrivalDetails: {} }, { maneuver: 'ARRIVE' }];
const combined = combineSharedRouteApproach({ polyline: [{ latitude: 52, longitude: -0.5 }, selectedCoords[0]], steps: approachSteps }, { polyline: sharedLoop, steps: sharedSteps }, distance);
assert.deepEqual(combined.polyline.slice(-sharedLoop.length), sharedLoop, 'The saved round trip remains unchanged after the approach');
assert.deepEqual(combined.steps.slice(-sharedSteps.length), sharedSteps, 'The saved route guidance remains unchanged');
assert.equal(combined.steps[0].nextManeuver, 'STRAIGHT');
assert.equal(combined.steps[0].nextInstruction, 'Continue to the ride start');
assert.equal(approachSteps[0].nextManeuver, 'ARRIVE', 'Combining must not mutate approach guidance');
assert.throws(() => combineSharedRouteApproach({ polyline: selectedCoords, steps: [] }, { polyline: sharedLoop, steps: sharedSteps }, distance));
assert.throws(() => combineSharedRouteApproach({ polyline: selectedCoords, steps: approachSteps }, { polyline: sharedLoop, steps: sharedSteps }, distance), /does not connect/);
const currentPosition = { latitude: 52.10001, longitude: -0.5 };
const inviteArgs = { position: currentPosition, routeCoords: selectedCoords, distanceBetweenMeters: distance };
assert.deepEqual(getInviteStart(inviteArgs), { start: currentPosition, needsReplan: false });
assert.deepEqual(getInviteStart({ ...inviteArgs, explicitStart: later }), { start: { latitude: 52.2, longitude: -0.5 }, needsReplan: false });
assert.deepEqual(getInviteStart({ ...inviteArgs, position: { latitude: 52.3, longitude: -0.5 } }), { start: null, needsReplan: true });
assert.deepEqual(getInviteStart({ ...inviteArgs, position: null }), { start: null, needsReplan: false });
assert.deepEqual(getInviteStart({ ...inviteArgs, routeCoords: [] }), { start: null, needsReplan: false });
const snappedRoute = [{ latitude: 52.101, longitude: -0.5 }, selectedCoords[1]];
assert.deepEqual(getInviteStart({ ...inviteArgs, routeCoords: snappedRoute, plannedOrigin: currentPosition }), { start: currentPosition, needsReplan: false }, 'A road-snapped route must not be mistaken for movement');
assert.deepEqual(getInviteStart({ ...inviteArgs, plannedOrigin: { latitude: 52.1, longitude: -0.5, accuracy: 30 }, position: { latitude: 52.1003, longitude: -0.5, accuracy: 25 } }), { start: { latitude: 52.1003, longitude: -0.5 }, needsReplan: false }, 'GPS accuracy is allowed for');
assert.deepEqual(getInviteStart({ ...inviteArgs, plannedOrigin: { latitude: 52.1, longitude: -0.5, accuracy: 30 }, position: { latitude: 52.102, longitude: -0.5, accuracy: 25 } }), { start: null, needsReplan: true }, 'Genuine movement still requires a reviewed replan');
assert.deepEqual(getInviteStart({ ...inviteArgs, plannedOrigin: { latitude: 52.1, longitude: -0.5, accuracy: 10000 }, position: { latitude: 52.102, longitude: -0.5, accuracy: 10000 } }), { start: null, needsReplan: true }, 'Poor accuracy cannot bypass the movement limit');
assert.equal(canFollowSelectedRoute(selectedCoords, [{}], { latitude: 52.1, longitude: -0.5 }, distance), true);
assert.equal(canFollowSelectedRoute(selectedCoords, [{}], { latitude: 52.3, longitude: -0.5 }, distance), false);
assert.equal(canFollowSelectedRoute(selectedCoords, [], { latitude: 52.1, longitude: -0.5 }, distance), false);
assert.equal(canFollowSelectedRoute([null, selectedCoords[1]], [{}], { latitude: 52.1, longitude: -0.5 }, distance), false);
assert.equal(canFollowSelectedRoute(selectedCoords, [{}], null, distance), false);
assert.equal(canFollowSelectedRoute(snappedRoute, [{}], currentPosition, distance, currentPosition), true, 'Starting navigation retains a selected route with a road-snapped origin');
const ready = { pendingRideId: 'ride-1', activeRideId: 'ride-1', userLocation: { latitude: 52.1, longitude: -0.5 }, mapReady: true, routeDestination: origin, waypointCount: 0 };
assert.equal(isSharedRideReady(ready), true);
assert.equal(isSharedRideReady({ ...ready, activeRideId: 'different' }), false);
assert.equal(isSharedRideReady({ ...ready, userLocation: null }), false);
assert.equal(isSharedRideReady({ ...ready, mapReady: false }), false);
assert.equal(isSharedRideReady({ ...ready, routeDestination: null }), false);
assert.equal(isSharedRideReady({ ...ready, routeDestination: null, waypointCount: 1 }), true);
const inviteScreen = fs.readFileSync(new URL('../core/components/rides/RideInvitePrompt.js', import.meta.url), 'utf8');
const inviteAcceptance = inviteScreen.match(/await acceptRideInvite\(invite, user\);[\s\S]*?router\.push\("\/map"\);/);
assert.ok(inviteAcceptance, 'Invite acceptance sequence exists');
assert.ok(inviteAcceptance[0].indexOf('setPendingSavedRouteId(invite.routeId)') < inviteAcceptance[0].indexOf('await createActiveRide('));
assert.ok(inviteAcceptance[0].indexOf('setEnableFollowMeAfterLoad(true)') < inviteAcceptance[0].indexOf('await createActiveRide('));
const screen = fs.readFileSync(new URL('../core/screens/MapScreenRN-TomTom.js', import.meta.url), 'utf8');
const explicitStartSource = screen.match(/  function applyExplicitStartPoint\(startPoint\) \{[\s\S]*?\n  \}\n\n  const handleAddWaypoint/);
const routeBuilderSource = screen.match(/  async function buildRoute\([\s\S]*?\n  \}\n\n  async function loadSavedRouteById/);
assert.ok(explicitStartSource && routeBuilderSource, 'Explicit-start handler and route builder exist');
const makeStartPlanner = new Function('state', 'distanceBetweenMeters', `
	const { userLocation, manualStartPoint, waypoints, routeDestination, followUser, activeRide, calls } = state;
	const routeRequestId = state.routeRequestId ?? { current: 1 }, activePlanningRequestRef = state.activePlanningRequestRef ?? { current: null };
	const setIsGeneratingRoute = value => { state.generating = value; };
	const lastRouteBuildLocationRef = {}, lastRouteTypeRef = {}, lastRoutePreferencesRef = {}, lastWaypoints = {}, lastManualStartPointRef = {};
	const autoSkippedStartWaypointRef = { current: false }, visitedWaypointIndices = [];
	const userRouteType = 'curvy', customHilliness = 'normal', customWindingness = 'normal', avoidOptions = {}, avoidMotorways = false;
	const userTravelMode = 'motorcycle', START_WAYPOINT_AUTO_SKIP_DISTANCE_METERS = 180;
	const normalizeCoord = point => point && ({ latitude: point.latitude ?? point.lat, longitude: point.longitude ?? point.lng });
	const isSameRoutePoint = (first, second) => distanceBetweenMeters(normalizeCoord(first), normalizeCoord(second)) <= 20;
	const getStartWaypointArrivalDistance = () => 180, markWaypointVisited = () => {};
	const determineRouteAction = start => ({ start, waypoints: [start, ...waypoints], destination: routeDestination, action: 'set-start' });
	const updateRouteUIState = structure => { state.updated = structure; };
	const mapRoute = async options => { calls.push(options); return false; };
	${routeBuilderSource[0].replace(/\n\n  async function loadSavedRouteById$/, '')}
	${explicitStartSource[0].replace(/\n\n  const handleAddWaypoint$/, '')}
	return applyExplicitStartPoint;
`);
const selectedManualStart = { latitude: 48.8, longitude: 2.3, title: 'Start' };
const fixedStartState = { userLocation: { latitude: 52.1, longitude: -0.5 }, manualStartPoint: null, waypoints: [], routeDestination: null, followUser: false, activeRide: null, calls: [] };
makeStartPlanner(fixedStartState, distance)(selectedManualStart);
await new Promise(resolve => setImmediate(resolve));
assert.equal(fixedStartState.updated.start, selectedManualStart, 'The selected start is retained');
assert.equal(fixedStartState.calls.length, 0, 'Selecting only a start does not request a route from the current position');
const pendingStartState = { ...fixedStartState, calls: [], routeRequestId: { current: 0 }, activePlanningRequestRef: { current: 'old request' }, generating: true };
makeStartPlanner(pendingStartState, distance)(selectedManualStart);
assert.equal(pendingStartState.routeRequestId.current, 1, 'Selecting a start invalidates an older in-flight request');
assert.equal(pendingStartState.activePlanningRequestRef.current, null);
assert.equal(pendingStartState.generating, false, 'A start-only selection clears the old planning indicator');
const existingRouteState = { ...fixedStartState, calls: [], routeDestination: { latitude: 49, longitude: 3, title: 'Destination' } };
makeStartPlanner(existingRouteState, distance)(selectedManualStart);
await new Promise(resolve => setImmediate(resolve));
assert.deepEqual(existingRouteState.calls[0]?.origin, selectedManualStart, 'Changing the start of an existing route uses the new start immediately');
assert.deepEqual(existingRouteState.calls[0]?.waypoints, [], 'The selected start is not duplicated as a planning waypoint');
const waypointRouteState = { ...fixedStartState, calls: [], waypoints: [{ latitude: 49, longitude: 3, title: 'Waypoint' }] };
makeStartPlanner(waypointRouteState, distance)(selectedManualStart);
await new Promise(resolve => setImmediate(resolve));
assert.deepEqual(waypointRouteState.calls[0]?.origin, selectedManualStart, 'A start and waypoint form a valid plan');
assert.equal(waypointRouteState.calls[0]?.waypoints.length, 1, 'The waypoint remains available as the route destination');
const followingStartState = { ...fixedStartState, calls: [], followUser: true };
makeStartPlanner(followingStartState, distance)(selectedManualStart);
await new Promise(resolve => setImmediate(resolve));
assert.deepEqual(followingStartState.calls[0]?.origin, followingStartState.userLocation, 'Active navigation still routes from the current location');
assert.equal(followingStartState.calls[0]?.waypoints[0], selectedManualStart, 'Active navigation retains the selected start');
const automaticPlanningEffect = screen.match(/  useEffect\(\(\) => \{\s*if \(skipNextRebuildRef\.current\)[\s\S]*?\n  \}, \[routeDestination, waypoints, routeClearedByUser, userLocation, userRouteType, customHilliness, customWindingness, avoidOptions, manualStartPoint\]\);/);
assert.ok(automaticPlanningEffect, 'Automatic planning effect exists');
const runAutomaticPlanning = new Function('state', 'distanceBetween', `
	const { routeDestination, waypoints, userLocation, manualStartPoint, routeCoords = [], followUser = false } = state;
	const userRouteType = 'curvy', customHilliness = 'normal', customWindingness = 'normal', avoidOptions = {};
	const routeClearedByUser = false, skipNextRebuildRef = { current: false }, isLoadingSavedRouteRef = { current: false };
	const lastRoutePreferencesRef = { current: state.previousPreferences ?? JSON.stringify({ routeType: userRouteType, hilliness: customHilliness, windingness: customWindingness, avoids: avoidOptions }) };
	const lastWaypoints = { current: state.previousWaypoints ?? waypoints }, lastManualStartPointRef = { current: state.previousStart ?? manualStartPoint };
	const lastRouteBuildLocationRef = { current: state.previousOrigin }, routeRequestId = { current: 1 };
	const MIN_ROUTE_REBUILD_DISTANCE_METERS = 10;
	const normalize = point => point && ({ latitude: point.latitude ?? point.lat, longitude: point.longitude ?? point.lng });
	const isSameRoutePoint = (first, second) => distanceBetween(normalize(first), normalize(second)) <= 20;
	const setRouteCoords = () => {}, setRouteVersion = () => {};
	const buildRoute = async options => { state.calls.push(options); };
	const useEffect = callback => callback();
	${automaticPlanningEffect[0]}
`);
const automaticState = {
	routeDestination: { latitude: 49, longitude: 3 },
	waypoints: [selectedManualStart], manualStartPoint: selectedManualStart,
	previousOrigin: selectedManualStart, userLocation: { latitude: 52.1, longitude: -0.5 }, calls: [],
};
runAutomaticPlanning(automaticState, distance);
assert.equal(automaticState.calls.length, 0, 'Live GPS updates do not rebuild a route with an unchanged remote start');
const changedPreferenceState = { ...automaticState, calls: [], previousPreferences: 'different' };
runAutomaticPlanning(changedPreferenceState, distance);
assert.equal(changedPreferenceState.calls.length, 1, 'Changing route preferences still rebuilds a fixed-start route');
const changedWaypointState = { ...automaticState, calls: [], previousWaypoints: [] };
runAutomaticPlanning(changedWaypointState, distance);
assert.equal(changedWaypointState.calls.length, 1, 'Changing waypoints still rebuilds a fixed-start route');
const startOnlyState = { ...automaticState, calls: [], routeDestination: null, previousPreferences: 'different' };
runAutomaticPlanning(startOnlyState, distance);
assert.equal(startOnlyState.calls.length, 0, 'The automatic effect does not route a start-only plan');
const liveOriginState = { ...automaticState, calls: [], manualStartPoint: null, previousStart: null, previousOrigin: selectedManualStart };
runAutomaticPlanning(liveOriginState, distance);
assert.equal(liveOriginState.calls.length, 1, 'Routes without a manual start still rebuild when the user moves');
const clearedStartState = { ...automaticState, calls: [], manualStartPoint: null, previousStart: selectedManualStart, previousOrigin: automaticState.userLocation };
runAutomaticPlanning(clearedStartState, distance);
assert.equal(clearedStartState.calls.length, 1, 'Clearing the fixed start still rebuilds from the current position');
const waypointOnlyState = { ...automaticState, calls: [], manualStartPoint: null, previousStart: null, routeDestination: null, previousWaypoints: [] };
runAutomaticPlanning(waypointOnlyState, distance);
assert.equal(waypointOnlyState.calls.length, 1, 'A waypoint without a fixed start remains a valid route target');
const followingEffectState = { ...automaticState, calls: [], followUser: true, previousPreferences: 'different' };
runAutomaticPlanning(followingEffectState, distance);
assert.equal(followingEffectState.calls.length, 0, 'The planning effect does not interfere with active navigation');
const staleRouteGuard = screen.match(/if \(requestId != null && requestId !== routeRequestId\.current\) \{[\s\S]*?return false;\s*\}/);
assert.ok(staleRouteGuard, 'Stale route result guard exists');
const acceptsRouteResult = new Function('requestId', 'routeRequestId', `${staleRouteGuard[0]} return true;`);
assert.equal(acceptsRouteResult(0, { current: 1 }), false, 'Request ID zero is rejected after cancellation');
assert.equal(acceptsRouteResult(1, { current: 1 }), true, 'The latest route result is accepted');
const planningFetch = screen.match(/    const planningToken = !skipFitToView[\s\S]*?\n    \}\n\n    if \(!result\)/);
assert.ok(planningFetch, 'Route planning indicator follows the route fetch');
const makePlanningFetch = new Function('options', `
	const { activePlanningRequestRef, setIsGeneratingRoute, fetchRoute, setPostbox, skipFitToView = false, followUser = false, requestId = null, routeRequestId = { current: 0 } } = options;
	const startCoord = {}, finalDestination = {}, normalizedIntermediates = [], travelMode = 'motorcycle';
	const routeType = 'curvy', routeTypeMap = {}, useCache = false, isNavigationMode = false;
	const customHilliness = 'normal', customWindingness = 'normal', avoidMotorwaysOverride = false;
	const avoidOptionsOverride = {}, intermediates = [], isRoundTripWaypoint = () => false, vehicleHeading = null;
	const Platform = { OS: 'ios' }, ToastAndroid = {};
	return async () => {
		let result;
		${planningFetch[0].replace(/\n\n    if \(!result\)$/, '')}
		return result;
	};
`);
const planningState = { activePlanningRequestRef: { current: null }, visible: false, setPostbox: () => {} };
planningState.setIsGeneratingRoute = visible => { planningState.visible = visible; };
let finishFirstRoute, finishSecondRoute;
const firstPlanning = makePlanningFetch({ ...planningState, fetchRoute: () => new Promise(resolve => { finishFirstRoute = resolve; }) })();
assert.equal(planningState.visible, true, 'Planning shows the indicator while the route request is pending');
const secondPlanning = makePlanningFetch({ ...planningState, fetchRoute: () => new Promise(resolve => { finishSecondRoute = resolve; }) })();
finishFirstRoute({});
await firstPlanning;
assert.equal(planningState.visible, true, 'An older request cannot hide a newer request indicator');
finishSecondRoute({});
await secondPlanning;
assert.equal(planningState.visible, false, 'The indicator hides when the latest request completes');
let routeError;
const originalWarn = console.warn;
try {
	console.warn = () => {};
	await makePlanningFetch({ ...planningState, fetchRoute: async () => { throw new Error('offline'); }, setPostbox: error => { routeError = error; } })();
} finally {
	console.warn = originalWarn;
}
assert.equal(planningState.visible, false, 'A failed route request clears the indicator');
assert.equal(routeError.title, 'Routing error');
let rejectStaleRoute;
let staleError;
const staleRequestId = { current: 0 };
const stalePlanning = makePlanningFetch({
	...planningState, requestId: 0, routeRequestId: staleRequestId,
	fetchRoute: () => new Promise((resolve, reject) => { rejectStaleRoute = reject; }),
	setPostbox: error => { staleError = error; },
})();
staleRequestId.current = 1;
rejectStaleRoute(new Error('old request failed'));
await stalePlanning;
assert.equal(staleError, undefined, 'A cancelled request cannot report an obsolete routing error');
let finishBackgroundRoute;
const backgroundPlanning = makePlanningFetch({ ...planningState, skipFitToView: true, fetchRoute: () => new Promise(resolve => { finishBackgroundRoute = resolve; }) })();
assert.equal(planningState.visible, false, 'Background navigation reroutes do not show the planning indicator');
finishBackgroundRoute({});
await backgroundPlanning;
const clearRouteSource = screen.match(/function clearRoute\(\) \{[\s\S]*?routeRequestId\.current \+= 1;[^\n]*\n[\s\S]*?setIsGeneratingRoute\(false\);/);
assert.ok(clearRouteSource, 'Clearing a route dismisses planning feedback');
const roundTripOptions = fs.readFileSync(new URL('../core/components/routing/RoundTripOptions.js', import.meta.url), 'utf8');
assert.match(roundTripOptions, /loading \? \([\s\S]*?Generating route\.\.\./, 'Round-trip planning includes a loading message');
const inviteHandlerSource = screen.match(/async function handleSendRideInvitation\(\) \{[\s\S]*?\n  \}\n\nfunction getStepIndexForProgress/);
assert.ok(inviteHandlerSource, 'Ride invitation handler exists');
const makeInviteHandler = new Function('Alert', 'getInviteStart', 'isSavedRouteStart', 'distanceBetweenMeters', 'mapRoute', 'setShowRideInviteModal', `
	const sendingRideInvite = false;
	const rideInviteGroupId = 'group';
	const user = { uid: 'organiser' };
	const routeCoords = [{ latitude: 52.1, longitude: -0.5 }, { latitude: 52.2, longitude: -0.5 }];
	const routeMeta = {};
	const rideInviteMembers = [{ uid: 'recipient' }];
	const rideInviteRecipientMode = 'group';
	const rideInviteRouteName = 'Ride';
	const manualStartPoint = null;
	const waypoints = [{ latitude: 52.2, longitude: -0.5 }];
	const userLocation = { latitude: 52.3, longitude: -0.5 };
	const routeDestination = null;
	const routeFittedRef = { current: true };
	const routeRequestId = { current: 0 };
	const lastAppliedRouteOriginRef = { current: null };
	const userTravelMode = 'motorcycle';
	const userRouteType = 'curvy';
	const avoidMotorways = false;
	${inviteHandlerSource[0].replace(/\n\nfunction getStepIndexForProgress$/, '')}
	return handleSendRideInvitation;
`);
let replanButton;
let replannedRoute;
let inviteModalVisible = true;
const movedInviteHandler = makeInviteHandler(
	{ alert: (title, message, buttons) => { replanButton = buttons.find(button => button.text === 'Replan'); } },
	getInviteStart, isSavedRouteStart, distance,
	options => { replannedRoute = options; return Promise.resolve(true); },
	visible => { inviteModalVisible = visible; },
);
await movedInviteHandler();
assert.ok(replanButton, 'Moving away from the planned start offers a replan before sending');
assert.equal(replannedRoute, undefined, 'Replanning requires confirmation');
replanButton.onPress();
assert.equal(inviteModalVisible, false);
assert.equal(replannedRoute.destination, null, 'Waypoint-only destination is not duplicated');
assert.deepEqual(replannedRoute.waypoints, [{ latitude: 52.2, longitude: -0.5 }]);
const makeSuccessfulInviteHandler = new Function('dependencies', 'getInviteStart', 'isSavedRouteStart', 'needsRouteStartApproach', 'distanceBetweenMeters', `
	const { Alert, saveRoute, shareRoute, activateSharedRoute, sendRideInvites, startActiveRide, activateFollowMe } = dependencies;
	const sendingRideInvite = false;
	const rideInviteGroupId = 'group';
	const user = { uid: 'organiser', displayName: 'Rider' };
	const routeCoords = ${JSON.stringify(snappedRoute)};
	const lastEncodedPolyline = routeCoords;
	const routeMeta = { distanceMeters: 1000, durationSeconds: 100 };
	const rideInviteMembers = [{ uid: 'recipient' }];
	const rideInviteRecipientMode = 'group';
	const rideInviteRouteName = 'Ride';
	const rideInviteGroups = [{ id: 'group' }];
	const rideInviteStartTime = '';
	const manualStartPoint = null;
	const waypoints = [];
	const userLocation = ${JSON.stringify(currentPosition)};
	const lastAppliedRouteOriginRef = { current: userLocation };
	const routeFittedRef = { current: true };
	const routeRequestId = { current: 0 };
	const routeDestination = { latitude: 52.2, longitude: -0.5 };
	const userTravelMode = 'motorcycle';
	const userRouteType = 'curvy';
	const avoidMotorways = false;
	const avoidOptions = {};
	const currentTheme = 'rider';
	const customHilliness = 'normal';
	const customWindingness = 'normal';
	const routeSteps = [{ nextManeuver: 'TURN_RIGHT' }];
	const auth = { profile: { displayName: 'Rider' } };
	const capabilities = { canSaveRoutes: true };
	const getFinalDestination = () => routeDestination;
	const mapRoute = () => { throw new Error('Selected route must not be replanned'); };
	const setSendingRideInvite = () => {};
	const setPreserveLoadedRouteForNextRide = () => {};
	const setCurrentLoadedRouteId = () => {};
	const setShowRideInviteModal = () => {};
	const setPostbox = () => {};
	${inviteHandlerSource[0].replace(/\n\nfunction getStepIndexForProgress$/, '')}
	return handleSendRideInvitation;
`);
let savedInvite;
let sentInvite;
let followReason;
await makeSuccessfulInviteHandler({
	Alert: { alert: () => { throw new Error('Unexpected replan warning'); } },
	saveRoute: async payload => { savedInvite = payload; return { id: 'route-1' }; },
	shareRoute: async () => {}, activateSharedRoute: async () => {},
	sendRideInvites: async payload => { sentInvite = payload; },
	startActiveRide: async () => true,
	activateFollowMe: async ({ reason }) => { followReason = reason; },
}, getInviteStart, isSavedRouteStart, needsRouteStartApproach, distance)();
assert.deepEqual(savedInvite.origin, { lat: currentPosition.latitude, lng: currentPosition.longitude });
assert.deepEqual(savedInvite.polyline, snappedRoute, 'The selected route geometry is saved unchanged');
assert.equal(sentInvite.routeId, 'route-1');
assert.equal(followReason, 'ride-invitation-sent');
const followStartSource = screen.match(/if \(justEnabledFollowMe\) \{[\s\S]*?return; \/\/ Exit early, don't do off-route checking on first run\n    \}/);
assert.ok(followStartSource, 'Follow Me start logic exists');
const followStart = new Function('routeCoords', 'routeSteps', 'userLocation', 'mapRoute', 'canFollowSelectedRoute', 'distanceBetweenMeters', 'options', 'withManualNavigationStart', 'needsRouteStartApproach', `
	const justEnabledFollowMe = true;
	const autoRerouteSessionCountRef = { current: 0 };
	const autoRerouteNoticeRef = { current: null };
	const routeRequestId = { current: 0 };
	const lastAppliedRouteOriginRef = { current: options?.plannedOrigin || null };
	const routeDestination = { latitude: 52.2, longitude: -0.5 };
	const waypoints = options?.waypoints || [];
	const manualStartPoint = options?.manualStartPoint || null;
	const visitedWaypointIndices = options?.visitedWaypointIndices || [];
	const userTravelMode = 'motorcycle';
	const userRouteType = 'curvy';
	const avoidMotorways = false;
	const Platform = { OS: 'ios' };
	const activeRide = options?.activeRide || null;
	const isSavedRouteStart = (waypoint) => waypoint?.source === 'round-trip-start';
	const buildSharedRideApproach = options?.buildSharedRideApproach;
	const MAX_LOCATION_ACCURACY = 50;
	const resolveActiveRerouteHeading = () => null;
	${followStartSource[0]}
`);
let replanCount = 0;
const replan = () => { replanCount += 1; return Promise.resolve(true); };
followStart(selectedCoords, [{}], { latitude: 52.1, longitude: -0.5 }, replan, canFollowSelectedRoute, distance, {}, withManualNavigationStart, needsRouteStartApproach);
assert.equal(replanCount, 0, 'Follow Me retains the selected route at its start');
followStart(snappedRoute, [{}], currentPosition, replan, canFollowSelectedRoute, distance, { plannedOrigin: currentPosition }, withManualNavigationStart, needsRouteStartApproach);
assert.equal(replanCount, 0, 'Follow Me retains the selected road-snapped route');
followStart(selectedCoords, [{}], { latitude: 52.3, longitude: -0.5 }, replan, canFollowSelectedRoute, distance, {}, withManualNavigationStart, needsRouteStartApproach);
assert.equal(replanCount, 1, 'A distant start still recalculates the full route');
let approachPosition;
followStart(sharedLoop, sharedSteps, { latitude: 52.3, longitude: -0.5 }, replan, canFollowSelectedRoute, distance, {
	activeRide: { rideId: 'shared' },
	waypoints: [{ source: 'round-trip-start' }],
	buildSharedRideApproach: async position => { approachPosition = position; },
}, withManualNavigationStart, needsRouteStartApproach);
assert.deepEqual(approachPosition, { latitude: 52.3, longitude: -0.5 });
assert.equal(replanCount, 1, 'A shared iOS round trip must not be replanned');
let followNavigationRequest;
followStart(selectedCoords, [{}], currentPosition, request => { followNavigationRequest = request; return Promise.resolve(true); }, canFollowSelectedRoute, distance, {
	plannedOrigin: currentPosition,
	manualStartPoint: navigationStart,
	waypoints: [],
}, withManualNavigationStart, needsRouteStartApproach);
assert.deepEqual(followNavigationRequest?.waypoints, [navigationStart], 'Follow Me cannot bypass an unreached manual start even when the previous route began at the current position');
const approachFunctionSource = screen.match(/async function buildSharedRideApproach\(position\) \{[\s\S]*?\n  \}\n\n  async function mapRoute/);
assert.ok(approachFunctionSource, 'Shared ride approach builder exists');
const makeApproachBuilder = new Function('state', `
	const { routeCoords, routeSteps, routeRequestId, sharedApproachPendingRef, setRouteSteps, setNextJunctionDistance,
		fetchRoute, userTravelMode, userRouteType, routeTypeMap, customHilliness, customWindingness,
		avoidMotorways, avoidOptions, followUserStateRef, combineSharedRouteApproach, distanceBetweenMeters,
		routeMeta, setNativeRouteId, setRouteCoordsWithFlush, setRouteMeta, setLastEncodedPolyline,
		setCurrentStepIndex, stepProgressRef, setFollowUser, setPostbox } = state;
	const normalizeCoord = point => point;
	${approachFunctionSource[0].replace(/\n\n  async function mapRoute$/, '')}
	return buildSharedRideApproach;
`);
let requestedApproach;
let appliedRoute;
let appliedSteps;
let appliedMeta;
const followState = { current: true };
const approachState = {
	routeCoords: sharedLoop, routeSteps: sharedSteps, routeRequestId: { current: 0 }, sharedApproachPendingRef: { current: null },
	setRouteSteps: steps => { appliedSteps = steps; }, setNextJunctionDistance: () => {},
	fetchRoute: async request => {
		requestedApproach = request;
		return { polyline: [{ latitude: 52, longitude: -0.5 }, selectedCoords[0]], steps: approachSteps, distanceMeters: 100, durationSeconds: 30 };
	},
	userTravelMode: 'motorcycle', userRouteType: 'curvy', routeTypeMap: {}, customHilliness: 'high', customWindingness: 'low',
	avoidMotorways: false, avoidOptions: {}, followUserStateRef: followState, combineSharedRouteApproach, distanceBetweenMeters: distance,
	routeMeta: { distanceMeters: 1000, durationSeconds: 300 }, setNativeRouteId: () => {},
	setRouteCoordsWithFlush: (polyline, metadata) => { appliedRoute = { polyline, metadata }; },
	setRouteMeta: metadata => { appliedMeta = metadata; }, setLastEncodedPolyline: () => {}, setCurrentStepIndex: () => {},
	stepProgressRef: { current: {} }, setFollowUser: () => {}, setPostbox: () => {},
};
await makeApproachBuilder(approachState)({ latitude: 52, longitude: -0.5 });
assert.deepEqual(requestedApproach.destination, sharedLoop[0]);
assert.deepEqual(requestedApproach.waypoints, [], 'Only an approach to the start is planned');
assert.deepEqual(appliedRoute.polyline.slice(-sharedLoop.length), sharedLoop);
assert.deepEqual(appliedRoute.metadata.steps.slice(-sharedSteps.length), sharedSteps);
assert.equal(appliedMeta.distanceMeters, 1100);
assert.equal(appliedMeta.durationSeconds, 330);
let finishApproach;
approachState.fetchRoute = () => new Promise(resolve => { finishApproach = resolve; });
appliedRoute = null;
const pendingApproach = makeApproachBuilder(approachState)({ latitude: 52, longitude: -0.5 });
followState.current = false;
finishApproach({ polyline: [{ latitude: 52, longitude: -0.5 }, selectedCoords[0]], steps: approachSteps });
await pendingApproach;
assert.deepEqual(appliedSteps, sharedSteps, 'Stopping navigation restores saved guidance');
assert.equal(appliedRoute, null, 'A completed request cannot restart stopped navigation');
const cancelSource = screen.match(/function cancelSharedRideApproach\(\) \{[\s\S]*?\n  \}/);
assert.ok(cancelSource, 'Shared approach cancellation exists');
const cancelApproach = new Function('sharedApproachPendingRef', 'routeRequestId', 'setRouteSteps', `${cancelSource[0]}; return cancelSharedRideApproach;`)(
	approachState.sharedApproachPendingRef, approachState.routeRequestId, approachState.setRouteSteps,
);
followState.current = true;
const cancelledApproach = makeApproachBuilder(approachState)({ latitude: 52, longitude: -0.5 });
assert.deepEqual(appliedSteps, [], 'Directions are withheld while the approach is calculated');
cancelApproach();
assert.deepEqual(appliedSteps, sharedSteps, 'Stopping immediately restores saved directions');
finishApproach({ polyline: [{ latitude: 52, longitude: -0.5 }, selectedCoords[0]], steps: approachSteps });
await cancelledApproach;
assert.equal(appliedRoute, null, 'A cancelled request cannot replace a later route');
let approachError;
let followEnabled = true;
approachState.setFollowUser = enabled => { followEnabled = enabled; };
approachState.setPostbox = error => { approachError = error; };
approachState.fetchRoute = async () => ({ polyline: selectedCoords, steps: approachSteps });
await assert.rejects(makeApproachBuilder(approachState)({ latitude: 52, longitude: -0.5 }), /does not connect/);
assert.deepEqual(appliedSteps, sharedSteps, 'A failed approach keeps the shared directions');
assert.equal(followEnabled, false, 'A disconnected approach does not start navigation');
assert.equal(approachError.title, 'Unable to start ride');
const navigateSource = screen.match(/async function handleNavigate\(placeOverride = null\) \{[\s\S]*?\n  function attemptRouteFit/);
assert.ok(navigateSource, 'Navigation start handler exists');
const makeNavigate = new Function('userLocation', 'routeDestination', 'useTomTomMap', 'userTravelMode', 'waypoints', 'setSimulateSdkNavigation', 'nativeRouteId', 'routeCoords', 'routeSteps', 'needsRouteStartApproach', 'distanceBetweenMeters', 'activateFollowMe', 'withManualNavigationStart', `const manualStartPoint = null, visitedWaypointIndices = []; ${navigateSource[0].replace(/\n  function attemptRouteFit$/, '')}; return handleNavigate;`);
let activationReason;
const selectedRouteNavigate = makeNavigate(
	{ latitude: 52.1, longitude: -0.5 }, later, true, 'motorcycle', [], () => {}, 'selected-alternative',
	[{ latitude: 52.1, longitude: -0.5 }, { latitude: 52.2, longitude: -0.5 }], [{}],
	needsRouteStartApproach, distance, async ({ reason }) => { activationReason = reason; }, withManualNavigationStart,
);
await selectedRouteNavigate();
assert.equal(activationReason, 'selected-route-navigate', 'Start navigation preserves the selected route without recalculating');
const makeManualStartNavigate = new Function('state', 'needsRouteStartApproach', 'distanceBetweenMeters', 'withManualNavigationStart', `
	const { userLocation, routeDestination, manualStartPoint, waypoints, mapRoute, visitedWaypointIndices = [], nativeRouteId = null, routeCoords = [], routeSteps = [] } = state;
	const useTomTomMap = true, userTravelMode = 'motorcycle';
	const networkStatus = { isOnline: true }, routeRequestId = { current: 0 }, avoidMotorways = false, userRouteType = 'curvy';
	const setSimulateSdkNavigation = () => {}, setRouteDestination = () => {}, activateFollowMe = state.activateFollowMe || (async () => {});
	const normalize = point => point && ({ latitude: point.latitude ?? point.lat, longitude: point.longitude ?? point.lng });
	const isSavedRouteStart = point => point?.source === 'saved-route-start' || point?.source === 'round-trip-start';
	const isRoundTripStart = point => point?.source === 'round-trip-start';
	const isSameRoutePoint = (first, second, threshold = 20) => first && second && distanceBetweenMeters(normalize(first), normalize(second)) <= threshold;
	const getStartWaypointArrivalDistance = () => 20, START_WAYPOINT_AUTO_SKIP_DISTANCE_METERS = 20, markWaypointVisited = state.markWaypointVisited || (() => {});
	${navigateSource[0].replace(/\n  function attemptRouteFit$/, '')}
	return handleNavigate;
`);
const remoteStart = { latitude: 52.15, longitude: -0.5, title: 'Selected start' };
let navigationRequest;
const manualNavigateState = {
	userLocation: { latitude: 52.1, longitude: -0.5 }, routeDestination: { latitude: 52.2, longitude: -0.5 },
	manualStartPoint: remoteStart, waypoints: [], mapRoute: async request => { navigationRequest = request; return true; },
};
await makeManualStartNavigate(manualNavigateState, needsRouteStartApproach, distance, withManualNavigationStart)();
assert.deepEqual(navigationRequest?.waypoints[0], remoteStart, 'Starting Android navigation includes a selected remote start even before waypoint state catches up');
const androidStartAlreadyPresent = { ...manualNavigateState, waypoints: [storedStart, navigationStop] };
await makeManualStartNavigate(androidStartAlreadyPresent, needsRouteStartApproach, distance, withManualNavigationStart)();
assert.deepEqual(navigationRequest.waypoints, [storedStart, navigationStop], 'Android does not duplicate an existing manual start');
const androidStartReached = { ...manualNavigateState, userLocation: remoteStart, waypoints: [storedStart, navigationStop] };
await makeManualStartNavigate(androidStartReached, needsRouteStartApproach, distance, withManualNavigationStart)();
assert.deepEqual(navigationRequest.waypoints, [navigationStop], 'Android does not route back to a start already reached');
let visitedRoundTripStart;
const androidRoundTripStart = {
	...androidStartReached,
	waypoints: [{ ...storedStart, source: 'round-trip-start' }, navigationStop],
	markWaypointVisited: index => { visitedRoundTripStart = index; },
};
await makeManualStartNavigate(androidRoundTripStart, needsRouteStartApproach, distance, withManualNavigationStart)();
assert.equal(visitedRoundTripStart, 0, 'An already-reached round-trip start is still marked visited');
assert.deepEqual(navigationRequest.waypoints, [navigationStop], 'The remaining round-trip waypoint is retained');
const androidPlannedFromCurrent = { ...manualNavigateState, nativeRouteId: 'old-route', routeCoords: [manualNavigateState.userLocation, manualNavigateState.routeDestination], routeSteps: [{}] };
navigationRequest = null;
await makeManualStartNavigate(androidPlannedFromCurrent, needsRouteStartApproach, distance, withManualNavigationStart)();
assert.deepEqual(navigationRequest?.waypoints[0], remoteStart, 'A stale native route starting at the rider cannot bypass a remote manual start');
const toggleFollowSource = screen.match(/  async function toggleFollowMe\(\) \{[\s\S]*?\n  \}\n\n  \/\* -+ \*\/\n  \/\* ROUTE TO HOME/);
assert.ok(toggleFollowSource, 'Follow Me button handler exists');
const makeFollowToggle = new Function('state', 'needsRouteStartApproach', 'distanceBetweenMeters', 'withManualNavigationStart', `
	const { userLocation, manualStartPoint, waypoints, visitedWaypointIndices = [], handleNavigate, activateFollowMe } = state;
	const followUser = false, useTomTomMap = state.useTomTomMap ?? true, userTravelMode = 'motorcycle';
	const setSimulateSdkNavigation = () => {}, manualStartPreparationRef = state.manualStartPreparationRef || { current: false };
	const normalize = point => point && ({ latitude: point.latitude ?? point.lat, longitude: point.longitude ?? point.lng });
	const isSameRoutePoint = (first, second) => distanceBetweenMeters(normalize(first), normalize(second)) <= 20;
	${toggleFollowSource[0].replace(/\n\n  \/\* -+ \*\/\n  \/\* ROUTE TO HOME$/, '')}
	return toggleFollowMe;
`);
let togglePreparedRoute = 0;
let toggleStartedDirectly = 0;
const toggleState = {
	userLocation: manualNavigateState.userLocation, manualStartPoint: remoteStart, waypoints: [storedStart],
	handleNavigate: async () => { togglePreparedRoute += 1; },
	activateFollowMe: async () => { toggleStartedDirectly += 1; },
};
await makeFollowToggle(toggleState, needsRouteStartApproach, distance, withManualNavigationStart)();
assert.equal(togglePreparedRoute, 1, 'Android Follow Me plans an approach to a distant manual start before starting the SDK');
assert.equal(toggleStartedDirectly, 0, 'Android Follow Me does not start the planned native route before approaching its start');
await makeFollowToggle({ ...toggleState, userLocation: remoteStart }, needsRouteStartApproach, distance, withManualNavigationStart)();
assert.equal(toggleStartedDirectly, 1, 'Follow Me starts directly when the selected start is already reached');
await makeFollowToggle({ ...toggleState, visitedWaypointIndices: [0] }, needsRouteStartApproach, distance, withManualNavigationStart)();
assert.equal(toggleStartedDirectly, 2, 'Follow Me does not restore an explicitly visited start');
let releasePreparation;
let preparationCount = 0;
const guardedToggle = makeFollowToggle({
	...toggleState,
	manualStartPreparationRef: { current: false },
	handleNavigate: () => { preparationCount += 1; return new Promise(resolve => { releasePreparation = resolve; }); },
}, needsRouteStartApproach, distance, withManualNavigationStart);
const firstToggle = guardedToggle();
await guardedToggle();
assert.equal(preparationCount, 1, 'Repeated Follow Me taps do not duplicate route preparation');
releasePreparation();
await firstToggle;
let actualFollowReason;
const actualFollowNavigation = makeManualStartNavigate({
	...manualNavigateState, waypoints: [storedStart], nativeRouteId: 'planned-route',
	routeCoords: [remoteStart, manualNavigateState.routeDestination], routeSteps: [{}],
	activateFollowMe: async ({ reason }) => { actualFollowReason = reason; },
}, needsRouteStartApproach, distance, withManualNavigationStart);
navigationRequest = null;
await makeFollowToggle({ ...toggleState, handleNavigate: actualFollowNavigation }, needsRouteStartApproach, distance, withManualNavigationStart)();
assert.deepEqual(navigationRequest?.waypoints, [storedStart], 'Follow Me prepares the SDK route through the manual start');
assert.equal(actualFollowReason, 'sdk-navigate', 'Follow Me starts only after the approach route succeeds');
const loadSource = screen.match(/const checkAndLoadData = async \(\) => \{[\s\S]*?\n    \};/);
assert.ok(loadSource, 'Shared route loader exists');
assert.match(screen, /if \(rideJustStarted && !preserveLoadedRouteForNextRide\)/);
assert.match(screen, /checkAndLoadData\(\)\.then\(\(loaded\) =>/);
const makeLoader = new Function('doc', 'db', 'getDoc', 'loadSavedRide', 'loadSavedRouteById', 'pendingSavedRouteId', `${loadSource[0]}; return checkAndLoadData;`);
let releaseRide;
let rideFinished = false;
const rideLoader = makeLoader(() => ({}), {}, async () => ({ exists: () => true, data: () => ({}) }), async () => {
	await new Promise(resolve => { releaseRide = resolve; });
	rideFinished = true;
}, async () => false, 'ride-1');
const rideLoad = rideLoader();
await Promise.resolve();
assert.equal(rideFinished, false);
releaseRide();
assert.equal(await rideLoad, true);
assert.equal(rideFinished, true);
const routeLoader = makeLoader(() => ({}), {}, async () => ({ exists: () => false }), async () => {}, async () => false, 'route-1');
assert.equal(await routeLoader(), false);
console.log('Passed: saved route start insertion, duplicate handling, and nearby threshold');