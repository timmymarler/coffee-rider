import assert from 'node:assert/strict';
import fs from 'node:fs';
import admin from 'firebase-admin';

const source = fs.readFileSync(new URL('../functions/usageAnalytics.js', import.meta.url), 'utf8');
const handlerSource = source.match(/export const trackUsageEvent = functions[\s\S]*?\.https\.onCall\((async \(data, context\) => \{[\s\S]*?\n  \})\);/);
assert.ok(handlerSource, 'Usage event handler exists');
const operations = [];
let commitCount = 0;
const firestore = {
  doc: path => ({ path, collection: name => ({ doc: id => ({ path: `${path}/${name}/${id}` }) }) }),
  batch: () => ({
    set: (...args) => operations.push(['set', ...args]),
    update: (...args) => operations.push(['update', ...args]),
    commit: async () => { commitCount += 1; },
  }),
};
const FieldValue = { serverTimestamp: () => 'timestamp', increment: amount => ({ increment: amount }) };
class HttpsError extends Error { constructor(code, message) { super(message); this.code = code; } }
const handler = new Function('firestore', 'FieldValue', 'getUserRole', 'getTodayKey', 'normalizeType', 'normalizeEvent', 'TRACKED_EVENTS', 'admin', 'functions', `return ${handlerSource[1]}`)(
  firestore, FieldValue, async () => 'pro', () => '2026-12-09',
  type => ['search', 'route', 'photo', 'navigation'].includes(type) ? type : 'other',
  event => event, new Set(['search_query']), admin, { https: { HttpsError } },
);
await assert.rejects(handler({}, {}), error => error.code === 'unauthenticated');
assert.equal(commitCount, 0);
await handler({ type: 'search', event: 'search_query', meta: { query: 'private search' } }, { auth: { uid: 'user-1' } });
assert.equal(commitCount, 1);
assert.equal(operations[0][1].path, 'usageDaily/2026-12-09');
assert.equal(operations[1][2]['counts.search'].increment, 1);
assert.equal(operations[2][1].path, 'usageDaily/2026-12-09/usageUserDaily/user-1');
assert.equal(operations[2][2].expiresAt.toMillis(), Date.parse('2026-12-09T00:00:00.000Z') + 90 * 24 * 60 * 60 * 1000);
assert.deepEqual(operations[2][2].counts, { search: { increment: 1 } });
assert.deepEqual(operations[2][2].events, { search_query: { increment: 1 } });
assert.equal(JSON.stringify(operations).includes('private search'), false);
await handler({ type: 'search', event: 'personal_search_term' }, { auth: { uid: 'user-1' } });
assert.deepEqual(operations[5][2].events, { unknown: { increment: 1 } }, 'Unrecognised event names are not stored per user');
const statsSource = source.match(/export const getDailyUsageStats = functions[\s\S]*?\.https\.onCall\((async \(data, context\) => \{[\s\S]*?\n  \})\);/);
assert.ok(statsSource, 'Usage dashboard handler exists');
const today = new Date().toISOString().slice(0, 10);
const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
const makeDay = (dayKey, users) => ({
  data: () => ({ dayKey, totalCount: 2, counts: { search: 2 }, events: { search_query: 2 } }),
  ref: { collection: () => ({ get: async () => ({ docs: users }) }) },
});
const userDay = (id, data) => ({ id, data: () => data });
const dailyDocs = [
  makeDay(today, [userDay('user-1', { totalCount: 2, counts: { search: 2 }, events: { search_query: 2 } })]),
  makeDay(yesterday, [
    userDay('user-1', { totalCount: 3, counts: { route: 3 }, events: { route_saved: 3 } }),
    userDay('user-2', { totalCount: 1, counts: { navigation: 1 }, events: { follow_me_started: 1 } }),
  ]),
  makeDay('9999-12-31', [userDay('future-user', { totalCount: 100, counts: { route: 100 } })]),
];
const query = docs => ({ where() { return this; }, orderBy() { return this; }, get: async () => ({ docs }) });
const statsFirestore = {
  collection: name => query(name === 'usageDaily' ? dailyDocs : []),
  collectionGroup: () => query([]),
  doc: path => ({ get: async () => ({ data: () => path === 'users/user-1' ? { displayName: ' Rider One ' } : {} }) }),
};
const adminGuardSource = source.match(/async function assertAdmin\(uid\) \{[\s\S]*?\n\}/);
assert.ok(adminGuardSource, 'Admin role guard exists');
const assertAdmin = new Function('getUserRole', 'functions', `${adminGuardSource[0]}; return assertAdmin;`)(
  async uid => uid === 'admin' ? 'admin' : 'user', { https: { HttpsError } },
);
const statsHandler = new Function('firestore', 'assertAdmin', 'readTypeCount', 'ALLOWED_TYPES', 'TRACKED_EVENTS', 'inferSubscriptionProvider', 'getDocTimestampMs', 'functions', `return ${statsSource[1]}`)(
  statsFirestore,
  assertAdmin,
  (row, type) => Number(row?.counts?.[type] || 0),
  new Set(['search', 'route', 'photo', 'navigation', 'other']), new Set(['search_query', 'route_saved', 'follow_me_started']),
  () => null, () => 0, { https: { HttpsError } },
);
await assert.rejects(statsHandler({}, {}), error => error.code === 'unauthenticated');
await assert.rejects(statsHandler({}, { auth: { uid: 'user-1' } }), error => error.code === 'permission-denied');
const stats = await statsHandler({ days: 30 }, { auth: { uid: 'admin' } });
assert.equal(stats.users.length, 2, 'Future activity is outside the selected range');
assert.equal(stats.users[0].displayName, 'Rider One');
assert.equal(stats.users[0].activeDays, 2);
assert.equal(stats.users[0].totalCount, 5);
assert.equal(stats.users[0].counts.search, 2);
assert.equal(stats.users[0].counts.route, 3);
assert.deepEqual(stats.users[0].events, { search_query: 2, route_saved: 3 });
assert.equal(stats.users[1].displayName, 'Unknown user');
assert.equal(stats.events.search_query, 4, 'Action totals include each day but exclude future days');
const indexConfig = JSON.parse(fs.readFileSync(new URL('../firestore.indexes.json', import.meta.url), 'utf8'));
assert.ok(indexConfig.fieldOverrides.some(field => field.collectionGroup === 'usageUserDaily' && field.fieldPath === 'expiresAt' && field.ttl === true), 'Per-user activity has a TTL policy');
console.log('Passed: authenticated recording and admin-only per-user usage aggregation');