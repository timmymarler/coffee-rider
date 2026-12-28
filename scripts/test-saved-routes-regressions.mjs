import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
const babel = require('@babel/core');

function loadModule(path, dependencies, globals = {}) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const { code } = babel.transformSync(source, {
    babelrc: false,
    configFile: false,
    plugins: ['@babel/plugin-transform-modules-commonjs'],
  });
  const module = { exports: {} };
  runInNewContext(code, {
    module,
    exports: module.exports,
    require: (name) => {
      assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
      return dependencies[name];
    },
    console: { log() {}, error() {}, warn() {} },
    ...globals,
  });
  return module.exports;
}

for (const platform of ['android', 'ios', 'web']) {
  const calls = [];
  const app = {};
  const dependencies = {
    '@react-native-async-storage/async-storage': {},
    'expo-constants': { expoConfig: { extra: { firebase: {} } } },
    'firebase/app': { initializeApp: () => app },
    'firebase/auth': { initializeAuth: () => ({}), getReactNativePersistence: () => ({}) },
    'firebase/firestore': {
      getFirestore: (firebaseApp) => { calls.push(['default', firebaseApp]); return {}; },
      initializeFirestore: (firebaseApp, settings) => { calls.push(['configured', firebaseApp, settings]); return {}; },
    },
    'firebase/functions': { getFunctions: () => ({}) },
    'firebase/storage': { getStorage: () => ({}) },
    'react-native': { Platform: { OS: platform } },
  };
  loadModule('../config/firebase.js', dependencies);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1], app);
  assert.equal(calls[0][0], platform === 'android' ? 'configured' : 'default');
  if (platform === 'android') assert.equal(calls[0][2].experimentalForceLongPolling, true);
}

const states = [];
let stateIndex = 0;
let previousDeps;
let pendingEffect;
let cleanup;
let user = { uid: 'test-user' };
const subscriptions = [];

const { useSavedRides: runSavedRides } = loadModule('../core/map/routes/useSavedRides.js', {
  '@config/firebase': { db: {} },
  '@context/AuthContext': { AuthContext: {} },
  '@core/utils/devMetrics': { incMetric() {} },
  'firebase/firestore': {
    collection: (_db, name) => name,
    where: (...args) => args,
    query: (name, ...constraints) => ({ name, constraints }),
    onSnapshot: (query, next, error) => {
      const subscription = { query, next, error, closed: false };
      subscriptions.push(subscription);
      return () => { subscription.closed = true; };
    },
  },
  react: {
    useContext: () => ({ user }),
    useState: (initial) => {
      const index = stateIndex++;
      if (!(index in states)) states[index] = initial;
      return [states[index], (value) => { states[index] = value; }];
    },
    useEffect: (effect, deps) => {
      if (!previousDeps || deps.some((value, index) => value !== previousDeps[index])) {
        previousDeps = deps;
        pendingEffect = effect;
      }
    },
  },
}, {
  Blob: class { constructor() { throw new Error('Ride records must not be serialized into blobs'); } },
  JSON: { stringify() { throw new Error('Ride records must not be serialized for logging'); } },
});

function render(enabled) {
  stateIndex = 0;
  const result = runSavedRides(enabled);
  if (pendingEffect) {
    if (cleanup) cleanup();
    cleanup = pendingEffect();
    pendingEffect = undefined;
  }
  return result;
}

render(false);
assert.equal(subscriptions.length, 0);
assert.equal(render(false).loading, false);
render(true);
assert.equal(subscriptions.length, 2);
assert.equal(render(true).loading, true);
assert.equal(subscriptions[0].query.name, 'rides');
assert.equal(subscriptions[1].query.name, 'routes');
subscriptions[0].next({ docs: [{ id: 'legacy', data: () => ({ ridePolyline: 'abc' }) }] });
assert.equal(render(true).loading, true);
subscriptions[1].next({ docs: [{ id: 'large', data: () => ({ routePolyline: 'x'.repeat(500000) }) }] });
const loaded = render(true);
assert.equal(loaded.loading, false);
assert.equal(loaded.rides.length, 2);
assert.equal(loaded.rides[0].routePolyline, 'abc');
render(false);
assert.ok(subscriptions.every((subscription) => subscription.closed));
assert.equal(render(false).loading, false);
render(true);
subscriptions[2].error({ code: 'unavailable', message: 'offline' });
subscriptions[3].next({ docs: [] });
assert.equal(render(true).loading, false);
render(false);
assert.ok(subscriptions.every((subscription) => subscription.closed));
user = null;
render(true);
assert.equal(subscriptions.length, 4);
assert.equal(render(true).rides.length, 0);

console.log('Saved routes regression checks passed.');