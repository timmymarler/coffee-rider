import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../core/map/navigationDisplayPreferences.js', import.meta.url), 'utf8')
  .replace(/^import .*;\n/gm, '')
  .replace(/export (const|function)/g, '$1');
let resolveLoad;
const stored = new Promise(resolve => { resolveLoad = resolve; });
const writes = [];
const storage = {
  getItem: () => stored,
  setItem: async (key, value) => { writes.push(JSON.parse(value)); },
};
const store = new Function('AsyncStorage', `${source}\nreturn { setNavigationDisplayPreference, get: () => preferences };`)(storage);
store.setNavigationDisplayPreference('speed', false);
resolveLoad(JSON.stringify({ speed: true, maneuver: false, instruction: 'invalid' }));
await new Promise(resolve => setImmediate(resolve));
assert.deepEqual(store.get(), { speed: false, maneuver: false, instruction: true, trip: true });
assert.deepEqual(writes.at(-1), store.get());
store.setNavigationDisplayPreference('trip', false);
store.setNavigationDisplayPreference('instruction', false);
await new Promise(resolve => setImmediate(resolve));
assert.deepEqual(writes.at(-1), { speed: false, maneuver: false, instruction: false, trip: false });
const stationarySource = fs.readFileSync(new URL('../core/map/navigationStationary.js', import.meta.url), 'utf8')
  .replace(/export (const|function)/g, '$1');
const { updateStationarySample, isNavigationStationary, getStationaryLocationIssue } = new Function(`${stationarySource}\nreturn { updateStationarySample, isNavigationStationary, getStationaryLocationIssue };`)();
const location = (timestamp, speed = 0, accuracy = 10) => ({ timestamp, coords: { speed, accuracy } });
let sample = updateStationarySample(null, location(1000), 1000);
assert.equal(isNavigationStationary(sample, 1000), false);
sample = updateStationarySample(sample, location(4000), 4000);
sample = updateStationarySample(sample, location(6000), 6000);
assert.equal(isNavigationStationary(sample, 6000), true, 'Five seconds of fresh low-speed samples enable settings');
assert.equal(isNavigationStationary(sample, 11001), false, 'Stale samples disable settings');
assert.equal(updateStationarySample(sample, location(7000, 2), 7000), null, 'Movement disables settings');
assert.equal(updateStationarySample(sample, location(7000, null), 7000), null, 'Missing speed disables settings');
assert.equal(updateStationarySample(sample, location(7000, 0, 100), 7000), null, 'Poor accuracy disables settings');
assert.equal(updateStationarySample(sample, location(7000), 13000), null, 'Old readings cannot enable settings');
assert.equal(getStationaryLocationIssue(location(7000, null), 7000), 'speed unavailable');
assert.equal(getStationaryLocationIssue(location(7000, 2), 7000), 'moving');
assert.equal(getStationaryLocationIssue(location(7000, 0, 100), 7000), 'location accuracy unavailable');
assert.equal(getStationaryLocationIssue(location(7000), 13000), 'location stale');
assert.equal(getStationaryLocationIssue(location(7000), 7000), null);
const navigationScreen = fs.readFileSync(new URL('../core/screens/MapScreenRN-TomTom.js', import.meta.url), 'utf8');
const profileScreen = fs.readFileSync(new URL('../core/screens/ProfileScreen.js', import.meta.url), 'utf8');
for (const key of ['speed', 'maneuver', 'instruction', 'trip']) {
  assert.match(navigationScreen, new RegExp(`navigationDisplay\\.${key}\\s*&&`), `${key} controls its full-screen section`);
}
assert.match(navigationScreen, /disabled=\{!canEditNavigationOptions\}/, 'Navigation switches lock when not stationary');
assert.match(navigationScreen, /isNavigationStationary\(stationarySampleRef\.current, Date\.now\(\)\)/, 'Switch changes recheck fresh GPS data');
assert.match(navigationScreen, /Location\.getCurrentPositionAsync\(\{ accuracy: Location\.Accuracy\.High \}\)/, 'Full-screen settings request fresh GPS fixes when stationary updates are sparse');
assert.match(navigationScreen, /setInterval\(requestStationarySample, 2000\)/, 'Fresh GPS fixes are requested periodically while full-screen navigation is open');
assert.match(navigationScreen, /stationaryIssueRef\.current = 'waiting for GPS'/, 'The first GPS reading is logged even when valid');
assert.match(navigationScreen, /\[Navigation settings\] Location request failed/, 'Failed GPS requests have a diagnostic');
assert.match(navigationScreen, /timestamp < lastStationaryLocationTimeRef\.current\) return/, 'Out-of-order GPS fixes cannot override newer movement');
assert.match(profileScreen, /<NavigationDisplayOptions preferences=\{navigationDisplay\}/, 'Profile uses the shared preferences');
assert.match(profileScreen, /\[\["imperial", "Imperial"\], \["metric", "Metric"\]\]/, 'Profile offers both existing unit choices');
console.log('Passed: navigation display preferences load, persist, and preserve concurrent changes');