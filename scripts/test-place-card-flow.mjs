import assert from 'node:assert/strict';
import fs from 'node:fs';

const map = fs.readFileSync(new URL('../core/screens/MapScreenRN-TomTom.js', import.meta.url), 'utf8');
const card = fs.readFileSync(new URL('../core/map/components/PlaceCard.js', import.meta.url), 'utf8');
const search = map.match(/const runGoogleSearch = async \(\) => \{[\s\S]*?\n      \};/)?.[0];
assert.ok(search, 'Google request handler exists');
const executeSearch = new Function('state', `
  const cancelled = state.cancelled || false;
  const activeQuery = 'coffee', latitude = 51, longitude = 0, radius = 50000, capabilities = {};
  const setIsSearchingGoogle = value => state.loading.push(value);
  const doTextSearch = () => state.request;
  const setGooglePois = value => state.results.push(value);
  const finishWithResults = value => state.finished.push(value);
  const console = { log() {} };
  ${search}
  return runGoogleSearch();
`);
let resolve;
const state = { loading: [], results: [], finished: [], request: new Promise(done => { resolve = done; }) };
const pending = executeSearch(state);
assert.deepEqual(state.loading, [true], 'Spinner starts before results arrive');
resolve([{ id: 'coffee' }]);
await pending;
assert.deepEqual(state.loading, [true, false], 'Spinner clears after results');
assert.deepEqual(state.results, [[{ id: 'coffee' }]]);
const failed = { loading: [], results: [], finished: [], request: Promise.reject(new Error('offline')) };
await executeSearch(failed);
assert.deepEqual(failed.loading, [true, false], 'Spinner clears after failure');
assert.deepEqual(failed.results, [[]]);
const cancelled = { cancelled: true, loading: [], results: [], finished: [] };
await executeSearch(cancelled);
assert.deepEqual(cancelled.loading, [], 'Cancelled prompts cannot start a search');
assert.match(map, /cancelled = true;\s*setIsSearchingGoogle\(false\)/, 'Search cleanup clears progress');

const preparation = map.match(/useEffect\(\(\) => \{\n    if \(!selectedPlace \|\| !userLocation \|\| followUser[\s\S]*?\n  \}, \[selectedPlace\?\.id,[\s\S]*?\]\);/)?.[0];
assert.ok(preparation, 'Card preparation effect exists');
const executePreparation = new Function('state', `
  const selectedPlace = state.place, userLocation = state.location;
  const followUser = state.follow || false, activeRide = state.ride || null;
  const capabilities = { canCreateRoutes: state.allowed !== false };
  const routeDestination = state.destination;
  const lastMappedDestination = state.mappedDestination;
  const routeCoords = state.routeCoords || [];
  const routeRequestId = state.routeRequestId || { current: 1 };
  const isSameRoutePoint = (first, second) => first?.id === second?.id;
  const handleRoute = async (place, options) => { state.calls.push({ place, options }); };
  const setTimeout = callback => { state.callback = callback; return 1; };
  const clearTimeout = () => { state.cleared = true; };
  const useEffect = callback => { state.cleanup = callback(); };
  ${preparation}
`);
const makeState = extra => ({ place: { id: 'coffee' }, location: { latitude: 51, longitude: 0 }, calls: [], ...extra });
const preview = makeState();
executePreparation(preview);
assert.equal(preview.calls.length, 0, 'Preparation is delayed');
preview.callback();
assert.equal(preview.calls[0].options.background, true);
assert.equal(preview.calls[0].options.shouldPrepare(), true);
preview.cleanup();
assert.equal(preview.calls[0].options.shouldPrepare(), false, 'Closing the card cancels pending preparation');
const clearingPreview = makeState({ routeRequestId: { current: 1 } });
executePreparation(clearingPreview);
clearingPreview.callback();
clearingPreview.routeRequestId.current++;
assert.equal(clearingPreview.calls[0].options.shouldPrepare(), false, 'Clearing the route invalidates preparation before effect cleanup');
for (const extra of [{ follow: true }, { ride: { rideId: 'ride' } }, { allowed: false }, { location: null }, { destination: { id: 'coffee' }, mappedDestination: { id: 'coffee' }, routeCoords: [{}, {}] }]) {
  const guarded = makeState(extra);
  executePreparation(guarded);
  assert.equal(guarded.callback, undefined, 'Active rides, missing access/location, and existing destinations are protected');
}
const failedPreview = makeState({ destination: { id: 'coffee' }, mappedDestination: { id: 'other' }, routeCoords: [{}, {}] });
executePreparation(failedPreview);
assert.ok(failedPreview.callback, 'A failed preview can be retried on reopening');
assert.match(map, /currentDestination: background \? null : routeDestination/, 'Preview does not promote old destinations into stops');
assert.match(map, /if \(background\) skipNextRebuildRef\.current = true/, 'Preview avoids a duplicate state-driven rebuild');
assert.match(map, /skipCameraFit: background/, 'Background preparation does not move the camera');
assert.match(map, /fitRoute=\{!isNavigationMode && !selectedPlace\}/, 'Native map fitting waits until the card is closed');
const placeActions = card.slice(card.indexOf('<View style={styles.placeActions}'), card.indexOf('{/* INFO */}'));
assert.ok(placeActions.indexOf('>Add Photo</Text>') >= 0 && placeActions.indexOf('>Add Photo</Text>') < placeActions.indexOf('>Visited</Text>'));
assert.match(card, /placeActions: \{\s*flexDirection: "row",\s*justifyContent: "flex-end"/, 'Photo and visited actions are right-aligned');
const actions = card.slice(card.indexOf('<View style={[styles.floatingActions'));
assert.ok(actions.indexOf('>Show Route</Text>') >= 0 && actions.indexOf('>Show Route</Text>') < actions.indexOf('>Invite To Ride</Text>'));
assert.ok(actions.indexOf('>Invite To Ride</Text>') < actions.indexOf('>Start Ride</Text>'));
assert.match(actions, /onPress=\{onKeepRoute\} disabled=\{!routeReady\}/, 'Show Route closes the card without clearing the route');
assert.match(actions, /onKeepRoute\(\); onInviteRide\?\.\(\)/, 'Invite preserves the route and opens the existing flow');
assert.match(actions, /onKeepRoute\(\); onStartRide\?\.\(\)/, 'Start Ride preserves the route and starts the existing flow');
const dismissSource = map.match(/function dismissPlaceCard\(\{ keepRoute = false \} = \{\}\) \{[\s\S]*?\n  \}/)?.[0];
assert.ok(dismissSource, 'Card dismissal handler exists');
const runDismiss = new Function('state', `
  const followUser = state.follow || false, activeRide = state.ride || null;
  const setSelectedPlaceId = value => { state.selected = value; };
  const clearRoute = () => { state.clears++; };
  const setTempCrPlace = () => { state.tempCleared++; };
  const clearTempIfSafe = () => { state.tempPreserved++; };
  const setShowPlaceRouteActions = value => { state.showActions = value; };
  ${dismissSource}
  dismissPlaceCard(state.options);
`);
for (const options of [{}, { options: { keepRoute: true } }, { follow: true }, { ride: { rideId: 'ride' } }]) {
  const state = { clears: 0, tempCleared: 0, tempPreserved: 0, ...options };
  runDismiss(state);
  assert.equal(state.selected, null);
  assert.equal(state.clears, Object.keys(options).length ? 0 : 1, 'Only ordinary card dismissal clears the preview');
  assert.equal(Boolean(state.showActions), Boolean(options.options?.keepRoute), 'Only ride actions reveal the post-card controls');
}
const postCardActions = map.match(/showPlaceRouteActions && hasRouteIntent && !selectedPlace[\s\S]*?<\/View>\s*\)\}/)?.[0];
assert.ok(postCardActions, 'A post-card action row exists');
assert.ok(postCardActions.indexOf('>Save</Text>') >= 0 && postCardActions.indexOf('>Save</Text>') < postCardActions.indexOf('>Invite To Ride</Text>'));
assert.ok(postCardActions.indexOf('>Invite To Ride</Text>') < postCardActions.indexOf('>Start Ride</Text>'));
assert.ok(!postCardActions.includes('Show Route'), 'Show Route is absent once the route is displayed');
assert.match(postCardActions, /onPress=\{openRideInviteModal\}/);
assert.match(postCardActions, /onPress=\{toggleFollowMe\}/);
assert.equal((postCardActions.match(/disabled=\{[^}]*!placeRouteActionsReady/g) || []).length, 3, 'All route actions wait for the intended route');
const readiness = map.match(/const placeRouteActionsReady = ([\s\S]*?);/)?.[1];
assert.ok(readiness, 'Route readiness checks exist');
const isReady = new Function('isGeneratingRoute', 'routeCoords', 'routeDestination', 'waypoints', 'lastMappedDestination', 'isSameRoutePoint', `return ${readiness};`);
const samePoint = (first, second) => Boolean(first && second && first.id === second.id);
assert.equal(isReady(false, [{}, {}], { id: 'new' }, [], { id: 'old' }, samePoint), false, 'A previous route cannot be used for a new destination');
assert.equal(isReady(true, [{}, {}], { id: 'new' }, [], { id: 'new' }, samePoint), false, 'Actions remain disabled during planning');
assert.equal(isReady(false, [{}, {}], null, [{ id: 'stop' }], { id: 'stop' }, samePoint), true, 'Waypoint-only routes can use the actions');
assert.match(map, /!showPlaceRouteActions && canSaveRoute/, 'The old Save control is suppressed for the post-card row');
assert.match(map, /!showPlaceRouteActions && capabilities\.canSaveRoutes && capabilities\.canShareRoutes/, 'The old Invite control is suppressed for the post-card row');
assert.match(map, /function clearRoute\(\) \{[\s\S]*?setShowPlaceRouteActions\(false\)/, 'Clearing the route resets the action row');
const markerMenu = map.slice(map.indexOf('{/* Marker long press menu'), map.indexOf('<Modal visible={showAddPointMenu}'));
const pointMenu = map.slice(map.indexOf('<Modal visible={showAddPointMenu}'), map.indexOf('<Modal visible={showRefreshRouteMenu}'));
for (const menu of [markerMenu, pointMenu]) {
  const labels = ['Add as destination', 'Add as waypoint', 'Add as start point', 'Create round trip', 'Cancel'];
  const positions = labels.map(label => menu.indexOf(`>${label}</Text>`));
  assert.ok(positions.every(position => position >= 0), 'Every route menu option exists');
  assert.ok(positions.every((position, index) => index === 0 || position > positions[index - 1]), 'Route menu options follow the requested order');
}
assert.match(pointMenu, />Add new place here<\/Text>/, 'Dropped-pin menu retains the existing add-place option');
assert.match(pointMenu, /onPress=\{handleSetDestination\}[\s\S]*?>Add as destination<\/Text>/);
assert.match(pointMenu, /onPress=\{handleAddWaypoint\}[\s\S]*?>Add as waypoint<\/Text>/);
assert.match(pointMenu, /onPress=\{handleSetStart\}[\s\S]*?>Add as start point<\/Text>/);
assert.match(markerMenu, /setShowPlaceRouteActions\(true\);\s*setSelectedPlaceId\(null\);\s*addFromPlace\(pendingMarker\)/, 'Marker waypoint uses the new action row');
assert.match(markerMenu, /setShowPlaceRouteActions\(true\);\s*setSelectedPlaceId\(null\);\s*applyExplicitStartPoint/, 'Marker start uses the new action row');
assert.match(markerMenu, /handleRoute\(pendingMarker, \{ showRouteActions: true \}\)/, 'Marker destination requests the new action row');
const routeHandler = map.match(/async function handleRoute\(place,[\s\S]*?\n  \}\n\n  function getActiveDestination/)?.[0];
assert.ok(routeHandler);
assert.match(routeHandler, /if \(!routeLimit \|\| !shouldPrepare\(\)\) \{\s*return;\s*\}\s*if \(showRouteActions\) \{\s*setShowPlaceRouteActions\(true\);\s*setSelectedPlaceId\(null\);/, 'Marker destination enables the row only after the route limit is accepted');
const makeRouteHandler = new Function('state', `
  const capabilities = { canCreateRoutes: state.allowed !== false };
  const showProUpgradeMessage = () => { state.upgradeShown = true; };
  const enforceDailyRoutePlanLimit = async () => state.limitAllowed;
  const setShowPlaceRouteActions = value => { state.showActions = value; };
  const setSelectedPlaceId = value => { state.selection = value; };
  const routeRequestId = { current: 0 }, isLoadingSavedRouteRef = {}, skipNextRebuildRef = {}, routeFittedRef = {};
  const setRoutingActive = () => {};
  const manualStartPoint = null, waypoints = [], routeDestination = null, userLocation = {};
  const determineRouteAction = place => ({ waypoints: [], destination: place });
  const updateRouteUIState = () => {};
  const buildRoute = async options => { state.planned = options; };
  const console = { log() {} };
  ${routeHandler.replace(/\n\n  function getActiveDestination$/, '')}
  return handleRoute;
`);
for (const options of [{ allowed: false }, { limitAllowed: false }, { limitAllowed: true, cancelled: true }]) {
  const state = { ...options };
  await makeRouteHandler(state)({ latitude: 51, longitude: 1 }, { showRouteActions: true, shouldPrepare: () => !state.cancelled });
  assert.notEqual(state.showActions, true, 'Denied or cancelled destination selection does not switch controls');
  assert.equal(state.planned, undefined, 'Denied or cancelled destination selection does not plan a route');
}
const acceptedDestination = { limitAllowed: true };
await makeRouteHandler(acceptedDestination)({ latitude: 51, longitude: 1 }, { showRouteActions: true });
assert.equal(acceptedDestination.showActions, true);
assert.equal(acceptedDestination.selection, null);
assert.equal(acceptedDestination.planned.destinationOverride.latitude, 51);
const pointHandlers = map.slice(map.indexOf('const handleAddWaypoint ='), map.indexOf('function clearNavigationIntent'));
assert.equal((pointHandlers.match(/setShowPlaceRouteActions\(true\)/g) || []).length, 3, 'Dropped-pin waypoint, start, and destination use the new row');
assert.match(map, /applyRoundTripAlternative\(alternatives\[0\], routeSettings\);\s*setShowPlaceRouteActions\(true\);\s*setSelectedPlaceId\(null\)/, 'A successful round trip uses the new action row');
assert.match(map, /onInviteRide=\{openRideInviteModal\}/);
assert.match(map, /onStartRide=\{toggleFollowMe\}/);
assert.match(map, /setLastMappedDestination\(finalDestination\)/);
assert.match(map, /setLastMappedDestination\(normalizeCoord\(route\.destination \|\| savedWaypoints\[savedWaypoints\.length - 1\]\)\)/, 'Loaded routes retain their mapped destination');
assert.match(map, /routeReady=\{!isGeneratingRoute && routeCoords\.length > 1 && isSameRoutePoint\(selectedPlace, routeDestination\) && isSameRoutePoint\(selectedPlace, lastMappedDestination\)\}/);
assert.match(card, /backgroundColor: `\$\{theme\.colors\.primaryDark\}D9`/, 'Card background is translucent without fading its contents');
assert.ok(!card.includes('styles.photoActionButton'), 'Small action buttons are removed');
assert.match(card, /capabilities\.isAdmin && \(\s*<View style=\{styles\.photoActionBar\}/, 'Maintenance actions are admin-only');
assert.match(card, /mediaTypes: \['images'\]/);
console.log('Passed: Google progress, card preparation and cancellation, action order, and admin maintenance');