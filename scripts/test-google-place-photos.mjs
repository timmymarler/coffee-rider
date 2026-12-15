import assert from 'node:assert/strict';
import fs from 'node:fs';

const screen = fs.readFileSync(new URL('../core/map/components/PlaceCard.js', import.meta.url), 'utf8');
const effect = screen.match(/useEffect\(\(\) => \{\n    if \(!googlePlaceId\) return;[\s\S]*?\n  \}, \[safePlace\?\.id, googlePlaceId,[\s\S]*?\]\);/);
assert.ok(effect, 'Google place photo loading effect exists');
let requests = 0;
let loadedPhotos;
const lastGooglePhotoFetchRef = { current: null };
const runEffect = new Function('useEffect', 'fetchGooglePhotoRefs', 'canUseGooglePlacesAccess', 'lastGooglePhotoFetchRef', 'setGooglePhotos', 'options', `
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
  runEffect(callback => { cleanup = callback(); }, fetchPhotos, checkAccess, lastGooglePhotoFetchRef, photos => { loadedPhotos = photos; }, options);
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
const utility = fs.readFileSync(new URL('../core/map/utils/fetchGooglePhotoRefs.js', import.meta.url), 'utf8');
const utilityBody = utility.replace(/^import .*;\n/gm, '').replace('export async function', 'async function');
const loadUtility = new Function('Constants', 'canUseGooglePlacesAccess', 'fetch', `${utilityBody}\nreturn fetchGooglePhotoRefs;`);
const attribution = { displayName: 'Photographer', uri: '//maps.google.com/example' };
const loadPhotoRefs = loadUtility({ expoConfig: { extra: {} } }, async () => true, async () => ({
  ok: true,
  json: async () => ({ photos: [{ name: 'fresh-photo', authorAttributions: [attribution] }] }),
}));
assert.deepEqual(await loadPhotoRefs('place-1'), [{ name: 'fresh-photo', authorAttributions: [attribution] }], 'Photo credits are retained with their photo');
const loadBlockedResponse = loadUtility({ expoConfig: { extra: {} } }, async () => true, async () => ({ ok: false, status: 403 }));
const originalWarn = console.warn;
const warnings = [];
try {
  console.warn = (...args) => warnings.push(args);
  assert.deepEqual(await loadBlockedResponse('place-1'), [], 'Failed details requests return no photos');
} finally {
  console.warn = originalWarn;
}
assert.equal(warnings[0]?.[1], 403, 'Failed details requests report their HTTP status');
assert.match(screen, /item\.authorAttributions\.map/, 'Photo credits are rendered with the image');
console.log('Passed: fresh Google photo names and bounded requests');