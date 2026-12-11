import assert from 'node:assert/strict';
import fs from 'node:fs';

const subscriptionScreen = fs.readFileSync(new URL('../core/screens/SubscriptionsScreen.js', import.meta.url), 'utf8');
const manageScreen = fs.readFileSync(new URL('../core/screens/ManageSubscriptionScreen.js', import.meta.url), 'utf8');
const layout = fs.readFileSync(new URL('../app/_layout.js', import.meta.url), 'utf8');
const pricingCardSource = subscriptionScreen.match(/function PricingCard\([\s\S]*?\n\}/);
assert.ok(pricingCardSource, 'Subscription plan card exists');
assert.equal((pricingCardSource[0].match(/<Pressable\b/g) || []).length, 1, 'A plan card must expose only one interactive press target');
assert.equal((pricingCardSource[0].match(/onPress=\{onPress\}/g) || []).length, 1, 'A plan selection must invoke its subscription handler once');
assert.match(pricingCardSource[0], /accessibilityRole="button"/);
const inactiveControls = layout.match(/\{!isMapScreen && \([\s\S]*?\n      \)\}/);
assert.ok(inactiveControls, 'Map controls are visible outside the map');
assert.match(inactiveControls[0], /name="crosshairs-gps"/);
assert.match(inactiveControls[0], /navigation-variant/);
assert.doesNotMatch(inactiveControls[0], /onPress=/, 'Map controls remain inactive outside the map');
assert.match(layout, /\{isMapScreen && \([\s\S]*?mapActions\?\.recenter\(\)/, 'The map retains its working recenter control');
assert.match(layout, /mapActions\?\.toggleFollow\(\)/, 'The map retains its Follow Me control');
assert.match(subscriptionScreen, /\{hasActiveSubscription \? \([\s\S]*?router\.push\('\/subscriptions\/manage'\)/);
const syncSource = subscriptionScreen.match(/const waitForEntitlementSync = useCallback\(async \(\) => \{[\s\S]*?\n  \}, \[refreshProfile\]\);/);
assert.ok(syncSource, 'Entitlement sync handler exists');
let refreshCount = 0;
let waitCount = 0;
const entitlementStateRef = { current: { isSubscribed: () => false, isInTrial: () => false } };
const waitForSync = new Function('useCallback', 'refreshProfile', 'entitlementStateRef', 'sleep', 'ENTITLEMENT_SYNC_MAX_ATTEMPTS', 'ENTITLEMENT_SYNC_INTERVAL_MS', `${syncSource[0]}; return waitForEntitlementSync;`)(
	callback => callback,
	async () => { refreshCount += 1; },
	entitlementStateRef,
	async () => { waitCount += 1; entitlementStateRef.current = { isSubscribed: () => true, isInTrial: () => true }; },
	10,
	2500,
);
assert.equal(await waitForSync(), true);
assert.equal(refreshCount, 2, 'The latest entitlement state is checked after each refresh');
assert.equal(waitCount, 1, 'Sync stops waiting once the subscription becomes active');
refreshCount = 0;
waitCount = 0;
entitlementStateRef.current = { isSubscribed: () => false, isInTrial: () => false };
const waitForMissingSync = new Function('useCallback', 'refreshProfile', 'entitlementStateRef', 'sleep', 'ENTITLEMENT_SYNC_MAX_ATTEMPTS', 'ENTITLEMENT_SYNC_INTERVAL_MS', `${syncSource[0]}; return waitForEntitlementSync;`)(
	callback => callback,
	async () => { refreshCount += 1; },
	entitlementStateRef,
	async () => { waitCount += 1; },
	10,
	2500,
);
assert.equal(await waitForMissingSync(), false);
assert.equal(refreshCount, 10, 'Missing entitlements stop after the configured attempts');
assert.equal(waitCount, 9);
assert.match(manageScreen, /\{hasActiveSubscription && \([\s\S]*?onPress=\{handleCancelSubscription\}/);
assert.match(manageScreen, /isCurrentlyInTrial \? \(subscription\?\.trialEndsAt \|\| subscription\?\.renewalDate\)/);
const backSource = manageScreen.match(/const handleBack = \(\) => \{[\s\S]*?\n  \};/);
assert.ok(backSource, 'Subscription back handler exists');
const navigationCalls = [];
const router = { canGoBack: () => true, back: () => navigationCalls.push('back'), replace: path => navigationCalls.push(path) };
const handleBack = new Function('router', `${backSource[0]}; return handleBack;`)(router);
handleBack();
router.canGoBack = () => false;
handleBack();
assert.deepEqual(navigationCalls, ['back', '/profile']);
assert.equal((manageScreen.match(/onPress=\{handleBack\}/g) || []).length, 2);
const handlerSource = manageScreen.match(/const handleCancelSubscription = async \(\) => \{[\s\S]*?\n  \};/);
assert.ok(handlerSource, 'Subscription cancellation handler exists');
const makeHandler = new Function('isAppleManagedSubscription', 'openAppleSubscriptionManagement', 'setCancelling', 'subscriptionProvider', 'subscription', 'cancelSubscription', 'user', 'Alert', 'renewalDateLabel', 'setConfirmingCancel', `${handlerSource[0]}; return handleCancelSubscription;`);
const calls = [];
const alerts = [];
const createHandler = (provider, subscription) => makeHandler(false, async () => {}, () => {}, provider, subscription, async value => calls.push(value), { uid: 'user-1' }, { alert: (...args) => alerts.push(args) }, '9 January 2027', () => {});
await createHandler('stripe', { stripeSubscriptionId: 'sub_trial', trialEndsAt: 123 })();
assert.deepEqual(calls, [{ userId: 'user-1', stripeSubscriptionId: 'sub_trial' }]);
assert.deepEqual(alerts[0], ['Cancellation Scheduled', 'You will keep Pro access until 9 January 2027.']);
await createHandler('stripe', { stripeSubscriptionId: null })();
assert.equal(calls.length, 1, 'A Stripe trial without an ID must not be cancelled locally');
assert.equal(alerts[1][0], 'Error');
console.log('Passed: trial management access and Stripe cancellation safety');