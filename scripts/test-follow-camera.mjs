import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../core/screens/MapScreenRN-TomTom.js', import.meta.url), 'utf8');
const zoomMatch = source.match(/const FOLLOW_ZOOM = Platform\.OS === "ios" \? (\d+) : (\d+);/);
assert.ok(zoomMatch, 'Platform-specific follow zoom exists');
const iosZoom = Number(zoomMatch[1]);
assert.equal(Number(zoomMatch[2]), 17, 'Android follow zoom is unchanged');
const altitudeMatch = source.match(/cameraConfig\.altitude = (Math\.pow\(2, 13 - effectiveZoom\) \* 10);/);
assert.ok(altitudeMatch, 'iOS follow altitude conversion exists');
const altitudeFor = new Function('effectiveZoom', `return ${altitudeMatch[1]};`);
assert.equal(altitudeFor(iosZoom), 640, 'iOS follow uses the original starting altitude');
assert.match(source, /recenterOnUser\(\{ zoom: FOLLOW_ZOOM, pitch: 35, followMode: true \}\)/);
assert.match(source, /const preserveIosCamera = Platform\.OS === "ios" && followMode && preserveZoom;/);
assert.match(source, /!preserveIosCamera && pitch !== null/);
assert.match(source, /if \(!preserveIosCamera && effectiveZoom !== null\)/);
assert.match(source, /if \(Platform\.OS === "ios" && followMode && preserveZoom && isAnimatingRef\.current\) return;/);
assert.match(source, /mapRef\.current\.animateCamera\(cameraConfig, \{ duration: 350 \}\)/);
assert.match(source, /followNavigation=\{followUser && !hasArrivedAtDestination\}/);

const inRegionSource = source.match(/function inRegion\(p, region\) \{[\s\S]*?\n\}/)?.[0];
const expandRegionSource = source.match(/function expandRegion\(region, factor = 1\.4\) \{[\s\S]*?\n\}/)?.[0];
assert.ok(inRegionSource && expandRegionSource, 'Map region helpers exist');
const { inRegion, expandRegion } = new Function(`${inRegionSource}\n${expandRegionSource}\nreturn { inRegion, expandRegion };`)();
const tiltedRegion = expandRegion({ latitude: 0, longitude: 0, latitudeDelta: 0.01, longitudeDelta: 0.01, south: -0.01, north: 0.03, west: -0.02, east: 0.01 });
assert.equal(inRegion({ latitude: 0.025, longitude: -0.015 }, tiltedRegion), true, 'Places visible ahead on a tilted map are included');
assert.equal(inRegion({ latitude: 0.05, longitude: 0 }, tiltedRegion), false, 'Places outside the padded view are excluded');
const standardRegion = expandRegion({ latitude: 0, longitude: 0, latitudeDelta: 0.01, longitudeDelta: 0.01 });
assert.equal(inRegion({ latitude: 0.006, longitude: 0 }, standardRegion), true, 'Maps without visible bounds retain the existing padding');

const nativeSource = fs.readFileSync(new URL('../android/app/src/main/java/com/timmy/marler/coffeerider/CoffeeRiderTomTomMapViewManager.kt', import.meta.url), 'utf8');
assert.match(nativeSource, /if \(!cameraChangeScheduled\) \{\s*cameraChangeScheduled = true\s*cameraEventHandler\.postDelayed\(dispatchCameraChange, CAMERA_EVENT_INTERVAL_MS\)/);
assert.match(nativeSource, /cameraChangeScheduled = false\s*val map = tomTomMap/);
assert.match(nativeSource, /corners\.minOf \{ it\.longitude \}/);
assert.match(nativeSource, /corners\.maxOf \{ it\.longitude \}/);
console.log('Passed: follow cameras, route-free follow, and nearby marker region updates');