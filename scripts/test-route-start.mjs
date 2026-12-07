import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../core/map/routeStart.js', import.meta.url), 'utf8');
const { canFollowSelectedRoute, getInviteStart, withSavedRouteStart, omitReachedRouteStart, needsRouteStartApproach, isSavedRouteStart, isSharedRideReady, ROUTE_START_ARRIVAL_METERS } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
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
const selectedCoords = [{ latitude: 52.1, longitude: -0.5 }, { latitude: 52.2, longitude: -0.5 }];
const currentPosition = { latitude: 52.10001, longitude: -0.5 };
const inviteArgs = { position: currentPosition, routeCoords: selectedCoords, distanceBetweenMeters: distance };
assert.deepEqual(getInviteStart(inviteArgs), { start: currentPosition, needsReplan: false });
assert.deepEqual(getInviteStart({ ...inviteArgs, explicitStart: later }), { start: { latitude: 52.2, longitude: -0.5 }, needsReplan: false });
assert.deepEqual(getInviteStart({ ...inviteArgs, position: { latitude: 52.3, longitude: -0.5 } }), { start: null, needsReplan: true });
assert.deepEqual(getInviteStart({ ...inviteArgs, position: null }), { start: null, needsReplan: false });
assert.deepEqual(getInviteStart({ ...inviteArgs, routeCoords: [] }), { start: null, needsReplan: false });
assert.equal(canFollowSelectedRoute(selectedCoords, [{}], { latitude: 52.1, longitude: -0.5 }, distance), true);
assert.equal(canFollowSelectedRoute(selectedCoords, [{}], { latitude: 52.3, longitude: -0.5 }, distance), false);
assert.equal(canFollowSelectedRoute(selectedCoords, [], { latitude: 52.1, longitude: -0.5 }, distance), false);
assert.equal(canFollowSelectedRoute([null, selectedCoords[1]], [{}], { latitude: 52.1, longitude: -0.5 }, distance), false);
assert.equal(canFollowSelectedRoute(selectedCoords, [{}], null, distance), false);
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
const followStartSource = screen.match(/if \(justEnabledFollowMe\) \{[\s\S]*?return; \/\/ Exit early, don't do off-route checking on first run\n    \}/);
assert.ok(followStartSource, 'Follow Me start logic exists');
const followStart = new Function('routeCoords', 'routeSteps', 'userLocation', 'mapRoute', 'canFollowSelectedRoute', 'distanceBetweenMeters', `
	const justEnabledFollowMe = true;
	const autoRerouteSessionCountRef = { current: 0 };
	const autoRerouteNoticeRef = { current: null };
	const routeRequestId = { current: 0 };
	const routeDestination = { latitude: 52.2, longitude: -0.5 };
	const waypoints = [];
	const userTravelMode = 'motorcycle';
	const userRouteType = 'curvy';
	const avoidMotorways = false;
	const MAX_LOCATION_ACCURACY = 50;
	const resolveActiveRerouteHeading = () => null;
	${followStartSource[0]}
`);
let replanCount = 0;
const replan = () => { replanCount += 1; return Promise.resolve(true); };
followStart(selectedCoords, [{}], { latitude: 52.1, longitude: -0.5 }, replan, canFollowSelectedRoute, distance);
assert.equal(replanCount, 0, 'Follow Me retains the selected route at its start');
followStart(selectedCoords, [{}], { latitude: 52.3, longitude: -0.5 }, replan, canFollowSelectedRoute, distance);
assert.equal(replanCount, 1, 'A distant start still recalculates the full route');
const navigateSource = screen.match(/async function handleNavigate\(placeOverride = null\) \{[\s\S]*?\n  function attemptRouteFit/);
assert.ok(navigateSource, 'Navigation start handler exists');
const makeNavigate = new Function('userLocation', 'routeDestination', 'useTomTomMap', 'userTravelMode', 'waypoints', 'setSimulateSdkNavigation', 'nativeRouteId', 'routeCoords', 'routeSteps', 'needsRouteStartApproach', 'distanceBetweenMeters', 'activateFollowMe', `${navigateSource[0].replace(/\n  function attemptRouteFit$/, '')}; return handleNavigate;`);
let activationReason;
const selectedRouteNavigate = makeNavigate(
	{ latitude: 52.1, longitude: -0.5 }, later, true, 'motorcycle', [], () => {}, 'selected-alternative',
	[{ latitude: 52.1, longitude: -0.5 }, { latitude: 52.2, longitude: -0.5 }], [{}],
	needsRouteStartApproach, distance, async ({ reason }) => { activationReason = reason; },
);
await selectedRouteNavigate();
assert.equal(activationReason, 'selected-route-navigate', 'Start navigation preserves the selected route without recalculating');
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