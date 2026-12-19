import assert from 'node:assert/strict';
import fs from 'node:fs';

const screen = fs.readFileSync(new URL('../core/map/components/PlaceCard.js', import.meta.url), 'utf8');
const capabilitiesSource = fs.readFileSync(new URL('../core/roles/capabilities.js', import.meta.url), 'utf8')
  .replace(/export (const|function)/g, '$1');
const getCapabilities = new Function(`${capabilitiesSource}\nreturn getCapabilities;`)();
assert.equal(getCapabilities('pro').maxGooglePhotosPerPlace, 3, 'Pro users can view up to three Google photos');
assert.equal(getCapabilities('admin').maxGooglePhotosPerPlace, 10, 'Admins can view up to ten Google photos');
for (const role of ['guest', 'user', 'place-owner']) {
  assert.equal(getCapabilities(role).canViewGooglePhotos, false, `${role} photo access remains restricted`);
}
assert.match(screen, /googlePhotos\s*\.slice\(0, capabilities\.maxGooglePhotosPerPlace \|\| 0\)/, 'The carousel reapplies the current role limit');
const effect = screen.match(/useEffect\(\(\) => \{\n    if \(!googlePlaceId\) return;[\s\S]*?\n  \}, \[safePlace\?\.id, googlePlaceId,[\s\S]*?\]\);/);
assert.ok(effect, 'Google place photo loading effect exists');
let requests = 0;
let loadedPhotos;
const lastGooglePhotoFetchRef = { current: null };
const runEffect = new Function('useEffect', 'fetchGooglePhotoRefs', 'canUseGooglePlacesAccess', 'lastGooglePhotoFetchRef', 'setGooglePhotos', 'isGooglePhotoDailyQuotaExceeded', 'options', `
  const googlePlaceId = options.placeId || 'place-1';
  const capabilities = { canViewGooglePhotos: options.canView !== false, maxGooglePhotosPerPlace: 1 };
  const canUseGooglePlacesApi = options.canSearch !== false;
  const safePlace = { id: googlePlaceId, photos: { google: ['expired-photo'], cr: options.crPhotos || [] }, rating: 5 };
  const googlePhotos = [];
  const googleRatingLive = null;
  const GOOGLE_PLACE_PHOTOS_ENABLED = options.enabled !== false;
  const allowGooglePhotoFetch = { placeId: options.allowedPlaceId || googlePlaceId, allowed: options.allowFetch !== false };
  const photoIndex = options.photoIndex || 0;
  const setLoadingGooglePhotos = () => {};
  const setAttemptedGooglePhotoFetch = () => {};
  const setGoogleRatingLive = () => {};
  const setGoogleRatingCountLive = () => {};
  const trackUsageEventSafe = () => {};
  ${effect[0]}
`);
const invoke = (fetchPhotos = async () => { requests += 1; return ['fresh-photo']; }, checkAccess = async () => true, options = {}) => {
  let cleanup;
  runEffect(callback => { cleanup = callback(); }, fetchPhotos, checkAccess, lastGooglePhotoFetchRef, photos => { loadedPhotos = photos; }, () => false, options);
  return () => cleanup?.();
};
invoke();
await new Promise(resolve => setImmediate(resolve));
assert.equal(requests, 1, 'Expired stored names do not prevent requesting fresh photo names');
assert.deepEqual(loadedPhotos, ['fresh-photo']);
invoke();
await new Promise(resolve => setImmediate(resolve));
assert.equal(requests, 1, 'Repeated renders do not create repeated photo requests');
lastGooglePhotoFetchRef.current = null;
loadedPhotos = undefined;
let resolvePhotos;
const pendingPhotos = new Promise(resolve => { resolvePhotos = resolve; });
const fetchPending = () => { requests += 1; return pendingPhotos; };
const cleanup = invoke(fetchPending);
await new Promise(resolve => setImmediate(resolve));
cleanup();
invoke(fetchPending);
await new Promise(resolve => setImmediate(resolve));
assert.equal(requests, 2, 'An in-flight lookup is reused after an effect restart');
resolvePhotos(['pending-photo']);
await new Promise(resolve => setImmediate(resolve));
assert.deepEqual(loadedPhotos, ['pending-photo'], 'The restarted effect receives the in-flight result');
lastGooglePhotoFetchRef.current = null;
let resolveAccess;
const pendingAccess = new Promise(resolve => { resolveAccess = resolve; });
const cleanupBeforeAccess = invoke(fetchPending, () => pendingAccess);
cleanupBeforeAccess();
resolveAccess(true);
await new Promise(resolve => setImmediate(resolve));
assert.equal(requests, 2, 'An obsolete effect does not start a lookup after access resolves');
for (const options of [{ canView: false }, { canSearch: false }, { enabled: false }, { crPhotos: ['cr-photo', 'cr-photo-2'], allowFetch: false }, { crPhotos: ['cr-photo', 'cr-photo-2'], allowedPlaceId: 'old-place', photoIndex: 1 }, { crPhotos: ['cr-photo', 'cr-photo-2'], photoIndex: 0 }]) {
  lastGooglePhotoFetchRef.current = null;
  invoke(fetchPending, async () => true, options);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests, 2, 'Restricted or lazy-loaded photos do not trigger requests');
}
invoke(fetchPending, async () => false);
await new Promise(resolve => setImmediate(resolve));
assert.equal(requests, 2, 'Blocked access does not trigger a request');
lastGooglePhotoFetchRef.current = null;
invoke(async () => { requests += 1; return ['fresh-photo']; }, async () => true, { crPhotos: ['cr-photo', 'cr-photo-2'], photoIndex: 1 });
await new Promise(resolve => setImmediate(resolve));
assert.equal(requests, 3, 'Reaching the final CR photo permits a Google photo lookup');
lastGooglePhotoFetchRef.current = null;
const fetchEmpty = async () => { requests += 1; return []; };
invoke(fetchEmpty);
await new Promise(resolve => setImmediate(resolve));
invoke(fetchEmpty);
await new Promise(resolve => setImmediate(resolve));
assert.equal(requests, 4, 'Empty or failed lookups do not repeatedly request photos');
lastGooglePhotoFetchRef.current = null;
let resolveOldPlace;
const oldPlacePhotos = new Promise(resolve => { resolveOldPlace = resolve; });
const cleanupOldPlace = invoke(() => oldPlacePhotos, async () => true, { placeId: 'old-place' });
await new Promise(resolve => setImmediate(resolve));
cleanupOldPlace();
invoke(async () => ['new-place-photo'], async () => true, { placeId: 'new-place' });
await new Promise(resolve => setImmediate(resolve));
resolveOldPlace(['old-place-photo']);
await new Promise(resolve => setImmediate(resolve));
assert.deepEqual(loadedPhotos, ['new-place-photo'], 'An old place cannot overwrite the new place photos');
assert.doesNotMatch(screen, /updatePayload\["photos\.google"\]/, 'Refresh does not persist expiring Google photo references');
assert.match(screen, /url: buildGooglePhotoUrl\(photo\.name\),\s*name: photo\.name,/, 'The photo resource name reaches the image resolver');
assert.match(screen, /if \(!active \|\| requestedNameRef\.current === photo\.name\) return;/, 'Off-screen photos do not issue media requests');
assert.match(screen, /active=\{index === photoIndex\}/, 'Only the visible carousel photo is activated');
const utility = fs.readFileSync(new URL('../core/map/utils/fetchGooglePhotoRefs.js', import.meta.url), 'utf8');
const utilityBody = utility.replace(/^import .*;\n/gm, '').replace(/export (async )?function/g, '$1function');
const loadUtility = new Function('Constants', 'canUseGooglePlacesAccess', 'fetch', `${utilityBody}\nreturn { fetchGooglePhotoRefs, resolveGooglePhotoUri, isGooglePhotoDailyQuotaExceeded };`);
const attribution = { displayName: 'Photographer', uri: '//maps.google.com/example' };
const googleUtility = loadUtility({ expoConfig: { extra: { googlePlacesApiKey: 'test-key' } } }, async () => true, async () => ({
  ok: true,
  json: async () => ({ photos: [{ name: 'fresh-photo', authorAttributions: [attribution] }] }),
}));
assert.deepEqual(await googleUtility.fetchGooglePhotoRefs('place-1'), [{ name: 'places/place-1/photos/fresh-photo', authorAttributions: [attribution] }], 'Bare photo names are qualified with their place resource path');
const multiplePhotos = loadUtility({ expoConfig: { extra: {} } }, async () => true, async () => ({
  ok: true,
  json: async () => ({ photos: Array.from({ length: 12 }, (_, index) => ({ name: `places/place-1/photos/photo-${index}` })) }),
}));
assert.equal((await multiplePhotos.fetchGooglePhotoRefs('place-1', getCapabilities('pro').maxGooglePhotosPerPlace)).length, 3, 'Pro photo requests respect the three-photo limit');
assert.equal((await multiplePhotos.fetchGooglePhotoRefs('place-1', getCapabilities('admin').maxGooglePhotosPerPlace)).length, 10, 'Admin photo requests respect the ten-photo limit');
const requestUrls = [];
const requestTimes = [];
const resolvePhoto = loadUtility({ expoConfig: { extra: { googlePlacesApiKey: 'test-key' } } }, async () => true, async url => {
  requestUrls.push(url);
  requestTimes.push(Date.now());
  return { ok: true, json: async () => ({ photoUri: 'https://lh3.googleusercontent.com/photo' }) };
});
const [firstResolvedPhoto, secondResolvedPhoto] = await Promise.all([
  resolvePhoto.resolveGooglePhotoUri('places/place-1/photos/photo-1'),
  resolvePhoto.resolveGooglePhotoUri('places/place-1/photos/photo-2'),
]);
assert.deepEqual(firstResolvedPhoto, { uri: 'https://lh3.googleusercontent.com/photo', error: null });
assert.deepEqual(secondResolvedPhoto, { uri: 'https://lh3.googleusercontent.com/photo', error: null });
assert.ok(requestTimes[1] - requestTimes[0] >= 950, 'Concurrent media requests are globally paced at about one per second');
const mediaRequest = new URL(requestUrls[0]);
assert.equal(mediaRequest.searchParams.get('skipHttpRedirect'), 'true', 'Google media redirects are resolved explicitly');
assert.equal(mediaRequest.searchParams.get('maxWidthPx'), '400');
assert.equal(mediaRequest.searchParams.get('key'), 'test-key');
assert.deepEqual(await resolvePhoto.resolveGooglePhotoUri('Ab43m-legacy-photo-reference'), { uri: null, error: 'invalid_name' }, 'Legacy references are rejected by the New Photos endpoint');
assert.equal(requestUrls.length, 2, 'Legacy references do not trigger media requests');
const loadBlockedResponse = loadUtility({ expoConfig: { extra: {} } }, async () => true, async () => ({ ok: false, status: 403 }));
const loadMissingUri = loadUtility({ expoConfig: { extra: { googlePlacesApiKey: 'test-key' } } }, async () => true, async () => ({
  ok: true,
  json: async () => ({ name: 'places/place-1/photos/photo-1' }),
}));
const originalWarn = console.warn;
const warnings = [];
try {
  console.warn = (...args) => warnings.push(args);
  assert.deepEqual(await resolvePhoto.resolveGooglePhotoUri('Ab43m-legacy-photo-reference'), { uri: null, error: 'invalid_name' });
  assert.deepEqual(await loadBlockedResponse.fetchGooglePhotoRefs('place-1'), [], 'Failed details requests return no photos');
  assert.deepEqual(await loadBlockedResponse.resolveGooglePhotoUri('places/place-1/photos/photo-1'), { uri: null, error: 'http_403', detail: null }, 'Failed media requests return a status code');
  assert.deepEqual(await loadMissingUri.resolveGooglePhotoUri('places/place-1/photos/photo-1'), { uri: null, error: 'missing_uri' }, 'Media responses without photoUri are rejected');
} finally {
  console.warn = originalWarn;
}
assert.ok(warnings.some(args => args[1] === 403), 'Failed Google requests report their HTTP status');
assert.ok(warnings.some(args => args[0] === '[Google photos] Media response did not contain photoUri'));
let rateLimitedRequestCount = 0;
const loadRateLimitedMedia = loadUtility({ expoConfig: { extra: { googlePlacesApiKey: 'test-key' } } }, async () => true, async () => {
  rateLimitedRequestCount += 1;
  return { ok: false, status: 429, json: async () => ({ error: { message: "Quota exceeded for quota metric 'GetPhotoMediaRequest' and limit 'GetPhotoMediaRequest per day'" } }) };
});
assert.deepEqual(await loadRateLimitedMedia.resolveGooglePhotoUri('places/place-1/photos/photo-1'), {
  uri: null,
  error: 'daily_quota_exceeded',
  detail: "Quota exceeded for quota metric 'GetPhotoMediaRequest' and limit 'GetPhotoMediaRequest per day'",
});
assert.equal(rateLimitedRequestCount, 1, '429 responses are not automatically retried');
assert.equal(loadRateLimitedMedia.isGooglePhotoDailyQuotaExceeded(), true, 'Daily quota exhaustion is remembered for this app session');
assert.deepEqual(await loadRateLimitedMedia.resolveGooglePhotoUri('places/place-1/photos/photo-2'), {
  uri: null,
  error: 'daily_quota_exceeded',
  detail: "Google's daily photo quota has been reached.",
});
assert.equal(rateLimitedRequestCount, 1, 'Further media calls are suppressed after daily quota exhaustion');
let queuedRequestCount = 0;
const queuedQuota = loadUtility({ expoConfig: { extra: {} } }, async () => true, async () => {
  queuedRequestCount += 1;
  return {
    ok: false,
    status: 429,
    json: async () => ({ error: { message: 'GetPhotoMediaRequest per day quota exceeded' } }),
  };
});
const queuedResults = await Promise.all([
  queuedQuota.resolveGooglePhotoUri('places/place-1/photos/photo-1'),
  queuedQuota.resolveGooglePhotoUri('places/place-1/photos/photo-2'),
]);
assert.equal(queuedRequestCount, 1, 'Already queued media calls stop after the daily quota response');
assert.ok(queuedResults.every(result => result.error === 'daily_quota_exceeded'));
const realDateNow = Date.now;
try {
  for (const [blockedAt, beforeReset, afterReset] of [
    ['2026-12-18T07:55:00Z', '2026-12-18T07:59:59Z', '2026-12-18T08:00:00Z'],
    ['2026-07-18T06:55:00Z', '2026-07-18T06:59:59Z', '2026-07-18T07:00:00Z'],
  ]) {
    Date.now = () => Date.parse(blockedAt);
    const dailyQuota = loadUtility({ expoConfig: { extra: {} } }, async () => true, async () => ({
      ok: false,
      status: 429,
      json: async () => ({ error: { message: 'GetPhotoMediaRequest per day quota exceeded' } }),
    }));
    await dailyQuota.resolveGooglePhotoUri('places/place-1/photos/photo-1');
    Date.now = () => Date.parse(beforeReset);
    assert.equal(dailyQuota.isGooglePhotoDailyQuotaExceeded(), true, 'Daily quota remains blocked before Pacific midnight');
    Date.now = () => Date.parse(afterReset);
    assert.equal(dailyQuota.isGooglePhotoDailyQuotaExceeded(), false, 'Daily quota resets at Pacific midnight');
  }
  const blockedAt = Date.parse('2026-12-18T12:00:00Z');
  Date.now = () => blockedAt;
  const loadWithoutTimezone = new Function('Constants', 'canUseGooglePlacesAccess', 'fetch', 'Intl', `${utilityBody}\nreturn { resolveGooglePhotoUri, isGooglePhotoDailyQuotaExceeded };`);
  const fallbackQuota = loadWithoutTimezone(
    { expoConfig: { extra: {} } },
    async () => true,
    async () => ({ ok: false, status: 429, json: async () => ({ error: { message: 'GetPhotoMediaRequest per day quota exceeded' } }) }),
    { DateTimeFormat: () => { throw new Error('Timezone unavailable'); } },
  );
  await fallbackQuota.resolveGooglePhotoUri('places/place-1/photos/photo-1');
  Date.now = () => blockedAt + 24 * 60 * 60 * 1000 - 1;
  assert.equal(fallbackQuota.isGooglePhotoDailyQuotaExceeded(), true, 'Timezone fallback keeps the guard active for 24 hours');
  Date.now = () => blockedAt + 24 * 60 * 60 * 1000;
  assert.equal(fallbackQuota.isGooglePhotoDailyQuotaExceeded(), false, 'Timezone fallback eventually clears the guard');
} finally {
  Date.now = realDateNow;
}
assert.match(screen, /item\.authorAttributions\.map/, 'Photo credits are rendered with the image');
assert.match(screen, /visible=\{Boolean\(fullScreenPhoto\)\}/, 'Photo viewer opens in a full-screen modal');
assert.match(screen, /onImagePress=\{\(resolvedUri\) => openFullScreenPhoto\(resolvedUri, item\)\}/, 'Google photo viewer reuses the already-resolved image URI');
assert.match(screen, /fullScreenPhoto\.authorAttributions\.map/, 'Google photo attribution remains visible in full screen');
assert.match(screen, /Google photos are temporarily unavailable today\. Please try again later\./, 'Daily quota errors use a friendly message');
assert.doesNotMatch(screen, /photoState\.detail/, 'Raw Google quota details are not shown to users');
console.log('Passed: fresh Google photo names and bounded requests');