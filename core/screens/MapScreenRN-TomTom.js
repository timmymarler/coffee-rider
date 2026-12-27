import { db } from "@config/firebase";
import { RoutingPreferencesContext } from "@context/RoutingPreferencesContext";
import { TabBarContext } from "@context/TabBarContext";
import { useTheme } from "@context/ThemeContext";
import { sendBleDirectionsFrame } from "@core/ble/directionsTransmitter";
import NavigationDisplayOptions from "@core/components/NavigationDisplayOptions";
import {
    GOOGLE_PLACES_LIVE_SEARCH_ENABLED,
    GOOGLE_TEXT_SEARCH_DAILY_LIMIT,
    GOOGLE_TEXT_SEARCH_DAILY_LIMIT_ENABLED,
} from "@core/config/launchFlags";
import { canUseGooglePlacesAccess } from "@core/google/googlePlacesAccess";
import MapView, { Marker, Polyline } from "@core/map/nativeMaps";
import RouteDragSurface from "@core/map/RouteDragSurface";
import { useNavigationDisplayPreferences } from "@core/map/navigationDisplayPreferences";
import { getStationaryLocationIssue, isNavigationStationary, updateStationarySample } from "@core/map/navigationStationary";
import { getSdkRoundaboutPanel } from "@core/map/sdkRoundaboutPanel";
import { prepareRouteWaypointInsertion } from "@core/map/routeShaping";
import TomTomEmbeddedMap from "@core/map/tomtomEmbeddedMap";
import { getNativeTomTomRoute, hasNativeTomTomRoute, initializeTomTomNavigation, isTomTomTesterBuild, setTomTomVoiceEnabled, simulateTomTomDetour, startTomTomNavigation, stopTomTomNavigation, subscribeTomTomNavigation } from "@core/map/tomtomNavigationSdk";
import { debugLog } from "@core/utils/debugLog";
import { incMetric } from "@core/utils/devMetrics";
import AsyncStorage from "@react-native-async-storage/async-storage";
import Constants from "expo-constants";
import { arrayUnion, collection, doc, getDoc, getDocs, onSnapshot, updateDoc } from "firebase/firestore";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, AppState, Dimensions, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, ToastAndroid, TouchableOpacity, useColorScheme, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Circle, Path, Polygon, Svg, Text as SvgText } from "react-native-svg";

const INITIAL_FREE_MAP_TOAST_MS = 3500;
const MAP_TIP_DISPLAY_MS = 5000;
const GOOGLE_TEXT_SEARCH_CACHE = new Map();
const GOOGLE_TEXT_SEARCH_INFLIGHT = new Map();
const GOOGLE_TEXT_SEARCH_PERSIST_PREFIX = "@cr_google_text_search_cache_v1";
const AUTO_REROUTE_DAILY_COUNTER_PREFIX = "@cr_auto_reroute_counter";
const LOCATION_ERROR_LOG_COOLDOWN_MS = 30000;
const LOCATION_ERROR_LAST_LOG_AT = new Map();

function shouldLogLocationIssue(key, cooldownMs = LOCATION_ERROR_LOG_COOLDOWN_MS) {
  const now = Date.now();
  const last = LOCATION_ERROR_LAST_LOG_AT.get(key) || 0;
  if (now - last < cooldownMs) return false;
  LOCATION_ERROR_LAST_LOG_AT.set(key, now);
  return true;
}

function getGoogleTextSearchCacheKey(query, latitude, longitude, radius, allowPhotos) {
  const latBucket = Number(latitude || 0).toFixed(2);
  const lngBucket = Number(longitude || 0).toFixed(2);
  const normalizedQuery = String(query || "").trim().toLowerCase();
  return `${normalizedQuery}|${latBucket}|${lngBucket}|${Math.round(radius)}|${allowPhotos ? "photos" : "nop"}`;
}

function showPlatformToast(message, duration = 'LONG') {
  if (!message) return;
  if (Platform.OS === 'android') {
    const toastDuration = duration === 'SHORT' ? ToastAndroid.SHORT : ToastAndroid.LONG;
    ToastAndroid.show(String(message), toastDuration);
    return;
  }
  console.log('[Toast]', message);
}

async function checkGoogleTextSearchBudget(userId = 'guest') {
  if (!GOOGLE_TEXT_SEARCH_DAILY_LIMIT_ENABLED) {
    return { allowed: true, remaining: GOOGLE_TEXT_SEARCH_DAILY_LIMIT, count: 0 };
  }

  const dayKey = new Date().toISOString().slice(0, 10);
  const storageKey = `@cr_google_text_search_${userId || 'guest'}_${dayKey}`;

  try {
    const raw = await AsyncStorage.getItem(storageKey);
    const currentCount = Number(raw || 0);
    const nextCount = Number.isFinite(currentCount) ? currentCount : 0;

    if (nextCount >= GOOGLE_TEXT_SEARCH_DAILY_LIMIT) {
      return { allowed: false, remaining: 0, count: nextCount };
    }

    const updatedCount = nextCount + 1;
    await AsyncStorage.setItem(storageKey, String(updatedCount));
    return { allowed: true, remaining: Math.max(0, GOOGLE_TEXT_SEARCH_DAILY_LIMIT - updatedCount), count: updatedCount };
  } catch (error) {
    console.warn('[GOOGLE] Failed to read/write text-search budget:', error?.message || error);
    return { allowed: true, remaining: GOOGLE_TEXT_SEARCH_DAILY_LIMIT, count: 0 };
  }
}

async function readPersistedGoogleTextSearch(cacheKey, ttlMs) {
  const storageKey = `${GOOGLE_TEXT_SEARCH_PERSIST_PREFIX}:${cacheKey}`;

  try {
    const raw = await AsyncStorage.getItem(storageKey);
    if (!raw) return null;

    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.createdAt !== "number" || !Array.isArray(parsed.results)) {
      return null;
    }

    if (Date.now() - parsed.createdAt > ttlMs) {
      return null;
    }

    return parsed.results;
  } catch (error) {
    console.warn("[GOOGLE] Failed to read persisted text-search cache:", error?.message || error);
    return null;
  }
}

async function writePersistedGoogleTextSearch(cacheKey, results) {
  const storageKey = `${GOOGLE_TEXT_SEARCH_PERSIST_PREFIX}:${cacheKey}`;

  try {
    await AsyncStorage.setItem(storageKey, JSON.stringify({
      createdAt: Date.now(),
      results: Array.isArray(results) ? results : [],
    }));
  } catch (error) {
    console.warn("[GOOGLE] Failed to write persisted text-search cache:", error?.message || error);
  }
}

function isRoundaboutManeuver(maneuver = "") {
  return String(maneuver).toUpperCase().includes("ROUNDABOUT");
}
function getRoundaboutExitAngleDegrees(maneuver = "", exitNumber, turnAngle = null) {
  const upper = String(maneuver || "").toUpperCase();
  const parsedExit = Number(exitNumber);
  const parsedTurnAngle = Number(turnAngle);

  const isLeftHalf = (angle) => angle >= 90 && angle <= 270;

  if (turnAngle != null && Number.isFinite(parsedTurnAngle)) {
    const normalizedTurn = ((parsedTurnAngle % 360) + 360) % 360;
    const signedCandidate = ((270 + parsedTurnAngle) % 360 + 360) % 360;
    const absoluteCandidate = normalizedTurn;

    let chosen = signedCandidate;

    if ((upper.includes("LEFT") || upper.includes("EXIT_LEFT")) && !isLeftHalf(chosen) && isLeftHalf(absoluteCandidate)) {
      chosen = absoluteCandidate;
    }
    if ((upper.includes("RIGHT") || upper.includes("EXIT_RIGHT")) && isLeftHalf(chosen) && !isLeftHalf(absoluteCandidate)) {
      chosen = absoluteCandidate;
    }

    return chosen;
  }

  if (Number.isFinite(parsedExit) && parsedExit > 0) {
    return (180 + ((parsedExit - 1) * 45)) % 360;
  }

  return null;
}

function RoundaboutManeuverIcon({ size = 80, exitAngleDegrees = null, exitNumber = null, color = "rgba(245, 245, 240, 0.95)" }) {
  const safeExit = Number.isFinite(Number(exitNumber)) && Number(exitNumber) > 0 ? Math.round(Number(exitNumber)) : null;
  const fallbackAngle = safeExit ? (180 + ((safeExit - 1) * 45)) % 360 : 0;
  const angle = Number.isFinite(exitAngleDegrees) ? exitAngleDegrees : fallbackAngle;
  const cx = size / 2;
  const cy = size / 2;
  const radius = size * 0.24;
  const ringStroke = Math.max(4, size * 0.09);
  const spokeStroke = Math.max(4, size * 0.08);
  const angleRad = (angle * Math.PI) / 180;
  const entryEndY = cy + radius + (ringStroke * 0.5);
  const exitStartRadius = radius + (ringStroke * 0.2);
  const exitEndRadius = radius + size * 0.22;
  const lineStartX = cx + (Math.cos(angleRad) * exitStartRadius);
  const lineStartY = cy + (Math.sin(angleRad) * exitStartRadius);
  const lineEndX = cx + (Math.cos(angleRad) * exitEndRadius);
  const lineEndY = cy + (Math.sin(angleRad) * exitEndRadius);
  const arrowLength = size * 0.09;
  const arrowSpread = Math.PI / 7;
  const arrowLeftX = lineEndX - (Math.cos(angleRad - arrowSpread) * arrowLength);
  const arrowLeftY = lineEndY - (Math.sin(angleRad - arrowSpread) * arrowLength);
  const arrowRightX = lineEndX - (Math.cos(angleRad + arrowSpread) * arrowLength);
  const arrowRightY = lineEndY - (Math.sin(angleRad + arrowSpread) * arrowLength);

  return (
    <Svg key={`${safeExit ?? "unknown"}:${angle}`} width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
      <Path
        d={`M ${cx} ${size * 0.96} L ${cx} ${entryEndY}`}
        stroke={color}
        strokeWidth={spokeStroke}
        strokeLinecap="round"
        fill="none"
      />
      <Circle
        cx={cx}
        cy={cy}
        r={radius}
        stroke={color}
        strokeWidth={ringStroke}
        fill="none"
      />
      <Path
        d={`M ${lineStartX} ${lineStartY} L ${lineEndX} ${lineEndY}`}
        stroke={color}
        strokeWidth={spokeStroke}
        strokeLinecap="round"
        fill="none"
      />
      <Polygon
        points={`${lineEndX},${lineEndY} ${arrowLeftX},${arrowLeftY} ${arrowRightX},${arrowRightY}`}
        fill={color}
      />
      {safeExit ? (
        <SvgText
          x={cx}
          y={cy + (safeExit >= 10 ? size * 0.055 : size * 0.065)}
          fill={color}
          fontSize={safeExit >= 10 ? size * 0.2 : size * 0.26}
          fontWeight="700"
          textAnchor="middle"
        >
          {String(safeExit)}
        </SvgText>
      ) : null}
    </Svg>
  );
}

function NavigationManeuverIcon({ maneuver, iconName, step, size, color, style }) {
  const upper = String(maneuver || "").toUpperCase();
  if (!upper.includes("ROUNDABOUT")) {
    const needsUturnRotation = upper.includes("UTURN");
    const uturnRotationStyle = needsUturnRotation
      ? { transform: [{ rotate: "-90deg" }] }
      : null;
    const iconStyle = needsUturnRotation
      ? (style ? [style, uturnRotationStyle] : uturnRotationStyle)
      : style;

    return <MaterialCommunityIcons name={iconName} size={size} color={color} style={iconStyle} />;
  }

  const exitAngleDegrees = getRoundaboutExitAngleDegrees(
    upper,
    step?.nextRoundaboutExitNumber,
    step?.nextRoundaboutTurnAngle
  );

  return (
    <View style={style}>
      <RoundaboutManeuverIcon
        size={size}
        exitAngleDegrees={exitAngleDegrees}
        exitNumber={step?.nextRoundaboutExitNumber}
        color={color}
      />
    </View>
  );
}

function MiniMapWithResponsivePosition({
  riderLocations,
  userLocation,
  routeCoords,
  routeDestination,
  waypoints,
  colorScheme,
  onPressMiniMap,
}) {
  const { width, height } = useWindowDimensions();
  const isLandscape = width > height;
  const miniMapDynamicStyle = [
    styles.miniMapContainer,
    isLandscape ? { right: 140 } : {}, // Move left in landscape
  ];
  return (
    <Pressable
      style={({ pressed }) => [miniMapDynamicStyle, pressed && styles.miniMapPressed]}
      onPress={onPressMiniMap}
      accessibilityRole="button"
      accessibilityLabel="Open mini map"
    >
      <MiniMap
        riderLocations={riderLocations}
        userLocation={userLocation}
        routeCoords={routeCoords}
        destination={routeDestination}
        waypoints={waypoints}
        showDestination
        showWaypoints={false}
        colorScheme={colorScheme}
      />
    </Pressable>
  );
}

import MiniMap from "../map/components/MiniMap";
import PlaceCard from "../map/components/PlaceCard";
import SvgPin from "../map/components/SvgPin";

import { addBackgroundNavigationListener, startBackgroundNavigationLocation, stopBackgroundNavigationLocation } from "@core/map/backgroundNavigation";
import { Audio, InterruptionModeIOS } from "expo-av";
import * as KeepAwake from "expo-keep-awake";
import * as Location from "expo-location";
import * as Speech from "expo-speech";
import { classifyPoi } from "../map/classify/classifyPois";
import { applyFilters } from "../map/filters/applyFilters";
/* Ready for routing */
import MapRouteTypeSelector from "@core/components/routing/MapRouteTypeSelector";
import RoundTripOptions from "@core/components/routing/RoundTripOptions";
import { getRoundTripRouteState, getStartWaypointArrivalDistance, isRoundTripStart, isRoundTripWaypoint, planRoundTrips, restoreRoundTripRoute } from "@core/map/roundTrip";
import { canFollowSelectedRoute, combineSharedRouteApproach, getInviteStart, isSavedRouteStart, isSharedRideReady, needsRouteStartApproach, omitReachedRouteStart, withManualNavigationStart, withSavedRouteStart } from "@core/map/routeStart";
import { decode } from "@mapbox/polyline";
import { SearchBar } from "../map/components/SearchBar";

import { saveRide } from "@/core/map/routes/saveRide";
import { saveRoute } from "@/core/map/routes/saveRoute";
import { openNavigationWithWaypoints } from "@/core/map/utils/navigation";
import { AuthContext } from "@context/AuthContext";
import {
    GOOGLE_PLACE_PHOTOS_ENABLED,
    GOOGLE_TEXT_SEARCH_CACHE_TTL_MS,
    IOS_SUBSCRIPTIONS_TEMP_DISABLED,
} from "@core/config/launchFlags";
import { GOOGLE_PHOTO_LIMITS } from "@core/config/photoPolicy";
import { useAllUserGroups, useGroupMembers } from "@core/groups/hooks";
import { useNetworkStatus } from "@core/hooks/useNetworkStatus";
import { sendRideInvites } from "@core/map/routes/rideInvites";
import { startRide as activateSharedRoute, shareRoute } from "@core/map/routes/sharedRides";
import useActiveRide from "@core/map/routes/useActiveRide";
import useActiveRideLocations from "@core/map/routes/useActiveRideLocations";
import { fetchRoute, getRouteStyle, shouldRenderOutline } from "@core/map/routingEngine";
import useWaypoints from "@core/map/waypoints/useWaypoints";
import { WaypointsContext } from "@core/map/waypoints/WaypointsContext";
import WaypointsList from "@core/map/waypoints/WaypointsList";
import { getCapabilities } from "@core/roles/capabilities";
import { buildRestrictedAccessMessage, PRO_UPGRADE_PROMPT_QUEUE_KEY } from "@core/utils/proUpgradePrompt";
import { trackUsageEventSafe } from "@core/utils/usageTelemetry";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useFocusEffect, useIsFocused } from "@react-navigation/native";
import theme from "@themes";
import { useRouter } from "expo-router";
import { RIDER_AMENITIES } from "../config/amenities/rider";
import { RIDER_CATEGORIES } from "../config/categories/rider";
import { geocodeAddress, getPlaceLabel } from "../lib/geocode";

const RECENTER_ZOOM = Platform.OS === "ios" ? 2.5 : 13; // Android: 13, iOS: 2.5
const FOLLOW_ZOOM = Platform.OS === "ios" ? 7 : 17;
const FOLLOW_CENTER_AHEAD_METERS_PORTRAIT = 120;
const FOLLOW_CENTER_AHEAD_METERS_LANDSCAPE = 66;
const ENABLE_GOOGLE_AUTO_FETCH = false;

// Follow Me smoothing constants
const MAX_LOCATION_ACCURACY = 25; // Meters - ignore readings worse than this
const MIN_LOCATION_MOVE_DISTANCE = 3; // Meters - ignore updates < 3m away
const NAVIGATION_LOCK_ON_DISTANCE = 80; // Meters from polyline before instructions engage
const PROGRESS_TOLERANCE_METERS = 20; // Allow minor GPS jitter when mapping progress to steps
const PROGRESS_BACKTRACK_TOLERANCE_METERS = 60; // Allow intentional U-turns but ignore small regressions (e.g. looped roundabouts)
const SPEECH_REPEAT_WINDOW_MS = 8000; // Minimum time between repeating the same spoken instruction
const INITIAL_SPEECH_DELAY_MS = 2500; // Wait a moment after maneuver before announcing next one
const SPEECH_DISTANCE_STAGES = [
  { id: 'oneMile', triggerMeters: 1609.344, minMeters: 1400 }, // ~1 mi
  { id: 'halfMile', triggerMeters: 804.672, minMeters: 640 }, // ~0.5 mi
  { id: 'threeHundredYards', triggerMeters: 274.32, minMeters: 200 }, // ~300 yd
  { id: 'fiftyYards', triggerMeters: 55, minMeters: 35, noDistance: true },
];
const POST_TURN_SUPPRESSION_METERS = 30; // Wait until rider clears junction before next-step callout
const POST_TURN_SUPPRESSION_TIMEOUT_MS = 6000;
const POST_TURN_SUPPRESSION_NEXT_LIMIT_METERS = 250;
const STEP_COMPLETION_PROGRESS_METERS = 8;
const STEP_COMPLETION_CLEARANCE_METERS = 14;
const ROUNDABOUT_COMPLETION_PROGRESS_METERS = 14;
const ROUNDABOUT_COMPLETION_CLEARANCE_METERS = 22;
const JUNCTION_DISTANCE_ZERO_FALLBACK_METERS = 2;
const ARRIVAL_ANNOUNCE_DISTANCE_METERS = 35;
const ARRIVAL_PANEL_DISTANCE_METERS = 45;
const ARRIVAL_ONROUTE_TOLERANCE_METERS = 30;
const START_WAYPOINT_AUTO_SKIP_DISTANCE_METERS = 20;
const REMAINING_LINE_SWAP_MS = 3500;
const NEXT_JUNCTION_PREVIEW_MAX_GAP_METERS = 182.88; // 200 yards
const GENERIC_CONTINUE_REGEX = /^continue\b/i;
const SPEECH_FAILSAFE_INTERVAL_MS = 20000;
const METERS_PER_DEGREE_LAT = 111320;
const EARTH_CIRCUMFERENCE_METERS = 40075000;
const FALLBACK_MAP_CENTER = { latitude: 52.3555, longitude: -1.1743, accuracy: 9999, isFallback: true };

function metersPerDegreeLongitude(lat) {
  return (EARTH_CIRCUMFERENCE_METERS * Math.cos((lat * Math.PI) / 180)) / 360;
}

function toLocalMeters(base, coord) {
  const dy = (coord.latitude - base.latitude) * METERS_PER_DEGREE_LAT;
  const metersPerLon = metersPerDegreeLongitude(base.latitude);
  const dx = (coord.longitude - base.longitude) * (metersPerLon || 0);
  return { x: dx, y: dy };
}

function localMetersToLatLng(base, offsetX, offsetY) {
  const metersPerLon = metersPerDegreeLongitude(base.latitude);
  const latitude = base.latitude + offsetY / METERS_PER_DEGREE_LAT;
  const longitude = metersPerLon ? base.longitude + offsetX / metersPerLon : base.longitude;
  return { latitude, longitude };
}

function formatEtaFromNow(seconds) {
  const totalSeconds = Number(seconds);
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return null;

  const eta = new Date(Date.now() + totalSeconds * 1000);
  try {
    return eta.toLocaleTimeString([], {
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    const hours = String(eta.getHours()).padStart(2, '0');
    const minutes = String(eta.getMinutes()).padStart(2, '0');
    return `${hours}:${minutes}`;
  }
}

function metersPerSecondToMph(value) {
  const speed = Number(value);
  if (!Number.isFinite(speed) || speed <= 0) return 0;
  return Math.round(speed * 2.2369362921);
}

function metersPerSecondToKph(value) {
  const speed = Number(value);
  if (!Number.isFinite(speed) || speed <= 0) return 0;
  return Math.round(speed * 3.6);
}

function kmhToMph(value) {
  const speed = Number(value);
  if (!Number.isFinite(speed) || speed <= 0) return null;
  return Math.round(speed * 0.6213711922);
}

function offsetCoordinateByHeadingMeters(baseCoord, headingDegrees, meters) {
  if (!baseCoord || !Number.isFinite(headingDegrees) || !Number.isFinite(meters) || meters === 0) {
    return baseCoord;
  }

  const headingRadians = (headingDegrees * Math.PI) / 180;
  const offsetY = Math.cos(headingRadians) * meters;
  const offsetX = Math.sin(headingRadians) * meters;
  return localMetersToLatLng(baseCoord, offsetX, offsetY);
}

/* ------------------------------------------------------------------ */
/* UTILITY FUNCTIONS                                                  */
/* ------------------------------------------------------------------ */

// Project a point onto a line segment (polyline snapping)
// When minProgressMeters > 0, segments behind confirmed progress are deprioritised.
// This prevents snapping to an earlier loop through the same road (the core cause of
// "haywire" navigation when retracing previously-driven streets).
const PROJECTION_BACKWARD_TOLERANCE = 50; // metres behind last confirmed progress still eligible

function projectPointToPolylineDetailed(point, polylineCoords, maxSnapDistance = 30, minProgressMeters = 0) {
  if (!polylineCoords || polylineCoords.length < 2 || !point) return null;

  // Only look at segments at or ahead of current confirmed progress (minus a small GPS-jitter margin)
  const searchFromProgress = Math.max(0, minProgressMeters - PROJECTION_BACKWARD_TOLERANCE);

  let bestForward = null; // closest match at/ahead of confirmed progress
  let bestGlobal = null;  // globally closest match (fallback if route genuinely reverses)
  let cumulative = 0;

  for (let i = 0; i < polylineCoords.length - 1; i++) {
    const p1 = polylineCoords[i];
    const p2 = polylineCoords[i + 1];

    const p2Local = toLocalMeters(p1, p2);
    const pointLocal = toLocalMeters(p1, point);
    const dx = p2Local.x;
    const dy = p2Local.y;
    const denom = dx * dx + dy * dy;
    if (denom === 0) {
      cumulative += 0;
      continue;
    }

    const t = Math.max(0, Math.min(1, (pointLocal.x * dx + pointLocal.y * dy) / denom));
    const projectedLocal = { x: dx * t, y: dy * t };
    const projectedPoint = localMetersToLatLng(p1, projectedLocal.x, projectedLocal.y);

    const dist = distanceBetweenMeters(point, projectedPoint);
    const segmentLength = distanceBetweenMeters(p1, p2) || 0;
    const segmentProgress = cumulative + segmentLength * t;

    // Always track the globally nearest point (emergency fallback)
    if (dist < (bestGlobal?.distanceMeters ?? Infinity)) {
      bestGlobal = { point: projectedPoint, distanceMeters: dist, progressMeters: segmentProgress, segmentIndex: i, segmentT: t };
    }

    // Track the nearest forward-biased point (preferred)
    if (segmentProgress >= searchFromProgress && dist < (bestForward?.distanceMeters ?? Infinity)) {
      bestForward = { point: projectedPoint, distanceMeters: dist, progressMeters: segmentProgress, segmentIndex: i, segmentT: t };
    }

    cumulative += segmentLength;
  }

  // Prefer forward-biased match; fall back to global only if nothing valid exists ahead
  const best = bestForward || bestGlobal;
  if (!best || best.distanceMeters > maxSnapDistance) {
    return null;
  }

  return best;
}

function projectPointToPolyline(point, polylineCoords, maxSnapDistance = 30) {
  const detailed = projectPointToPolylineDetailed(point, polylineCoords, maxSnapDistance);
  return detailed ? detailed.point : null;
}

function isCriticalManeuver(maneuver = "") {
  if (!maneuver) return false;
  const upper = maneuver.toUpperCase();
  return (
    upper.includes("TURN") ||
    upper.includes("ROUNDABOUT") ||
    upper.includes("EXIT") ||
    upper.includes("MERGE") ||
    upper.includes("U_TURN") ||
    upper.includes("UTURN")
  );
}

function normalizeRouteSteps(rawSteps = [], coords = []) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return [];

  const filtered = [];
  const MIN_STRAIGHT_DISTANCE = 25; // meters

  rawSteps.forEach((step) => {
    if (!step) return;
    const clone = { ...step };
    const maneuver = (clone.nextManeuver || clone.maneuver || '').toUpperCase();
    clone.isCriticalStep = isCriticalManeuver(maneuver);

    const isShortStraight =
      !clone.isCriticalStep &&
      (clone.maneuver || '').toUpperCase().includes('STRAIGHT') &&
      typeof clone.distance === 'number' &&
      clone.distance > 0 &&
      clone.distance < MIN_STRAIGHT_DISTANCE;

    if (isShortStraight && filtered.length > 0) {
      const prev = filtered[filtered.length - 1];
      return;
    }

    filtered.push(clone);
  });

  if (!coords || coords.length < 2) {
    return filtered;
  }

  // Map each step endpoint onto the route in sequence so progress never jumps
  // backward when the polyline overlaps itself (same/opposite direction loops).
  const STEP_PROGRESS_BACKTRACK_TOLERANCE = 12;
  const STEP_PROGRESS_SEARCH_BACKWARD = 25;
  let lastStepProgress = 0;

  return filtered.map((step) => {
    if (step?.end) {
      const projection = projectPointToPolylineDetailed(
        step.end,
        coords,
        250,
        Math.max(0, lastStepProgress - STEP_PROGRESS_SEARCH_BACKWARD)
      );
      if (projection && Number.isFinite(projection.progressMeters)) {
        const projectedProgress = projection.progressMeters;
        if (projectedProgress + STEP_PROGRESS_BACKTRACK_TOLERANCE < lastStepProgress) {
          step.polylineProgress = lastStepProgress;
        } else {
          step.polylineProgress = projectedProgress;
          lastStepProgress = Math.max(lastStepProgress, projectedProgress);
        }
      }
    }
    return step;
  });
}

// Calculate distance between two points in meters
function distanceBetween(p1, p2) {
  const lat1 = p1.latitude, lon1 = p1.longitude;
  const lat2 = p2.latitude, lon2 = p2.longitude;
  const R = 6371000; // Earth's radius in meters
  const φ1 = (lat1 * Math.PI) / 180;
  const φ2 = (lat2 * Math.PI) / 180;
  const Δφ = ((lat2 - lat1) * Math.PI) / 180;
  const Δλ = ((lon2 - lon1) * Math.PI) / 180;
  const a = Math.sin(Δφ / 2) * Math.sin(Δφ / 2) + Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) * Math.sin(Δλ / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/* ------------------------------------------------------------------ */
/* CATEGORY → ICON MAP                                                */
/* ------------------------------------------------------------------ */
const SUITABILITY_ICON_MAP = {
  bikers: "motorbike",
  scooters: "moped",
  cyclists: "bike",
  walkers: "walk",
  cars: "car",
  evs: "car-electric",
}

const CATEGORY_ICON_MAP = {
  cafe: "coffee",
  restaurant: "silverware-fork-knife",
  pub: "beer",
  fuel: "gas-station",
  parking: "parking",
  scenic: "forest",
  bikes: "motorbike",
  scooters: "moped",
  camping: "tent",
  accommodation: "bed-outline",
  unknown: "map-marker",
};


const AMENITY_ICON_MAP = {
  parking: "parking",
  outdoor_seating: "table-picnic",
  toilets: "toilet",
  disabled_access: "wheelchair-accessibility",
  pet_friendly: "dog-side",
  ev_charger: "ev-plug-ccs2",
};

const U_TURN_LEFT_META = { icon: "undo-variant", label: "Make a U-turn" };
const U_TURN_RIGHT_META = { icon: "redo-variant", label: "Make a U-turn" };
const ARRIVAL_META = { icon: "flag-checkered", label: "Destination ahead" };
const ARRIVAL_LEFT_META = { icon: "flag-checkered", label: "Destination on the left" };
const ARRIVAL_RIGHT_META = { icon: "flag-checkered", label: "Destination on the right" };
const UNITS_PREFERENCE_KEY = "@coffee_rider_units_preference";
const FREE_DAILY_ROUTE_PLAN_LIMIT = 3;
const FREE_DAILY_ROUTE_PLAN_COUNTER_PREFIX = "@coffee_rider_daily_route_plans";

  // Maneuver → icon + label map (simplified)
  const MANEUVER_ICON_MAP = {
    TURN_LEFT: { icon: "arrow-left-bold", label: "Turn left" },
    TURN_RIGHT: { icon: "arrow-right-bold", label: "Turn right" },
    TURN_SHARP_LEFT: { icon: "arrow-left-bold", label: "Turn sharp left" },
    TURN_SHARP_RIGHT: { icon: "arrow-right-bold", label: "Turn sharp right" },
    TURN_SLIGHT_LEFT: { icon: "arrow-left-top-bold", label: "Slight left" },
    TURN_SLIGHT_RIGHT: { icon: "arrow-right-top-bold", label: "Slight right" },
    BEAR_LEFT: { icon: "arrow-top-left-thick", label: "Bear left" },
    BEAR_RIGHT: { icon: "arrow-top-right-thick", label: "Bear right" },
    KEEP_LEFT: { icon: "arrow-top-left-thick", label: "Keep left" },
    KEEP_RIGHT: { icon: "arrow-top-right-thick", label: "Keep right" },
    STRAIGHT: { icon: "arrow-up-bold", label: "Continue straight" },
    U_TURN_LEFT: U_TURN_LEFT_META,
    UTURN_LEFT: U_TURN_LEFT_META,
    TURN_LEFT_U: U_TURN_LEFT_META,
    MAKE_U_TURN_LEFT: U_TURN_LEFT_META,
    U_TURN_RIGHT: U_TURN_RIGHT_META,
    UTURN_RIGHT: U_TURN_RIGHT_META,
    TURN_RIGHT_U: U_TURN_RIGHT_META,
    MAKE_U_TURN_RIGHT: U_TURN_RIGHT_META,
    U_TURN: U_TURN_LEFT_META,
    UTURN: U_TURN_LEFT_META,
    MAKE_U_TURN: U_TURN_LEFT_META,
    TAKE_EXIT: { icon: "arrow-top-left-thick", label: "Take the exit" },
    TAKE_EXIT_LEFT: { icon: "arrow-left-bottom", label: "Take the left exit" },
    TAKE_EXIT_RIGHT: { icon: "arrow-right-bottom", label: "Take the right exit" },
    ROUNDABOUT_ENTER: { icon: "rotate-right", label: "Enter roundabout" },
    ROUNDABOUT_EXIT: { icon: "rotate-right", label: "Exit roundabout" },
    ROUNDABOUT_ENTER_LEFT: { icon: "rotate-right", label: "Enter roundabout (left)" },
    ROUNDABOUT_EXIT_LEFT: { icon: "rotate-right", label: "Exit left" },
    ROUNDABOUT_ENTER_RIGHT: { icon: "rotate-right", label: "Enter roundabout (right)" },
    ROUNDABOUT_EXIT_RIGHT: { icon: "rotate-right", label: "Exit right" },
    ROUNDABOUT_CROSS: { icon: "rotate-right", label: "Continue straight" },
    MERGE_LEFT: { icon: "arrow-left-bottom", label: "Merge left" },
    MERGE_RIGHT: { icon: "arrow-right-bottom", label: "Merge right" },
    ARRIVE: ARRIVAL_META,
    ARRIVAL: ARRIVAL_META,
    ARRIVAL_LEFT: ARRIVAL_LEFT_META,
    ARRIVE_LEFT: ARRIVAL_LEFT_META,
    ARRIVAL_RIGHT: ARRIVAL_RIGHT_META,
    ARRIVE_RIGHT: ARRIVAL_RIGHT_META,
    DESTINATION_LEFT: ARRIVAL_LEFT_META,
    DESTINATION_RIGHT: ARRIVAL_RIGHT_META,
  };

/* Rider focussed for now - add theme specific later */
const FILTER_MEETUPS = [
  { key: "bikers", label: "Bikes", icon: "motorbike", filter: "suitability" },
  { key: "scooters", label: "Scooters", icon: "moped", filter: "suitability" },
  { key: "cars", label: "Cars", icon: "car", filter: "suitability" },
  { key: "cyclists", label: "Cyclists", icon: "bike", filter: "suitability" },
  { key: "bikeBrew", label: "Bike & Brew", icon: "handshake", filter: "bikeBrew" },
  { key: "chatable", label: "chat'able", icon: "chat", filter: "chatable" },
];
const FILTER_CATEGORIES = RIDER_CATEGORIES;
const FILTER_AMENITIES = RIDER_AMENITIES;

/* ------------------------------------------------------------------ */
/* FILTER STATE                                                       */
/* ------------------------------------------------------------------ */


const EMPTY_FILTERS = {
  suitability: new Set(),
  categories: new Set(),
  amenities: new Set(),
  openNow: false,
  sponsor: false,
  bikeBrew: false,
  chatable: false,
  visited: 'any',
};

const DEFAULT_FILTERS = {
  suitability: [],
  categories: [],
  amenities: [],
  openNow: false,
  sponsor: false,
  bikeBrew: false,
  chatable: false,
  visited: 'any',
};

const DEFAULT_MAP_STATE = {
  followUser: false,
  selectedPlace: null,
  route: null,
};


/* ------------------------------------------------------------------ */
/* HELPERS                                                            */
/* ------------------------------------------------------------------ */

function inRegion(p, region) {
  if (!region) return false;
  if ([region.south, region.north, region.west, region.east].every(Number.isFinite)) {
    return p.latitude >= region.south && p.latitude <= region.north &&
      p.longitude >= region.west && p.longitude <= region.east;
  }
  const { latitude, longitude, latitudeDelta, longitudeDelta } = region;
  return (
    p.latitude >= latitude - latitudeDelta / 2 &&
    p.latitude <= latitude + latitudeDelta / 2 &&
    p.longitude >= longitude - longitudeDelta / 2 &&
    p.longitude <= longitude + longitudeDelta / 2
  );
}

function expandRegion(region, factor = 1.4) {
  if (!region) return null;
  if ([region.south, region.north, region.west, region.east].every(Number.isFinite)) {
    const latitudePadding = (region.north - region.south) * (factor - 1) / 2;
    const longitudePadding = (region.east - region.west) * (factor - 1) / 2;
    return {
      ...region,
      south: region.south - latitudePadding,
      north: region.north + latitudePadding,
      west: region.west - longitudePadding,
      east: region.east + longitudePadding,
    };
  }
  return {
    ...region,
    latitudeDelta: region.latitudeDelta * factor,
    longitudeDelta: region.longitudeDelta * factor,
  };
}

function dedupeById(items) {
  const seen = new Set();
  const out = [];
  for (const it of items) {
    const k = `${it.source || "unknown"}-${it.id}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(it);
  }
  return out;
}

function dedupeByProximity(crPlaces, googlePlaces) {
  const CR_RADIUS_METERS = 40;

  function distanceMeters(a, b) {
    const dx = (a.latitude - b.latitude) * 111320;
    const dy =
      (a.longitude - b.longitude) *
      (40075000 * Math.cos((a.latitude * Math.PI) / 180)) /
      360;
    return Math.sqrt(dx * dx + dy * dy);
  }

  return googlePlaces.filter((g) => {
    return !crPlaces.some((c) => distanceMeters(c, g) < CR_RADIUS_METERS);
  });
}

// Format distance in Miles and Yards (no feet)
function formatDistanceImperial(meters) {
  if (meters == null) return "";
  const miles = meters / 1609.344;
  if (miles >= 0.1) {
    const digits = miles >= 10 ? 0 : 1;
    return `${miles.toFixed(digits)} mi`;
  }
  const yards = meters * 1.09361;
  return `${Math.round(yards)} yd`;
}

function formatDistanceMetric(meters) {
  if (meters == null) return "";
  if (meters >= 1000) {
    const km = meters / 1000;
    const digits = km >= 10 ? 0 : 1;
    return `${km.toFixed(digits)} km`;
  }
  return `${Math.round(meters)} m`;
}

function formatDistanceForUnit(meters, units) {
  return units === "metric" ? formatDistanceMetric(meters) : formatDistanceImperial(meters);
}

function formatDistanceForSpeech(meters, units) {
  if (meters == null || meters <= 0) return null;
  if (units === "metric") {
    if (meters < 30) {
      return "now";
    }
    if (meters < 100) {
      const rounded = Math.round(meters / 10) * 10;
      return `in ${rounded} meters`;
    }
    if (meters < 500) {
      const rounded = Math.round(meters / 25) * 25;
      return `in ${rounded} meters`;
    }
    const km = meters / 1000;
    if (km < 1) {
      return `in ${Math.round(km * 10) / 10} kilometers`;
    }
    if (km < 10) {
      return `in ${km.toFixed(1)} kilometers`;
    }
    return `in ${Math.round(km)} kilometers`;
  }

  const yards = meters * 1.09361;
  if (yards < 40) {
    return "now";
  }
  if (yards < 100) {
    const rounded = Math.round(yards / 10) * 10;
    return `in ${rounded} yards`;
  }
  if (yards < 400) {
    const rounded = Math.round(yards / 25) * 25;
    return `in ${rounded} yards`;
  }
  const miles = meters / 1609.344;
  if (miles < 0.55 && miles > 0.45) {
    return "in half a mile";
  }
  if (miles < 1) {
    return `in ${Math.round(miles * 10) / 10} miles`;
  }
  if (miles < 10) {
    return `in ${miles.toFixed(1)} miles`;
  }
  return `in ${Math.round(miles)} miles`;
}

function formatSdkAnnouncementForUnits(message, units) {
  if (units === "metric" || typeof message !== "string") return message;
  return message.replace(/\b(in|after)\s+(\d+(?:[.,]\d+)?)\s*(kilometers?|kilometres?|km|meters?|metres?|m)\b/gi,
    (match, prefix, value, unit, offset) => {
      const distance = Number(value.replace(",", ".")) * (/^(k|kil)/i.test(unit) ? 1000 : 1);
      const imperial = formatDistanceForSpeech(distance, "imperial");
      if (imperial === "now") return offset === 0 ? "Now" : "now";
      return `${prefix} ${imperial.replace(/^in\s+/i, "")}`;
    },
  );
}

function buildSpokenInstruction(baseInstruction, distanceMeters, units) {
  if (!baseInstruction) return null;
  const distancePhrase = formatDistanceForSpeech(distanceMeters, units);
  if (!distancePhrase || distancePhrase === "now") {
    return baseInstruction;
  }
  return `${distancePhrase}, ${baseInstruction}`;
}

function bearingToCardinalDirection(bearing) {
  if (!Number.isFinite(bearing)) return null;
  const normalized = ((bearing % 360) + 360) % 360;
  if (normalized >= 337.5 || normalized < 22.5) return 'north';
  if (normalized < 67.5) return 'northeast';
  if (normalized < 112.5) return 'east';
  if (normalized < 157.5) return 'southeast';
  if (normalized < 202.5) return 'south';
  if (normalized < 247.5) return 'southwest';
  if (normalized < 292.5) return 'west';
  return 'northwest';
}

function buildHeadDirectionInstruction(step = {}) {
  const start = step?.start || step?.position;
  const end = step?.end;
  if (!start || !end) return null;

  const heading = calculateBearing(start, end);
  const cardinal = bearingToCardinalDirection(heading);
  if (!cardinal) return null;

  const streetLabel = (step?.nextStreetName || step?.streetName || '').trim();
  if (streetLabel.length > 0) {
    return `Head ${cardinal} on ${streetLabel}`;
  }

  return `Head ${cardinal}`;
}

function getStepStreetLabel(step = {}) {
  return (step?.nextStreetName || step?.streetName || '').trim();
}

function buildSpokenInstructionWithStreet(baseInstruction, step = {}) {
  if (!baseInstruction) return null;

  const streetLabel = getStepStreetLabel(step);
  if (!streetLabel) return baseInstruction;

  const normalizedInstruction = baseInstruction.trim();
  if (normalizedInstruction.length === 0) return null;

  if (normalizedInstruction.toLowerCase().includes(streetLabel.toLowerCase())) {
    return normalizedInstruction;
  }

  const maneuver = (step?.nextManeuver || step?.maneuver || '').trim().toUpperCase();

  if (
    maneuver.includes('UTURN') ||
    maneuver.includes('TURN_LEFT_U') ||
    maneuver.includes('TURN_RIGHT_U')
  ) {
    return `${normalizedInstruction} onto ${streetLabel}`;
  }

  if (
    maneuver.includes('TURN') ||
    maneuver === 'LEFT' ||
    maneuver === 'RIGHT' ||
    maneuver.includes('ROUNDABOUT')
  ) {
    return `${normalizedInstruction} onto ${streetLabel}`;
  }

  return normalizedInstruction;
}

function getFollowingStepGapMeters(currentStep, followingStep) {
  if (!currentStep || !followingStep) return null;

  const currentStepProgress = Number(currentStep?.polylineProgress);
  const followingStepProgress = Number(followingStep?.polylineProgress);
  if (Number.isFinite(currentStepProgress) && Number.isFinite(followingStepProgress)) {
    return Math.max(0, followingStepProgress - currentStepProgress);
  }

  if (currentStep?.end && followingStep?.end) {
    const stepGap = distanceBetweenMeters(currentStep.end, followingStep.end);
    if (Number.isFinite(stepGap)) {
      return stepGap;
    }
  }

  return null;
}

function getEffectiveInstructionText(step) {
  if (!step) return null;
  const raw = (step.nextInstruction || step.instruction || '').trim();
  const currentManeuver = (step.maneuver || '').trim().toUpperCase();
  const nextManeuver = (step.nextManeuver || step.maneuver || '').trim().toUpperCase();

  if (step.arrivalDetails && currentManeuver.includes('ARRIVE')) {
    return step.arrivalDetails.text || 'You have reached your destination';
  }

  if (step.nextArrivalDetails && nextManeuver.includes('ARRIVE')) {
    if (step.nextArrivalDetails.side) {
      return `Your destination will be on the ${step.nextArrivalDetails.side}`;
    }
    if (step.nextArrivalDetails.text) {
      return step.nextArrivalDetails.text;
    }
    return 'Your destination is ahead';
  }

  if (raw && !GENERIC_CONTINUE_REGEX.test(raw)) {
    return raw;
  }

  if (nextManeuver.includes('ROUNDABOUT') && step.nextRoundaboutExitNumber) {
    return `Take exit ${step.nextRoundaboutExitNumber}`;
  }

  const maneuverMeta = MANEUVER_ICON_MAP[nextManeuver];
  if (maneuverMeta?.label) {
    if (nextManeuver.includes('STRAIGHT')) {
      const headingInstruction = buildHeadDirectionInstruction(step);
      if (headingInstruction) return headingInstruction;
    }
    return maneuverMeta.label;
  }

  if (raw) {
    if (GENERIC_CONTINUE_REGEX.test(raw)) {
      const headingInstruction = buildHeadDirectionInstruction(step);
      if (headingInstruction) return headingInstruction;
    }
    return raw;
  }
  if (nextManeuver.includes('ROUNDABOUT')) {
    return 'Enter the roundabout';
  }
  return buildHeadDirectionInstruction(step) || 'Continue straight';
}

// Calculate bearing (compass direction) between two points
// Returns degrees 0-360 (0=N, 90=E, 180=S, 270=W)
function calculateBearing(from, to) {
  const dLat = (to.latitude - from.latitude) * Math.PI / 180;
  const dLon = (to.longitude - from.longitude) * Math.PI / 180;
  const y = Math.sin(dLon) * Math.cos(to.latitude * Math.PI / 180);
  const x = Math.cos(from.latitude * Math.PI / 180) * Math.sin(to.latitude * Math.PI / 180)
    - Math.sin(from.latitude * Math.PI / 180) * Math.cos(to.latitude * Math.PI / 180) * Math.cos(dLon);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

// Calculate the angular difference between two bearings
// Returns 0-180 (0 = same direction, 180 = opposite)
function getBearingDifference(bearing1, bearing2) {
  let diff = Math.abs(bearing1 - bearing2);
  return diff > 180 ? 360 - diff : diff;
}

// Calculate distance between two coordinates in meters
// Uses fast approximation: 111320m per degree latitude, adjusted longitude by latitude
function distanceBetweenMeters(a, b) {
  if (!a || !b) return null;
  const dx = (a.latitude - b.latitude) * 111320;
  const dy =
    (a.longitude - b.longitude) *
    (40075000 * Math.cos((a.latitude * Math.PI) / 180)) /
    360;
  return Math.sqrt(dx * dx + dy * dy);
}

// Ramer-Douglas-Peucker polyline simplification algorithm
// Reduces points while maintaining visual accuracy
function simplifyPolyline(points, tolerance = 0.00005) {
  if (points.length <= 2) return points;

  // Find the point with the maximum distance from the line segment
  let maxDistance = 0;
  let maxIndex = 0;

  const start = points[0];
  const end = points[points.length - 1];

  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i];
    
    // Distance from point to line segment
    const num = Math.abs(
      (end.longitude - start.longitude) * (start.latitude - p.latitude) -
      (start.longitude - p.longitude) * (end.latitude - start.latitude)
    );
    
    const den = Math.sqrt(
      Math.pow(end.longitude - start.longitude, 2) +
      Math.pow(end.latitude - start.latitude, 2)
    );
    
    const distance = den === 0
      ? Math.hypot(p.latitude - start.latitude, p.longitude - start.longitude)
      : num / den;

    if (distance > maxDistance) {
      maxDistance = distance;
      maxIndex = i;
    }
  }

  // Recursively simplify
  if (maxDistance > tolerance) {
    const recursive1 = simplifyPolyline(points.slice(0, maxIndex + 1), tolerance);
    const recursive2 = simplifyPolyline(points.slice(maxIndex), tolerance);
    return recursive1.slice(0, -1).concat(recursive2);
  } else {
    return [start, end];
  }
}

function getIconForCategory(category) {
  if (CATEGORY_ICON_MAP[category]) return CATEGORY_ICON_MAP[category];

  switch (category) {
    case "food":
      return CATEGORY_ICON_MAP.restaurant;
    case "bar":
      return CATEGORY_ICON_MAP.pub;
    case "gas_station":
      return CATEGORY_ICON_MAP.fuel;
    case "tourist_attraction":
    case "landmark":
    case "viewpoint":
    case "park":
      return CATEGORY_ICON_MAP.scenic;
    default:
      return CATEGORY_ICON_MAP.unknown;
  }
}

function matchesQuery(place, query) {
  const search = normalizeForSearchMatch(query) || normalizeSearchText(query);
  if (!search) return false;
  const searchable = normalizeSearchText([
    place?.title,
    place?.name,
    place?.address,
    place?.formattedAddress,
    place?.vicinity,
  ].filter(value => typeof value === "string").join(" "));
  const words = searchable.split(" ");
  return search.split(" ").every(term => words.some(word => word.includes(term)));
}

const SEARCH_SMALL_WORDS = new Set(["the", "a", "an", "and"]);

function normalizeSearchText(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['\u2019]/g, "")
    .replace(/&/g, " and ")
    .replace(/[\u2000-\u206f]/g, " ")
    .replace(/[^a-z0-9\u00c0-\uffff]+/g, " ")
    .trim();
}

function normalizeForSearchMatch(value) {
  return normalizeSearchText(value)
    .split(/\s+/)
    .filter((word) => word && !SEARCH_SMALL_WORDS.has(word))
    .join(" ");
}

function isExactMatch(place, query) {
  const normalizedQuery = normalizeForSearchMatch(query);
  const normalizedTitle = normalizeForSearchMatch(place?.title || place?.name);
  if (!normalizedQuery || !normalizedTitle) return false;
  return normalizedTitle === normalizedQuery;
}

function isRawExactMatch(place, query) {
  const search = String(query || "").trim().toLowerCase();
  const title = String(place?.title || place?.name || "").trim().toLowerCase();
  return Boolean(search && title === search);
}

function findMatchingCoffeeRiderPlace(googlePlace, places) {
  if (!googlePlace || !Array.isArray(places)) return null;
  const coffeePlaces = places.filter(place => place.source === "cr");
  const linked = googlePlace.id && coffeePlaces.find(place => place.googlePlaceId === googlePlace.id);
  if (linked) return linked;
  if (!Number.isFinite(googlePlace.latitude) || !Number.isFinite(googlePlace.longitude)) return null;

  const categories = new Map([["cafe", "coffee"], ["coffee", "coffee"], ["restaurant", "restaurant"], ["pub", "bar"], ["bar", "bar"], ["shop", "shop"], ["hotel", "hotel"]]);
  const nameParts = value => {
    const words = normalizeForSearchMatch(value).split(" ").filter(Boolean);
    return {
      identity: words.filter(word => !categories.has(word)).sort().join(" "),
      categories: new Set(words.filter(word => categories.has(word)).map(word => categories.get(word))),
    };
  };
  const googleName = nameParts(googlePlace.title || googlePlace.name);
  if (!googleName.identity || !googleName.identity.split(" ").some(word => word.length >= 2)) return null;
  const matches = coffeePlaces.filter(place => {
    if (!Number.isFinite(place.latitude) || !Number.isFinite(place.longitude)) return false;
    const name = nameParts(place.title || place.name);
    if (!name.identity || name.identity !== googleName.identity) return false;
    if (name.categories.size && googleName.categories.size && ![...name.categories].some(category => googleName.categories.has(category))) return false;
    return distanceBetween(place, googlePlace) < 40;
  });
  return matches.length === 1 ? matches[0] : null;
}

function mergePlaceSearchResults(places, query, googlePlaces) {
  const results = places.filter(place => place.source === "cr" && matchesQuery(place, query));
  const includedCoffeePlaces = new Set(results.map(place => place.id));
  for (const googlePlace of googlePlaces) {
    const existing = findMatchingCoffeeRiderPlace(googlePlace, places);
    if (!existing) {
      results.push(googlePlace);
    } else if (!includedCoffeePlaces.has(existing.id)) {
      results.push(existing);
      includedCoffeePlaces.add(existing.id);
    }
  }
  return results;
}

function toggleFilter(set, value) {
  const next = new Set(set);
  next.has(value) ? next.delete(value) : next.add(value);
  return next;
}

/* ------------------------------------------------------------------ */
/* GOOGLE NEARBY SEARCH (NEW API)                                      */
/* ------------------------------------------------------------------ */

const INCLUDED_TYPES = [
  "cafe",
  "restaurant",
  "bar",
  "bakery",
  "tourist_attraction",
  "park",
  "parking",
  "gas_station",
];

async function doNearbyRequest({ latitude, longitude, radius, includedTypes, capabilities }) {
  if (!GOOGLE_PLACES_LIVE_SEARCH_ENABLED) {
    console.log("[GOOGLE] Live Google Places access is disabled globally; skipping nearby request.");
    return { places: [], error: "Google Places disabled" };
  }

  const allowedForNearby = await canUseGooglePlacesAccess({
    latitude,
    longitude,
    context: "map_nearby_request",
  });
  if (!allowedForNearby) {
    return { places: [], error: "Region blocked" };
  }

  const apiKey = process.env.EXPO_PUBLIC_GOOGLE_PLACES_API_KEY;

  if (!apiKey) {
    console.log("[GOOGLE] Missing EXPO_PUBLIC_GOOGLE_PLACES_API_KEY");
    return { places: [], error: "Missing API key" };
  }

  const fieldMask = [
    "places.id",
    "places.displayName",
    "places.formattedAddress",
    "places.location",
    "places.types",
    "places.rating",
    "places.userRatingCount",
    "places.regularOpeningHours",
    "places.utcOffsetMinutes",
  ];


  const res = await fetch("https://places.googleapis.com/v1/places:searchNearby", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": apiKey,
      "X-Goog-FieldMask": fieldMask.join(","),
    },
    body: JSON.stringify({
      locationRestriction: {
        circle: {
          center: { latitude, longitude },
          radius,
        },
      },
      includedTypes,
      maxResultCount: 20,
    }),
  });

  let json = null;
  try {
    json = await res.json();
  } catch (e) {
    console.log("[GOOGLE] Failed to parse JSON:", e);
    return { places: [], error: "Invalid JSON response" };
  }

  if (!res.ok) {
    console.log("[GOOGLE] searchNearby error:", res.status, json?.error || json);
    return { places: [], error: json?.error?.message || `HTTP ${res.status}` };
  }

  return { places: json?.places || [], error: null };
}

function mapGooglePlace(place, capabilities) {
  const types = Array.isArray(place.types) ? place.types : [];
  const category = classifyPoi({ types });
  const fallbackTitleFromAddress = typeof place.formattedAddress === "string"
    ? place.formattedAddress.split(",")[0]?.trim()
    : "";
  const resolvedTitle =
    place.displayName?.text ||
    place.displayName ||
    fallbackTitleFromAddress ||
    "Unnamed place";
  const googlePhotoRefs =
    capabilities?.canViewGooglePhotos && GOOGLE_PLACE_PHOTOS_ENABLED && Array.isArray(place.photos)
      ? place.photos
          .map((p) => p.name)
          .filter(Boolean)
          .slice(0, GOOGLE_PHOTO_LIMITS.maxPhotosPerPlace)
      : [];

  return {
    id: place.id,
    title: resolvedTitle,
    address: place.formattedAddress || null,
    latitude: place.location?.latitude,
    longitude: place.location?.longitude,
    googleTypes: types,
    category,
    rating: place.rating,
    userRatingsTotal: place.userRatingCount,
    regularOpeningHours: place.regularOpeningHours,
    utcOffsetMinutes: place.utcOffsetMinutes ?? null,
    googlePhotoRefs, // ✅ now defined
    source: "google",
    amenities: [],
  };
}

async function fetchNearbyPois(latitude, longitude, radius, capabilities) {
  const attempt = await doNearbyRequest({
    latitude,
    longitude,
    radius,
    includedTypes: INCLUDED_TYPES,
    capabilities,
  });

  if (attempt.error) {
    const all = [];

    for (const t of INCLUDED_TYPES) {
      const one = await doNearbyRequest({
        latitude,
        longitude,
        radius,
        includedTypes: [t],
        capabilities, // 🔒 REQUIRED
      });

      if (one.error) {
        console.log(`[GOOGLE] type "${t}" failed:`, one.error);
        continue;
      }

      all.push(...(one.places || []));
    }

    const mapped = dedupeById(
      all
        .map(p => mapGooglePlace(p, capabilities)) // 🔒 REQUIRED
        .filter(p => p.latitude && p.longitude)
    );

    return mapped;
  }

  const mapped = (attempt.places || [])
    .map(p => mapGooglePlace(p, capabilities))
    .filter(p => p.latitude && p.longitude);

  return mapped;
}

/* ------------------------------------------------------------------ */
/* UTILITY: Coordinate Normalization                                  */
/* ------------------------------------------------------------------ */

/**
 * Normalize coordinate formats from different sources
 * Handles: {lat, lng}, {latitude, longitude}, or direct values
 * Returns null if coordinates are invalid
 */
function normalizeCoord(obj) {
  if (!obj) return null;
  
  const lat = obj.latitude ?? obj.lat;
  const lng = obj.longitude ?? obj.lng;
  
  // Validate coordinates are valid numbers
  if (typeof lat !== 'number' || typeof lng !== 'number' || 
      isNaN(lat) || isNaN(lng)) {
    console.warn('[normalizeCoord] Invalid coordinates:', obj);
    return null;
  }
  
  // Validate coordinates are within valid ranges
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    console.warn('[normalizeCoord] Coordinates out of bounds:', { lat, lng });
    return null;
  }
  
  return { latitude: lat, longitude: lng };
}

/* ------------------------------------------------------------------ */
/* MAIN SCREEN                                                        */
/* ------------------------------------------------------------------ */

export default function MapScreenRN({ placeId, openPlaceCard }) {
    
    // Props received from route params
    
    // Open PlaceCard and zoom to marker if placeId and openPlaceCard are provided
    useEffect(() => {
      // Handle openPlaceCard as both boolean and string (from route params it might be "true")
      const shouldOpenCard = openPlaceCard === true || openPlaceCard === "true";
      if (placeId && shouldOpenCard) {
        setSelectedPlaceId(placeId);
      }
    }, [placeId, openPlaceCard]);

    // Separate effect to animate camera when place is loaded and ready
    useEffect(() => {
      if (!placeId || !mapRef.current) return;

      // Find the place from various sources
      let place = crPlaces.find(p => p.id === placeId) || 
                  googlePois.find(p => p.id === placeId) ||
                  loadedPlaceFromRoute;
      
      if (place && place.latitude && place.longitude) {
        mapRef.current.animateCamera({
          center: { latitude: place.latitude, longitude: place.longitude },
          zoom: 16
        }, { duration: 600 });
      }
    }, [placeId, crPlaces, googlePois, loadedPlaceFromRoute]);

    // Fetch place from Firestore if passed via route params but not found in current lists
    useEffect(() => {
      if (!placeId) {
        setLoadedPlaceFromRoute(null);
        return;
      }

      // Check if place is already loaded in our lists
      const alreadyLoaded = crPlaces.find(p => p.id === placeId) || googlePois.find(p => p.id === placeId);
      if (alreadyLoaded) {
        setLoadedPlaceFromRoute(alreadyLoaded); // Store in loadedPlaceFromRoute so selectedPlace memo can find it
        return;
      }

      // Clear previous loaded place while fetching
      setLoadedPlaceFromRoute(null);

      // Place not found locally, fetch from Firestore
      const fetchPlace = async () => {
        try {
          const placeRef = doc(db, 'places', placeId);
          const placeSnap = await getDoc(placeRef);

          if (placeSnap.exists()) {
            const placeData = { id: placeSnap.id, ...placeSnap.data() };
            setLoadedPlaceFromRoute(placeData);
          } else {
            console.warn('[MAP] Place not found in Firestore:', placeId);
            setLoadedPlaceFromRoute(null);
          }
        } catch (error) {
          console.error('[MAP] Error fetching place:', error);
          setLoadedPlaceFromRoute(null);
        }
      };

      fetchPlace();
    }, [placeId, crPlaces, googlePois]);

  const mapRef = useRef();
  const colorScheme = useColorScheme();
  const insets = useSafeAreaInsets();
  // Use dynamic theme from context
  const dynamicTheme = useTheme();
  const theme = dynamicTheme;

  // Orientation detection
  const [dimensions, setDimensions] = useState(Dimensions.get('window'));
  const isLandscape = dimensions.width > dimensions.height;

  // Get dynamic styles based on orientation
  const getJunctionPanelStyle = () => {
    if (!isLandscape) {
      return { left: 16, right: 16 };
    }
    return {
      left: 16,
      right: undefined,
      width: Math.min(dimensions.width * 0.34, 360),
    };
  };

  useEffect(() => {
    const subscription = Dimensions.addEventListener('change', ({ window }) => {
      setDimensions(window);
    });
    return () => subscription?.remove();
  }, []);

  const TAB_BAR_HEIGHT = 56; // matches FloatingTabBar height
  const FLOATING_MARGIN = 1; // sit almost flush with the tab bar
  const SAVE_BUTTON_GAP = 50; // vertical gap between save and navigate buttons

  const [crPlaces, setCrPlaces] = useState([]);
  const [crPlacesLoaded, setCrPlacesLoaded] = useState(false);
  const crPlacesRef = useRef(crPlaces);
  crPlacesRef.current = crPlaces;
  const [googlePois, setGooglePois] = useState([]);
  const [isSearchingGoogle, setIsSearchingGoogle] = useState(false);
  const [sponsoredPlaceIds, setSponsoredPlaceIds] = useState(new Set()); // Track all places with active sponsorship

  const [draftFilters, setDraftFilters] = useState(EMPTY_FILTERS);
  const [appliedFilters, setAppliedFilters] = useState(EMPTY_FILTERS);
  const filtersActive =
    appliedFilters.suitability.size > 0 ||
    appliedFilters.categories.size > 0 ||
    appliedFilters.amenities.size > 0 ||
    appliedFilters.openNow ||
    appliedFilters.bikeBrew ||
    appliedFilters.chatable ||
    appliedFilters.sponsor ||
    appliedFilters.visited === 'show' ||
    appliedFilters.visited === 'hide';
  const [userLocation, setUserLocation] = useState(null);
  const [locationWaitExceeded, setLocationWaitExceeded] = useState(false);
  const [isMapReady, setIsMapReady] = useState(false);
  const [isTesterBuild, setIsTesterBuild] = useState(false);
  const [useTomTomMap, setUseTomTomMap] = useState(false);
  const [tomTomCameraTarget, setTomTomCameraTarget] = useState(null);
  const [tomTomFollowZoom, setTomTomFollowZoom] = useState(FOLLOW_ZOOM);

  useEffect(() => {
    if (Platform.OS !== 'android') return;
    let cancelled = false;
    const initializeMap = async () => {
      try {
        const testerBuild = await isTomTomTesterBuild();
        if (cancelled) return;
        setIsTesterBuild(testerBuild);
        await initializeTomTomNavigation({ telemetryEnabled: false });
        if (!cancelled) setUseTomTomMap(true);
      } catch (error) {
        if (!cancelled) Alert.alert("TomTom map unavailable", error.message);
      }
    };
    initializeMap();
    return () => { cancelled = true; };
  }, []);

  const [mapRegion, setMapRegion] = useState(userLocation);

  useEffect(() => {
    if (userLocation) {
      setLocationWaitExceeded(false);
      return undefined;
    }

    const locationTimeout = setTimeout(() => {
      setLocationWaitExceeded(true);
    }, 15000);

    return () => clearTimeout(locationTimeout);
  }, [userLocation]);

  // Selected marker/placecard
  const [selectedPlaceId, setSelectedPlaceId] = useState(null);
  const routeDragSelectedPlaceRef = useRef(selectedPlaceId);
  routeDragSelectedPlaceRef.current = selectedPlaceId;
  const [loadedPlaceFromRoute, setLoadedPlaceFromRoute] = useState(null); // For places loaded via route params

  // Temporary “promoted” Google place (in-memory only)
  const [tempCrPlace, setTempCrPlace] = useState(null);

  // Routing
  const router = useRouter();
  const [routeCoords, setRouteCoords] = useState([]);

  // Newly created place (shown until it's fetched into crPlaces)
  const [newlyCreatedPlace, setNewlyCreatedPlace] = useState(null);

  const hasRoute = routeCoords.length > 0;
  const [routeMeta, setRouteMeta] = useState(null);
  const [routeAlternatives, setRouteAlternatives] = useState([]);
  const [isSelectingAlternative, setIsSelectingAlternative] = useState(false);
  const [pendingLoadedRideId, setPendingLoadedRideId] = useState(null);
  const [selectedRoundTripId, setSelectedRoundTripId] = useState(null);
  const [roundTripStart, setRoundTripStart] = useState(null);
  const [isPlanningRoundTrip, setIsPlanningRoundTrip] = useState(false);
  const pendingRoundTripStartRef = useRef(null);
  const roundTripPlanningRef = useRef(false);
  const [followUser, setFollowUser] = useState(false);
  const [persistentTravelledPath, setPersistentTravelledPath] = useState([]); // Separate accumulated travelled path for Follow Me
  const { setMapActions, setActiveRide, mapHeaderHeight } = useContext(TabBarContext);
  const [showFilters, setShowFilters] = useState(false);
  const [searchInput, setSearchInput] = useState("");   // what user is typing
  const [activeQuery, setActiveQuery] = useState("");   // what we are actually searching
  const [searchOrigin, setSearchOrigin] = useState(null);
  
  const auth = useContext(AuthContext);
  const user = auth?.user || null;
  const role = auth?.role || auth?.profile?.role || "guest";
  const capabilities = auth?.capabilities || getCapabilities(role);
  const canUseGooglePlacesApi = GOOGLE_PLACES_LIVE_SEARCH_ENABLED && (capabilities?.isAdmin === true || role === "pro");
  const profileRole = auth?.profile?.role || "guest";
  const isFreeUser = role === "user";
  const isMapFocused = useIsFocused();
  const hasRestrictedFreeRouting = Boolean(user) && !capabilities?.isAdmin && role !== "pro" && role !== "place-owner";
  const freeAccessCreatedAt = auth?.profile?.createdAt || user?.metadata?.creationTime || null;
  const shouldShowAccessToast = Boolean(user) && hasRestrictedFreeRouting && (profileRole === "user" || role === "guest") && Boolean(freeAccessCreatedAt);
  const restrictedAccessMessage = useMemo(
    () => buildRestrictedAccessMessage(freeAccessCreatedAt),
    [freeAccessCreatedAt]
  );
  const [showMapTip, setShowMapTip] = useState(false);
  const [mapTipMessage, setMapTipMessage] = useState("");
  const mapTipTimerRef = useRef(null);
  const hasShownInitialFreeMapUpgradeToastRef = useRef(false);

  useEffect(() => {
    if (!isMapFocused || !shouldShowAccessToast) {
      hasShownInitialFreeMapUpgradeToastRef.current = false;
      return undefined;
    }

    if (mapTipTimerRef.current) {
      clearTimeout(mapTipTimerRef.current);
      mapTipTimerRef.current = null;
    }

    const showToast = (message, duration, onHide) => {
      setMapTipMessage(message);
      setShowMapTip(true);
      mapTipTimerRef.current = setTimeout(() => {
        setShowMapTip(false);
        mapTipTimerRef.current = null;
        if (onHide) {
          onHide();
        }
      }, duration);
    };

    const showFeatureTip = () => {
      showToast(
        "Tap place markers to view details. Long press anywhere for actions. Try filters and route options to personalise your session.",
        MAP_TIP_DISPLAY_MS
      );
    };

    if (!hasShownInitialFreeMapUpgradeToastRef.current) {
      hasShownInitialFreeMapUpgradeToastRef.current = true;
      showToast(
        restrictedAccessMessage,
        INITIAL_FREE_MAP_TOAST_MS,
        showFeatureTip
      );
    } else {
      showFeatureTip();
    }

    return () => {
      if (mapTipTimerRef.current) {
        clearTimeout(mapTipTimerRef.current);
        mapTipTimerRef.current = null;
      }
      setMapTipMessage("");
      setShowMapTip(false);
    };
  }, [isMapFocused, shouldShowAccessToast, restrictedAccessMessage]);
  const [localUnitsPreference, setLocalUnitsPreference] = useState(null);

  const buildDailyRouteCounterKey = useCallback(() => {
    const identity = user?.uid || "anon";
    return `${FREE_DAILY_ROUTE_PLAN_COUNTER_PREFIX}:${identity}`;
  }, [user?.uid]);

  const getLocalDateKey = useCallback(() => {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, "0");
    const day = String(now.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }, []);

  const consumeDailyRoutePlan = useCallback(async () => {
    if (!hasRestrictedFreeRouting) {
      return { allowed: true, used: 0, remaining: Infinity };
    }

    const today = getLocalDateKey();
    const storageKey = buildDailyRouteCounterKey();

    try {
      const raw = await AsyncStorage.getItem(storageKey);
      const parsed = raw ? JSON.parse(raw) : null;
      const usedToday = parsed?.date === today ? Number(parsed?.count || 0) : 0;

      if (usedToday >= FREE_DAILY_ROUTE_PLAN_LIMIT) {
        return {
          allowed: false,
          used: usedToday,
          remaining: 0,
        };
      }

      const nextUsed = usedToday + 1;
      await AsyncStorage.setItem(
        storageKey,
        JSON.stringify({ date: today, count: nextUsed })
      );

      return {
        allowed: true,
        used: nextUsed,
        remaining: Math.max(0, FREE_DAILY_ROUTE_PLAN_LIMIT - nextUsed),
      };
    } catch (error) {
      console.warn("[ROUTE_LIMIT] Failed to read/write daily route counter:", error);
      return { allowed: true, used: 0, remaining: Infinity };
    }
  }, [hasRestrictedFreeRouting, getLocalDateKey, buildDailyRouteCounterKey]);

  const enforceDailyRoutePlanLimit = useCallback(async () => {
    const routeLimit = await consumeDailyRoutePlan();
    if (!routeLimit.allowed) {
      setPostbox({
        type: 'info',
        title: 'Daily route limit reached',
        message: `Free accounts can plan up to ${FREE_DAILY_ROUTE_PLAN_LIMIT} new routes per day. Upgrade to Pro for unlimited route planning and route saving.`,
      });
      return null;
    }

    if (hasRestrictedFreeRouting && Number.isFinite(routeLimit.remaining) && routeLimit.remaining <= 2) {
      setPostbox({
        type: 'info',
        title: 'New routes remaining today',
        message: `${routeLimit.remaining} new route${routeLimit.remaining === 1 ? '' : 's'} remaining today on Free.`,
      });
    }

    return routeLimit;
  }, [consumeDailyRoutePlan, hasRestrictedFreeRouting]);

  // Visited places — derived from user profile (auto-updates via AuthContext's real-time listener)
  const visitedPlaceIds = useMemo(
    () => new Set(Array.isArray(auth?.profile?.visitedPlaceIds) ? auth.profile.visitedPlaceIds : []),
    [auth?.profile?.visitedPlaceIds]
  );

  const markVisited = useCallback(async (placeId, isCurrentlyVisited = false) => {
    if (!user?.uid || !placeId) return;
    try {
      if (isCurrentlyVisited) {
        // Remove from visited
        const userRef = doc(db, "users", user.uid);
        const userSnap = await getDoc(userRef);
        if (userSnap.exists()) {
          const current = userSnap.data().visitedPlaceIds || [];
          await updateDoc(userRef, {
            visitedPlaceIds: current.filter((id) => id !== placeId),
          });
        }
      } else {
        // Add to visited
        await updateDoc(doc(db, "users", user.uid), {
          visitedPlaceIds: arrayUnion(placeId),
        });
      }
    } catch (err) {
      console.error("[VISITED] Failed to toggle place visited:", err);
    }
  }, [user?.uid]);
  
  // Get user's routing preferences
  const { 
    routeType: userRouteType, 
    avoidMotorways,
    avoidOptions,
    travelMode: userTravelMode, 
    routeTypeMap,
    theme: currentTheme,
    getDefaultsForBrand,
    customHilliness,
    customWindingness,
    restorePreferences: restoreRoutingPreferences,
  } = useContext(RoutingPreferencesContext);

  // Keep route-type button highlighted whenever a route is visible.

  const [searchNotice, setSearchNotice] = useState(null);
  const [postbox, setPostbox] = useState(null);
  const isSearchActive = !!activeQuery;
  const [mapKey, setMapKey] = useState(0);
  const isLoadingSavedRouteRef = useRef(false);

  const showProUpgradeMessage = useCallback((featureLabel = 'use this feature') => {
    const message = `You need to upgrade to Pro to ${featureLabel}.`;

    if (Platform.OS === 'android') {
      ToastAndroid.show(message, ToastAndroid.LONG);
      return;
    }

    setPostbox({
      type: 'info',
      title: 'Pro feature',
      message,
    });
  }, []);

  const requireAdvancedRoutingAccess = useCallback((featureLabel) => {
    if (capabilities.canCreateRoutes) return true;
    showProUpgradeMessage(featureLabel);
    return false;
  }, [capabilities.canCreateRoutes, showProUpgradeMessage]);

  // Auto-clear postbox notifications after timeout
  useEffect(() => {
    if (!postbox) return;
    
    // Error messages stay longer (5 seconds), success/info shorter (3 seconds)
    const duration = postbox.type === 'error' ? 5000 : 3000;
    
    const timeout = setTimeout(() => {
      setPostbox(null);
    }, duration);
    
    return () => clearTimeout(timeout);
  }, [postbox]);

  useEffect(() => {
    if (!isMapFocused) {
      return undefined;
    }

    let isMounted = true;

    AsyncStorage.getItem(PRO_UPGRADE_PROMPT_QUEUE_KEY)
      .then((raw) => {
        if (!isMounted || !raw) return;

        let queuedPrompt = null;
        try {
          queuedPrompt = JSON.parse(raw);
        } catch (error) {
          console.warn("[PRO_UPGRADE_PROMPT] Invalid queued payload:", error);
        }

        if (queuedPrompt?.message || shouldShowAccessToast) {
          const shouldHideSubscriptionsHint = Platform.OS === 'ios' && IOS_SUBSCRIPTIONS_TEMP_DISABLED;
          const normalizedMessage = shouldShowAccessToast
            ? restrictedAccessMessage
            : queuedPrompt?.message;
          setPostbox({
            type: 'info',
            title: queuedPrompt?.title || 'Upgrade available',
            message: shouldHideSubscriptionsHint
              ? normalizedMessage
              : `${normalizedMessage} Open Profile > Subscriptions to upgrade.`,
          });
        }

        AsyncStorage.removeItem(PRO_UPGRADE_PROMPT_QUEUE_KEY).catch((error) => {
          console.warn("[PRO_UPGRADE_PROMPT] Failed to clear queued prompt:", error);
        });
      })
      .catch((error) => {
        console.warn("[PRO_UPGRADE_PROMPT] Failed to load queued prompt:", error);
      });

    return () => {
      isMounted = false;
    };
  }, [isMapFocused, shouldShowAccessToast, restrictedAccessMessage]);

  const skipNextFollowTickRef = useRef(false);
  const skipNextRegionChangeRef = useRef(false);
  const skipRegionChangeUntilRef = useRef(0);
  const skipNextRebuildRef = useRef(false); // Skip next effect rebuild (used by toggleFollowMe)
  const isAnimatingRef = useRef(false); // Track if we're doing a programmatic animation
  const followMeInactivityRef = useRef(null); // Timeout for 15-min inactivity
  const followActivationInFlightRef = useRef(false); // Prevent overlapping Follow Me activations
  const manualStartPreparationRef = useRef(false);
  const followUserStateRef = useRef(false); // Keep latest follow state for deferred callbacks
  const pendingFollowActivationTimersRef = useRef([]); // Deferred Follow Me activation retries
  const lastUserPanTimeRef = useRef(null); // Track when user last manually panned
  const previousFollowUserRef = useRef(false); // Track previous Follow Me state to detect when it turn off
  const lastFollowHeadingRef = useRef(null); // Cache last usable heading for stable Follow Me offset
  const preferredFollowZoomRef = useRef(FOLLOW_ZOOM); // Remember rider-selected zoom while Follow Me is active
  const autoSkippedStartWaypointRef = useRef(false); // Prevent repeated auto-skip bookkeeping
  const pendingFlushRef = useRef(null); // Track pending polyline flush to cancel on clearRoute
  const pendingDisplayTimeoutRef = useRef(null); // Track pending instruction display timeout

  useEffect(() => {
    followUserStateRef.current = followUser;
  }, [followUser]);

  useEffect(() => {
    return () => {
      if (pendingFollowActivationTimersRef.current.length > 0) {
        pendingFollowActivationTimersRef.current.forEach((timerId) => clearTimeout(timerId));
        pendingFollowActivationTimersRef.current = [];
      }
    };
  }, []);
  const {
    waypoints,
    visitedWaypointIndices,
    addFromPlace,
    addFromMapPress,
    formatPoint,
    clearWaypoints,
    removeWaypoint,
    markWaypointVisited,
    getNextUnvisitedWaypointIndex,
  } = useWaypoints();
  
  // Get direct access to context for waypoint manipulation
  const { addWaypointAtStart, addWaypoint, insertWaypoint } = useContext(WaypointsContext);
  const routeDragWaypointsRef = useRef(waypoints);
  routeDragWaypointsRef.current = waypoints;
  
  const [routingActive, setRoutingActive] = useState(false);
  const [routeDestination, setRouteDestination] = useState(null);
  const [isHomeDestination, setIsHomeDestination] = useState(false);
  const [routeClearedByUser, setRouteClearedByUser] = useState(false);
  const routeRequestId = useRef(0);
  const routeDragPlanningRef = useRef(false);
  const activePlanningRequestRef = useRef(null);
  const [isGeneratingRoute, setIsGeneratingRoute] = useState(false);
  const [lastMappedDestination, setLastMappedDestination] = useState(null);
  const [routeVersion, setRouteVersion] = useState(0);
  const [hidePolylines, setHidePolylines] = useState(false); // Force polylines transparent during clearing
  
  // DEBUG: Log routeVersion changes
  useEffect(() => {
    console.log('[DEBUG routeVersion change] New routeVersion:', routeVersion);
  }, [routeVersion]);

  useEffect(() => {
    speechScheduleRef.current = {
      currentStepIdx: -1,
      spokenStages: new Set(),
      stepStartedAt: 0,
      initialSpoken: false,
      suppressionStartedAt: null,
    };
    lastKnownDistanceRef.current = null;
    lastSpokenInstructionRef.current = { text: null, timestamp: 0 };
    waypointAnnouncedRef.current = new Set();
  }, [routeVersion]);

  useEffect(() => {
    setHasArrivedAtDestination(false);
    if (arrivalPolylineLockRef.current) {
      arrivalPolylineLockRef.current = false;
      setHidePolylines(false);
    }
  }, [routeVersion]);

  const [routeDistanceMeters, setRouteDistanceMeters] = useState(null);
  const [routeSteps, setRouteSteps] = useState([]);
  const sharedApproachPendingRef = useRef(null);
  const sdkRouteStepsRef = useRef(routeSteps);
  sdkRouteStepsRef.current = routeSteps;
  const routeStepsLoggedRef = useRef(false);
  const [currentStepIndex, setCurrentStepIndex] = useState(0);
  const [nextJunctionDistance, setNextJunctionDistance] = useState(null);
  const [nativeRouteId, setNativeRouteId] = useState(null);
  const [sdkProgress, setSdkProgress] = useState(null);
  const [sdkInstruction, setSdkInstruction] = useState(null);
  const [simulateSdkNavigation, setSimulateSdkNavigation] = useState(false);
  const [isTtsEnabled, setIsTtsEnabled] = useState(true);
  const sdkVoiceEnabledRef = useRef(isTtsEnabled);
  sdkVoiceEnabledRef.current = isTtsEnabled;
  const sdkDistanceUnitsRef = useRef("imperial");
  const sdkWaypointStateRef = useRef(null);
  sdkWaypointStateRef.current = { waypoints, visitedWaypointIndices, markWaypointVisited };
  const [showDirectionsFullscreen, setShowDirectionsFullscreen] = useState(false);
  const [navigationDisplay, setNavigationDisplay] = useNavigationDisplayPreferences();
  const [showNavigationOptions, setShowNavigationOptions] = useState(false);
  const [stationarySample, setStationarySample] = useState(null);
  const stationarySampleRef = useRef(null);
  const lastStationaryLocationTimeRef = useRef(0);
  const stationaryIssueRef = useRef(null);
  const [stationaryCheckTime, setStationaryCheckTime] = useState(Date.now());
  const [showMiniMapFullscreen, setShowMiniMapFullscreen] = useState(false);
  const [hasArrivedAtDestination, setHasArrivedAtDestination] = useState(false);
  const [showWaypointSummaryLine, setShowWaypointSummaryLine] = useState(false);
  const lastKnownDistanceRef = useRef(null);
  const routeFittedRef = useRef(false);
  // Incremented when a newly built route should be fitted; shared with the
  // TomTom native map so both providers use the same explicit fit signal.
  const [routeFitRequestId, setRouteFitRequestId] = useState(0);
  const arrivalPolylineLockRef = useRef(false);
  const waypointAnnouncedRef = useRef(new Set());
  
  // Active ride & location sharing
  const { activeRide, endRide, startRide: startActiveRide, isStarting: isStartingActiveRide } = useActiveRide(user);
  const { groups: rideInviteGroups, loading: rideInviteGroupsLoading } = useAllUserGroups(user?.uid);
  const { riderLocations } = useActiveRideLocations(activeRide, user?.uid);
  
  // Navigation mode is active when Follow Me is enabled OR user is on an active ride
  const isNavigationMode = followUser;
  const stationaryTrackingEnabledRef = useRef(isNavigationMode);
  stationaryTrackingEnabledRef.current = isNavigationMode;
  const recordStationaryLocation = useCallback((location) => {
    const now = Date.now();
    const timestamp = location?.timestamp;
    if (Number.isFinite(timestamp) && timestamp <= now && timestamp < lastStationaryLocationTimeRef.current) return;
    if (Number.isFinite(timestamp) && timestamp <= now) lastStationaryLocationTimeRef.current = timestamp;
    const nextSample = AppState.currentState === 'active' && stationaryTrackingEnabledRef.current
      ? updateStationarySample(stationarySampleRef.current, location, now)
      : null;
    if (__DEV__) {
      const issue = getStationaryLocationIssue(location, now);
      if (issue !== stationaryIssueRef.current) {
        console.log(`[Navigation settings] ${issue || 'Valid GPS speed received'}`);
        stationaryIssueRef.current = issue;
      }
    }
    stationarySampleRef.current = nextSample;
    setStationarySample(nextSample);
  }, []);
  const canEditNavigationOptions = AppState.currentState === 'active' && isNavigationStationary(
    stationarySample,
    Math.max(stationaryCheckTime, stationarySample?.last || 0)
  );
  useEffect(() => {
    if (!isNavigationMode) {
      stationarySampleRef.current = null;
      lastStationaryLocationTimeRef.current = 0;
      setStationarySample(null);
      return;
    }
    const timer = setInterval(() => setStationaryCheckTime(Date.now()), 1000);
    const appStateSubscription = AppState.addEventListener('change', nextState => {
      if (nextState !== 'active') {
        stationarySampleRef.current = null;
        lastStationaryLocationTimeRef.current = 0;
        setStationarySample(null);
      }
    });
    return () => {
      clearInterval(timer);
      appStateSubscription.remove();
    };
  }, [isNavigationMode]);

  useEffect(() => {
    if (!showDirectionsFullscreen) setShowNavigationOptions(false);
  }, [showDirectionsFullscreen]);

  useEffect(() => {
    if (!isNavigationMode || !showDirectionsFullscreen) return;
    let active = true;
    let requesting = false;
    if (__DEV__) {
      stationaryIssueRef.current = 'waiting for GPS';
      console.log('[Navigation settings] Waiting for GPS');
    }
    const requestStationarySample = async () => {
      if (requesting || AppState.currentState !== 'active') return;
      requesting = true;
      try {
        const location = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
        if (!active || AppState.currentState !== 'active') return;
        recordStationaryLocation(location);
      } catch {
        if (active) {
          stationarySampleRef.current = null;
          setStationarySample(null);
          if (__DEV__ && stationaryIssueRef.current !== 'location request failed') {
            stationaryIssueRef.current = 'location request failed';
            console.log('[Navigation settings] Location request failed');
          }
        }
      } finally {
        requesting = false;
      }
    };
    requestStationarySample();
    const timer = setInterval(requestStationarySample, 2000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [isNavigationMode, showDirectionsFullscreen, recordStationaryLocation]);

  const updateNavigationDisplay = (key, value) => {
    if (AppState.currentState === 'active' && isNavigationStationary(stationarySampleRef.current, Date.now())) {
      setNavigationDisplay(key, value);
    }
  };
  const sdkNavigationEnabled = useTomTomMap && isNavigationMode &&
    userTravelMode !== "bike" && userTravelMode !== "pedestrian" &&
    Boolean(nativeRouteId) &&
    Boolean(routeDestination || waypoints.length);
  const sdkPreparationKey = nativeRouteId ? "ready" : JSON.stringify({
    locationReady: Boolean(userLocation),
    destination: routeDestination,
    waypoints,
    points: routeCoords.length,
  });

  useEffect(() => {
    if (!sdkNavigationEnabled || hasArrivedAtDestination) return;
    if (!nativeRouteId) {
      if (!userLocation || isLoadingSavedRouteRef.current || activeRideRebuildInFlightRef.current) return;
      const requestId = ++routeRequestId.current;
      mapRoute({
        origin: userLocation,
        waypoints,
        destination: routeDestination,
        travelMode: userTravelMode,
        routeType: userRouteType,
        avoidMotorways,
        requestId,
        skipFitToView: true,
      }).catch(error => console.warn("[TomTomNavigation] Route preparation failed:", error.message));
      return;
    }
    let disposed = false;
    let lastProgressLogAt = 0;
    let receivedSdkInstruction = false;
    let receivedSdkDistance = false;
    setSdkProgress(null);
    setSdkInstruction(null);
    Speech.stop();
    const subscription = subscribeTomTomNavigation((event) => {
      if (disposed || event.routeId !== nativeRouteId) return;
      if (event.type === "waypointArrived") {
        const state = sdkWaypointStateRef.current;
        let nearestIndex = -1;
        let nearestDistance = 100;
        state.waypoints.forEach((waypoint, index) => {
          if (state.visitedWaypointIndices.includes(index)) return;
          const coordinate = normalizeCoord(waypoint);
          if (!coordinate) return;
          const distance = distanceBetweenMeters(event, coordinate);
          if (distance < nearestDistance) {
            nearestDistance = distance;
            nearestIndex = index;
          }
        });
        if (nearestIndex >= 0) state.markWaypointVisited(nearestIndex);
      }
      if (event.type === "deviation") {
        console.log("[TomTomNavigation] SDK deviation", { hasDeviated: event.hasDeviated });
        if (event.hasDeviated) {
          setSdkInstruction(null);
          setNextJunctionDistance(null);
          Speech.stop();
          showPlatformToast("Off route. TomTom is recalculating.", "SHORT");
        }
      }
      if (event.type === "routeChanged") {
        const route = event.route;
        const coordinates = simplifyPolyline(route?.polyline || [], 0.00001).filter(
          point => point && Number.isFinite(point.latitude) && Number.isFinite(point.longitude),
        );
        if (coordinates.length < 2) {
          console.warn("[TomTomNavigation] Ignoring incomplete SDK route update");
          return;
        }
        const distance = route.distanceMeters ?? route.distance;
        setRouteCoordsWithFlush(coordinates, { distance, steps: route.steps ?? [] });
        setRouteMeta({
          distanceMeters: distance,
          durationSeconds: route.durationSeconds ?? route.duration,
          speedLimits: route.speedLimits ?? [],
        });
        setLastEncodedPolyline(route.polyline);
        setRouteAlternatives([]);
        setSdkInstruction(null);
        setSdkProgress(null);
        setNextJunctionDistance(null);
        setCurrentStepIndex(0);
        stepProgressRef.current = { lastStepIdx: 0, lastDistToEnd: Infinity, lastProgressMeters: 0, closestStepEndDistance: Infinity };
        console.log("[TomTomNavigation] SDK active route replaced", { points: coordinates.length, distance });
      }
      if (event.type === "progress") {
        setSdkProgress(event);
        if (Date.now() - lastProgressLogAt > 10000) {
          lastProgressLogAt = Date.now();
          console.log("[TomTomNavigation] SDK progress", { traveled: event.distanceAlongRoute, remaining: event.remainingDistance, seconds: event.remainingTime });
        }
      }
      if (event.type === "instruction") {
        receivedSdkInstruction = true;
        setSdkInstruction(event);
        const routeOffset = Number(event.routeOffsetMeters);
        if (Number.isFinite(routeOffset) && sdkRouteStepsRef.current.length) {
          let nearestIndex = 0;
          let nearestOffsetDifference = Infinity;
          sdkRouteStepsRef.current.forEach((step, index) => {
            const stepOffset = Number(step.routeOffsetMeters);
            if (!Number.isFinite(stepOffset)) return;
            const difference = Math.abs(stepOffset - routeOffset);
            if (difference < nearestOffsetDifference) {
              nearestOffsetDifference = difference;
              nearestIndex = index;
            }
          });
          // The panel renders each step's nextManeuver, so select the preceding
          // route step to show the instruction at the SDK's current route offset.
          setCurrentStepIndex(Math.max(0, nearestIndex - 1));
        }
      }
      if (event.type === "guidance") {
        receivedSdkDistance = true;
        setNextJunctionDistance(event.distanceToNextInstruction);
      }
      if (event.type === "announcement" && sdkVoiceEnabledRef.current && !event.playedNatively) {
        console.log("[TomTomNavigation] SDK announcement received");
        Speech.stop();
        Speech.speak(formatSdkAnnouncementForUnits(event.message, sdkDistanceUnitsRef.current), { language: "en-GB", pitch: 1, rate: 0.95 });
      }
      if (event.type === "arrived") {
        setHasArrivedAtDestination(true);
        setSdkProgress({ remainingDistance: 0, remainingTime: 0 });
      }
      if (event.type === "started") {
        if (!receivedSdkInstruction) setCurrentStepIndex(0);
        const firstDistance = Number(sdkRouteStepsRef.current[0]?.distance);
        if (!receivedSdkDistance && Number.isFinite(firstDistance)) setNextJunctionDistance(firstDistance);
        console.log("[TomTomNavigation] SDK session started", { simulated: event.simulated });
      }
    });
    setTomTomVoiceEnabled(sdkVoiceEnabledRef.current);
    startTomTomNavigation(nativeRouteId, { simulate: simulateSdkNavigation }).catch((error) => {
      if (disposed) return;
      console.warn("[TomTomNavigation] Start failed:", error.message);
      setFollowUser(false);
      setPostbox({ type: "error", title: "Navigation error", message: error.message });
    });
    return () => {
      disposed = true;
      subscription.remove();
      Speech.stop();
      stopTomTomNavigation()
        .then(() => console.log("[TomTomNavigation] SDK session stopped"))
        .catch((error) => console.warn("[TomTomNavigation] Stop failed:", error.message));
    };
  }, [sdkNavigationEnabled, nativeRouteId, sdkPreparationKey, simulateSdkNavigation, hasArrivedAtDestination]);

  const openDirectionsFullscreen = useCallback(() => {
    setShowDirectionsFullscreen(true);
  }, []);

  const closeDirectionsFullscreen = useCallback(() => {
    setShowDirectionsFullscreen(false);
  }, []);

  useEffect(() => {
    if (!isNavigationMode || !hasRoute) {
      setShowDirectionsFullscreen(false);
    }
  }, [isNavigationMode, hasRoute]);

  useEffect(() => {
    if (!activeRide || riderLocations.length === 0) {
      setShowMiniMapFullscreen(false);
    }
  }, [activeRide, riderLocations.length]);

  useEffect(() => {
    if (!isNavigationMode || !hasRoute) {
      setShowWaypointSummaryLine(false);
      return;
    }

    const intervalId = setInterval(() => {
      setShowWaypointSummaryLine((prev) => !prev);
    }, REMAINING_LINE_SWAP_MS);

    return () => clearInterval(intervalId);
  }, [isNavigationMode, hasRoute]);

  useEffect(() => {
    if (hasArrivedAtDestination && showDirectionsFullscreen) {
      setShowDirectionsFullscreen(false);
    }
  }, [hasArrivedAtDestination, showDirectionsFullscreen]);

  // Track activeRide state separately - update TabBarContext when it changes
  const previousActiveRideRef = useRef(null);
  const pendingActiveRideRebuildRef = useRef(false);
  const activeRideRebuildInFlightRef = useRef(false);
  const initialFollowCameraRideRef = useRef(null);

  useEffect(() => {
    return () => {
      Speech.stop();
    };
  }, []);
  
  // Explicit handler: Rebuild route when vehicle type changes
  const handleVehicleTypeChange = useCallback(() => {
    if (routeCoords.length > 0 && (routeDestination || waypoints.length > 0) && userLocation && !followUser) {
      console.log('[VEHICLE_TYPE_CHANGE] User changed vehicle type, rebuilding route...');
      const requestId = ++routeRequestId.current;
      buildRoute({ requestId }).catch(error => {
        console.warn('[VEHICLE_TYPE_CHANGE] buildRoute error:', error);
      });
    }
  }, [routeCoords.length, routeDestination, waypoints.length, userLocation, followUser]);

  // iOS: keep voice guidance, location and BLE pod updates running when the
  // phone is locked or the app is backgrounded during Follow Me.
  useEffect(() => {
    if (Platform.OS !== "ios" || !followUser) return undefined;
    let cancelled = false;

    Audio.setAudioModeAsync({
      allowsRecordingIOS: false,
      playsInSilentModeIOS: true,
      staysActiveInBackground: true,
      interruptionModeIOS: InterruptionModeIOS.DuckOthers,
      shouldDuckAndroid: true,
      playThroughEarpieceAndroid: false,
    }).catch((error) => console.warn("[BackgroundNav] Audio mode failed:", error?.message || error));

    startBackgroundNavigationLocation().then((started) => {
      if (cancelled && started) stopBackgroundNavigationLocation();
    });

    const removeListener = addBackgroundNavigationListener((location) => {
      const coords = location?.coords;
      if (!coords || !Number.isFinite(coords.latitude) || !Number.isFinite(coords.longitude)) return;
      if (Number.isFinite(coords.accuracy) && coords.accuracy > MAX_LOCATION_ACCURACY) return;
      setUserLocation(coords);
    });

    return () => {
      cancelled = true;
      removeListener();
      stopBackgroundNavigationLocation();
      Audio.setAudioModeAsync({
        allowsRecordingIOS: false,
        playsInSilentModeIOS: false,
        staysActiveInBackground: false,
      }).catch(() => {});
    };
  }, [followUser]);

  const handleTtsToggle = useCallback(() => {
    setIsTtsEnabled((prev) => {
      const next = !prev;
      setTomTomVoiceEnabled(next);
      if (!next) {
        Speech.stop();
      } else {
        lastSpokenInstructionRef.current = { text: null, timestamp: 0 };
      }
      return next;
    });
  }, []);

  // Explicit handler: Rebuild route when route type changes
  const handleRouteTypeChange = useCallback(() => {
    if (routeCoords.length > 0 && (routeDestination || waypoints.length > 0) && !followUser && userLocation) {
      console.log('[ROUTE_TYPE_CHANGE] User changed route type, rebuilding route...');
      const requestId = ++routeRequestId.current;
      buildRoute({ requestId }).catch(error => {
        console.warn('[ROUTE_TYPE_CHANGE] buildRoute error:', error);
      });
    }
  }, [routeCoords.length, routeDestination, waypoints.length, followUser, userLocation]);

  // IMPORTANT: activeRide syncing and rebuild
  // Use regular useEffect (not useFocusEffect) so it responds to activeRide changes immediately
  // Only rebuild if ride is NEWLY started (previousActiveRideRef.current was null)
  // This prevents cascading rebuilds but ensures we respond to new rides
  useEffect(() => {
    // Always sync activeRide to TabBarContext and refs
    setActiveRide(activeRide);
    activeRideRef.current = activeRide;
    endRideRef.current = endRide;

    const rideJustEnded = previousActiveRideRef.current !== null && !activeRide;

    if (!activeRide) {
      pendingActiveRideRebuildRef.current = false;
      activeRideRebuildInFlightRef.current = false;
    }

    if (rideJustEnded) {
      cancelSharedRideApproach();
      initialFollowCameraRideRef.current = null;
      clearFollowMeInactivityTimeout();
      skipNextFollowTickRef.current = false;
      skipNextRegionChangeRef.current = false;
      skipRegionChangeUntilRef.current = 0;

      if (followUser) {
        setFollowUser(false);
      }
    }
    
    // Only rebuild if ride is NEWLY started (previousActiveRideRef.current was null)
    const rideJustStarted = previousActiveRideRef.current === null && activeRide;

    if (rideJustStarted) {
      pendingActiveRideRebuildRef.current = !preserveLoadedRouteForNextRide;
      if (preserveLoadedRouteForNextRide) {
        setPreserveLoadedRouteForNextRide(false);
      }
    }

    const shouldRebuildActiveRideRoute =
      !!activeRide &&
      pendingActiveRideRebuildRef.current &&
      !!routeDestination &&
      !!userLocation &&
      !activeRideRebuildInFlightRef.current;

    if (shouldRebuildActiveRideRoute) {
      console.log('[ACTIVE_RIDE] Building joined-ride route from current location');
      const requestId = ++routeRequestId.current;
      activeRideRebuildInFlightRef.current = true;

      mapRoute({
        origin: userLocation,
        waypoints: waypoints,
        destination: routeDestination,
        travelMode: userTravelMode,
        routeType: userRouteType,
        avoidMotorways,
        requestId,
        skipFitToView: true,
      })
        .then((ok) => {
          if (ok) {
            pendingActiveRideRebuildRef.current = false;
          }
        })
        .catch((error) => {
          console.warn('[ACTIVE_RIDE] Deferred rebuild error:', error);
        })
        .finally(() => {
          activeRideRebuildInFlightRef.current = false;
        });
    }
    
    if (rideJustStarted && !preserveLoadedRouteForNextRide) {
      // Re-arm Follow Me on shared-ride rejoin and reset camera guards that can
      // remain stale on iOS after ending and restarting a ride.
      clearFollowMeInactivityTimeout();
      skipNextFollowTickRef.current = false;
      skipNextRegionChangeRef.current = true;
      skipRegionChangeUntilRef.current = Date.now() + 2500;
      isAnimatingRef.current = false;
      preferredFollowZoomRef.current = FOLLOW_ZOOM;
      setTomTomFollowZoom(FOLLOW_ZOOM);

      activateFollowMe({ reason: 'ride-start' }).catch((error) => {
        console.warn('[ACTIVE_RIDE] activate follow error:', error);
      });

      if (Platform.OS === 'ios') {
        setTimeout(() => {
          if (activeRideRef.current) {
            activateFollowMe({ reason: 'ride-start-ios-retry' }).catch((error) => {
              console.warn('[ACTIVE_RIDE] iOS activate follow retry error:', error);
            });
          }
        }, 900);
      }
    }
    
    // Update ref for next comparison
    previousActiveRideRef.current = activeRide;
  }, [activeRide, endRide, setActiveRide, routeDestination, userLocation, followUser, waypoints, userTravelMode, userRouteType, preserveLoadedRouteForNextRide, setPreserveLoadedRouteForNextRide]);

  // One-time camera lock for joined rides: ensure initial Follow Me zoom/pitch is applied
  // after route geometry is loaded (prevents needing to tap Follow Me again).
  useEffect(() => {
    const rideId = activeRide?.rideId;
    if (!rideId) {
      initialFollowCameraRideRef.current = null;
      return;
    }
    if (!followUser || !userLocation) return;
    if (!isMapReady) return;
    if (!routeCoords || routeCoords.length < 2) return;
    if (initialFollowCameraRideRef.current === rideId) return;

    initialFollowCameraRideRef.current = rideId;
    skipNextFollowTickRef.current = true;
    skipNextRegionChangeRef.current = true;
    skipRegionChangeUntilRef.current = Date.now() + 2500;
    preferredFollowZoomRef.current = FOLLOW_ZOOM;
    setTomTomFollowZoom(FOLLOW_ZOOM);

    recenterOnUser({
      zoom: FOLLOW_ZOOM,
      pitch: 35,
      followMode: true,
      preserveZoom: false,
      heading: Number.isFinite(lastFollowHeadingRef.current) ? lastFollowHeadingRef.current : null,
    }).catch((error) => {
      console.warn('[ACTIVE_RIDE] initial camera lock error:', error);
    });

    const retryDelaysMs = [300, 900, 1700];
    const retryTimerIds = retryDelaysMs.map((delayMs) =>
      setTimeout(() => {
        if (activeRideRef.current?.rideId !== rideId) return;
        if (!followUser || !mapReadyRef.current) return;
        if (!routeCoords || routeCoords.length < 2) return;

        preferredFollowZoomRef.current = FOLLOW_ZOOM;
        setTomTomFollowZoom(FOLLOW_ZOOM);
        recenterOnUser({
          zoom: FOLLOW_ZOOM,
          pitch: 35,
          followMode: true,
          preserveZoom: false,
          heading: Number.isFinite(lastFollowHeadingRef.current) ? lastFollowHeadingRef.current : null,
        }).catch((error) => {
          console.warn('[ACTIVE_RIDE] initial camera retry error:', error);
        });
      }, delayMs)
    );

    return () => {
      retryTimerIds.forEach((timerId) => clearTimeout(timerId));
    };
  }, [activeRide?.rideId, followUser, userLocation, routeCoords.length, routeSteps.length, isMapReady]);

  // Load the shared route polyline when joining a ride
  // This is separate from the above effect because we need to load the route first,
  // then the above effect will rebuild if needed
  useEffect(() => {
    if (!activeRide?.rideId) {
      return;
    }

    // Only load if we don't already have a route loaded
    // (avoid reloading unnecessarily)
    if (routeDestination && routeCoords.length > 0) {
      console.log('[ACTIVE_RIDE_POLYLINE] Route already loaded, skipping reload');
      return;
    }

    console.log('[ACTIVE_RIDE_POLYLINE] Loading shared route polyline:', activeRide.rideId);
    loadSavedRouteById(activeRide.rideId);
  }, [activeRide?.rideId, routeDestination, routeCoords.length]);

  const canSaveRoute = 
    capabilities.canSaveRoutes &&
    routeMeta &&
    (routeDestination || waypoints.length > 0);
  const [lastEncodedPolyline, setLastEncodedPolyline] = useState(null);

  const [showSaveRouteModal, setShowSaveRouteModal] = useState(false);
  const [saveRouteName, setSaveRouteName] = useState("");
  const [showRideInviteModal, setShowRideInviteModal] = useState(false);
  const [rideInviteSearch, setRideInviteSearch] = useState("");
  const [rideInviteGroupId, setRideInviteGroupId] = useState(null);
  const [rideInviteRecipientMode, setRideInviteRecipientMode] = useState("group");
  const [rideInviteRecipientId, setRideInviteRecipientId] = useState(null);
  const [rideInviteStartTime, setRideInviteStartTime] = useState("");
  const [rideInviteRouteName, setRideInviteRouteName] = useState("");
  const [sendingRideInvite, setSendingRideInvite] = useState(false);
  const { members: rideInviteMembers, loading: rideInviteMembersLoading } = useGroupMembers(rideInviteGroupId);
  const [currentLoadedRouteId, setCurrentLoadedRouteId] = useState(null);

  const [showSaveRideModal, setShowSaveRideModal] = useState(false);
  const [saveRideName, setSaveRideName] = useState("");
  const [pendingRidePolyline, setPendingRidePolyline] = useState(null);
  const [viewedRideId, setViewedRideId] = useState(null); // Track if viewing a saved ride
  const [savingRide, setSavingRide] = useState(false); // Track if saving is in progress

  const {
    pendingSavedRouteId,
    setPendingSavedRouteId,
    enableFollowMeAfterLoad,
    setEnableFollowMeAfterLoad,
    preserveLoadedRouteForNextRide,
    setPreserveLoadedRouteForNextRide,
  } = useContext(WaypointsContext);
  const mapReadyRef = useRef(false);
  const pendingFitRef = useRef(null);
  const activeRideOnFocusRef = useRef(null); // Track active ride state when screen is focused
  const activeRideRef = useRef(null);
  const endRideRef = useRef(null);
  const markerPressedRef = useRef(false); // Track if a marker was just pressed
  const lastMovementHeadingRef = useRef(null);
  const lastMovementLocationRef = useRef(null);
  
  // Dead reckoning: estimate position based on heading when GPS is poor
  const lastGoodGPSRef = useRef(null); // Last accurate GPS reading
  const lastGPSTimeRef = useRef(null); // Time of last GPS update
  const estimatedSpeedRef = useRef(0); // Estimated speed in m/s (from recent updates)
  const positionSmoothingRef = useRef(null); // Smoothed position for Kalman-like filtering
  const lastRouteBuildLocationRef = useRef(null); // Track location used for last route build to avoid excessive rebuilds
  const lastAppliedRouteOriginRef = useRef(null);
  const lastRouteTypeRef = useRef(null); // Track the route type used for last route build to rebuild when it changes
  const lastRouteTelemetryRef = useRef({ signature: null, trackedAt: 0 });
  const lastRoutePreferencesRef = useRef(null);
  const lastWaypoints = useRef([]); // Track waypoints from last route build to rebuild when they change
  const lastManualStartPointRef = useRef(null); // Track manual start point to detect Follow Me transitions
  const lastExplicitBuildRef = useRef({ waypointsId: null, destinationId: null }); // Track last explicit build to prevent duplicate rebuilds
  const speedLimitDisplayRef = useRef({ current: null, pending: null, pendingSince: 0 });
  const speedLimitProgressRef = useRef(0);
  const MIN_ROUTE_REBUILD_DISTANCE_METERS = 10; // Only rebuild routes if user moves more than 10 meters
  const effectiveUnitsPreference = auth?.profile?.unitsPreference || localUnitsPreference || "imperial";
  const distanceUnits = effectiveUnitsPreference === "metric" ? "metric" : "imperial";
  sdkDistanceUnitsRef.current = distanceUnits;
  const speedBias = distanceUnits === "metric" ? 3 : 2;
  const minDisplaySpeed = distanceUnits === "metric" ? 8 : 5;
  const speedUnitLabel = distanceUnits === "metric" ? "km/h" : "mph";
  const minStationarySpeedMps = 0.5;

  const currentSpeedMph = useMemo(() => {
    const gpsSpeed = Number(userLocation?.speed);
    const hasGpsSpeed = Number.isFinite(gpsSpeed) && gpsSpeed >= 0;
    const rawSpeedMps = hasGpsSpeed ? gpsSpeed : estimatedSpeedRef.current;

    if (!Number.isFinite(rawSpeedMps)) {
      return null;
    }

    if (rawSpeedMps <= minStationarySpeedMps) {
      return null;
    }

    const baseSpeed = distanceUnits === "metric"
      ? metersPerSecondToKph(rawSpeedMps)
      : metersPerSecondToMph(rawSpeedMps);

    if (!Number.isFinite(baseSpeed) || baseSpeed <= minDisplaySpeed) {
      return null;
    }

    return baseSpeed + speedBias;
  }, [userLocation?.speed, userLocation?.latitude, userLocation?.longitude, distanceUnits, speedBias, minDisplaySpeed]);

  const speedLimitDebug = useMemo(() => {
    const speedLimits = routeMeta?.speedLimits;
    const speedLimitPolyline = Array.isArray(lastEncodedPolyline) && lastEncodedPolyline.length > 1
      ? lastEncodedPolyline
      : routeCoords;

    if (!Array.isArray(speedLimits) || speedLimits.length === 0 || !userLocation || !speedLimitPolyline || speedLimitPolyline.length < 2) {
      return { status: "no-data" };
    }

    const snapped = projectPointToPolylineDetailed(
      userLocation,
      speedLimitPolyline,
      100,
      speedLimitProgressRef.current || 0
    );
    if (!snapped) {
      return { status: "no-snap" };
    }

    const routeProgressMeters = Number(snapped.progressMeters);
    const segmentIndex = Number.isFinite(snapped.segmentIndex) ? snapped.segmentIndex : null;
    if (Number.isFinite(routeProgressMeters)) {
      speedLimitProgressRef.current = Math.max(speedLimitProgressRef.current || 0, routeProgressMeters);
    }

    let activeSection = null;
    let activeIndex = -1;
    let matchedBy = null;

    if (Number.isFinite(routeProgressMeters)) {
      for (let i = 0; i < speedLimits.length; i += 1) {
        const section = speedLimits[i];
        if (Number.isFinite(section.startProgressMeters) && Number.isFinite(section.endProgressMeters)) {
          if (routeProgressMeters >= section.startProgressMeters - 15 && routeProgressMeters <= section.endProgressMeters + 15) {
            activeSection = section;
            activeIndex = i;
            matchedBy = "progress";
            break;
          }
        }
      }
    }

    if (!activeSection && Number.isFinite(segmentIndex)) {
      for (let i = 0; i < speedLimits.length; i += 1) {
        const section = speedLimits[i];
        if (Number.isFinite(section.startPointIndex) && Number.isFinite(section.endPointIndex)) {
          if (segmentIndex >= section.startPointIndex && segmentIndex <= section.endPointIndex) {
            activeSection = section;
            activeIndex = i;
            matchedBy = "index";
            break;
          }
        }
      }
    }

    if (!activeSection && Number.isFinite(routeProgressMeters)) {
      for (let i = 0; i < speedLimits.length; i += 1) {
        const section = speedLimits[i];
        if (Number.isFinite(section.endProgressMeters) && routeProgressMeters <= section.endProgressMeters + 15) {
          activeSection = section;
          activeIndex = i;
          matchedBy = "next";
          break;
        }
      }
    }

    if (!activeSection && Number.isFinite(segmentIndex)) {
      for (let i = 0; i < speedLimits.length; i += 1) {
        const section = speedLimits[i];
        if (Number.isFinite(section.endPointIndex) && segmentIndex <= section.endPointIndex) {
          activeSection = section;
          activeIndex = i;
          matchedBy = "next-index";
          break;
        }
      }
    }

    if (!activeSection && speedLimits.length > 0) {
      activeSection = speedLimits[speedLimits.length - 1];
      activeIndex = speedLimits.length - 1;
      matchedBy = "last";
    }

    const speedLimitValue = activeSection
      ? (distanceUnits === "metric" ? activeSection.speedLimitKmh : kmhToMph(activeSection.speedLimitKmh))
      : null;

    return {
      status: "ok",
      totalSections: speedLimits.length,
      routeProgressMeters: Number.isFinite(routeProgressMeters) ? Math.round(routeProgressMeters) : null,
      segmentIndex,
      matchedBy,
      activeIndex,
      section: activeSection
        ? {
            speedLimitKmh: activeSection.speedLimitKmh,
            startProgressMeters: activeSection.startProgressMeters,
            endProgressMeters: activeSection.endProgressMeters,
            startPointIndex: activeSection.startPointIndex,
            endPointIndex: activeSection.endPointIndex,
          }
        : null,
      speedLimitValue,
    };
  }, [userLocation?.latitude, userLocation?.longitude, routeCoords, routeMeta?.speedLimits, lastEncodedPolyline, distanceUnits]);

  const rawSpeedLimitMph = useMemo(() => {
    const value = speedLimitDebug?.speedLimitValue;
    return Number.isFinite(value) ? value : null;
  }, [speedLimitDebug]);

  const [currentSpeedLimitMph, setCurrentSpeedLimitMph] = useState(null);
  const [showSpeedLimitDebug, setShowSpeedLimitDebug] = useState(false);

  useEffect(() => {
    const state = speedLimitDisplayRef.current;
    const candidate = Number.isFinite(rawSpeedLimitMph) ? Math.round(rawSpeedLimitMph) : null;

    if (candidate == null) {
      if (!routeMeta?.speedLimits?.length) {
        state.current = null;
        state.pending = null;
        state.pendingSince = 0;
        setCurrentSpeedLimitMph(null);
      }
      return;
    }

    const now = Date.now();

    if (state.current == null) {
      state.current = candidate;
      state.pending = null;
      state.pendingSince = now;
      setCurrentSpeedLimitMph(candidate);
      return;
    }

    if (candidate === state.current) {
      state.pending = null;
      state.pendingSince = now;
      if (currentSpeedLimitMph !== candidate) {
        setCurrentSpeedLimitMph(candidate);
      }
      return;
    }

    const delta = Math.abs(candidate - state.current);
    if (delta >= 5) {
      state.current = candidate;
      state.pending = null;
      state.pendingSince = now;
      setCurrentSpeedLimitMph(candidate);
      return;
    }

    if (candidate !== state.pending) {
      state.pending = candidate;
      state.pendingSince = now;
      return;
    }

    if (now - state.pendingSince >= 500) {
      state.current = candidate;
      state.pending = null;
      state.pendingSince = now;
      setCurrentSpeedLimitMph(candidate);
    }
  }, [rawSpeedLimitMph, routeMeta?.speedLimits, currentSpeedLimitMph]);

  const isSpeeding = Number.isFinite(currentSpeedLimitMph)
    && currentSpeedLimitMph > 0
    && Number.isFinite(currentSpeedMph)
    && currentSpeedMph > currentSpeedLimitMph + 2;

  const displayWaypoints = useMemo(() => {
    if (!routeDestination) return waypoints;
    return [
      ...waypoints,
      {
        ...routeDestination,
        isTerminal: true,
      },
    ];
  }, [waypoints, routeDestination]);

  // Network status monitoring
  const networkStatus = useNetworkStatus();
  const [isOfflineMode, setIsOfflineMode] = useState(false);
  const offlineToastShownRef = useRef(false);

  useEffect(() => {
    // Update offline mode based on network status
    setIsOfflineMode(!networkStatus.isOnline);
    if (!networkStatus.isOnline) {
      // Show toast once when going offline
      if (!offlineToastShownRef.current) {
        showPlatformToast('You are offline - using cached routes', 'LONG');
        offlineToastShownRef.current = true;
      }
    } else {
      // Reset flag when coming back online
      offlineToastShownRef.current = false;
    }
  }, [networkStatus.isOnline]);

  const navButtonBottom = insets.bottom + TAB_BAR_HEIGHT + FLOATING_MARGIN;
  const saveButtonBottom = navButtonBottom + SAVE_BUTTON_GAP;
  const followControlsBottom = navButtonBottom;
  const [pendingMapPoint, setPendingMapPoint] = useState(null);
  const [showAddPointMenu, setShowAddPointMenu] = useState(false);
  const [showMarkerMenu, setShowMarkerMenu] = useState(false);
  const [pendingMarker, setPendingMarker] = useState(null);
  const [manualStartPoint, setManualStartPoint] = useState(null);
  const [showRefreshRouteMenu, setShowRefreshRouteMenu] = useState(false);
  const [showRouteTypeSelector, setShowRouteTypeSelector] = useState(false);
  const hasRouteIntent = routeDestination || waypoints.length > 0;
  const hasUnvisitedWaypoint = waypoints.some((_, idx) => !visitedWaypointIndices.includes(idx));

  const closeAddPointMenu = () => {
    setShowAddPointMenu(false);
    setPendingMapPoint(null);
  };

  const closeMarkerMenu = () => {
    setShowMarkerMenu(false);
    setPendingMarker(null);
  };

  const closeRefreshRouteMenu = () => {
    setShowRefreshRouteMenu(false);
  };

  function getUnvisitedWaypointEntries() {
    return waypoints
      .map((waypoint, index) => ({ waypoint, index }))
      .filter(({ index }) => !visitedWaypointIndices.includes(index));
  }

  function resolveActiveRerouteHeading(originCoord = null) {
    const candidateList = [
      originCoord?.heading,
      originCoord?.bearing,
      userLocation?.heading,
      userLocation?.bearing,
      lastMovementHeadingRef.current,
      lastFollowHeadingRef.current,
    ];

    for (const candidate of candidateList) {
      if (Number.isFinite(candidate) && candidate !== -1) {
        return candidate;
      }
    }

    const projectedOrigin = normalizeCoord(originCoord || userLocation);
    if (projectedOrigin && Array.isArray(routeCoords) && routeCoords.length > 1) {
      const projection = projectPointToPolylineDetailed(
        projectedOrigin,
        routeCoords,
        300,
        stepProgressRef.current.lastProgressMeters || 0
      );

      const segmentIndex = projection?.segmentIndex;
      if (Number.isInteger(segmentIndex) && segmentIndex >= 0 && segmentIndex < routeCoords.length - 1) {
        const segStart = routeCoords[segmentIndex];
        const segEnd = routeCoords[segmentIndex + 1];
        const routeHeading = calculateBearing(segStart, segEnd);
        if (Number.isFinite(routeHeading)) {
          return routeHeading;
        }
      }
    }

    return null;
  }

  async function rerouteFromCurrentLocation({
    originOverride = null,
    skipNextWaypoint = false,
    markSkippedVisited = false,
    source = 'manual',
  } = {}) {
    const origin = normalizeCoord(originOverride || userLocation);
    if (!origin || (!routeDestination && waypoints.length === 0)) {
      console.warn(`[REROUTE] (${source}) Missing origin or route intent`);
      return false;
    }

    const activeHeading = resolveActiveRerouteHeading(origin);
    const isWaypointBehindHeading = (from, waypoint, heading) => {
      if (!Number.isFinite(heading) || !waypoint) return false;

      const normalizedWaypoint = normalizeCoord(waypoint);
      if (!normalizedWaypoint) return false;

      const distance = distanceBetweenMeters(from, normalizedWaypoint);
      if (!Number.isFinite(distance) || distance > AUTO_REROUTE_BEHIND_MAX_DISTANCE_METERS) {
        return false;
      }

      const bearingToWaypoint = calculateBearing(from, normalizedWaypoint);
      if (!Number.isFinite(bearingToWaypoint)) return false;

      let delta = Math.abs(heading - bearingToWaypoint);
      if (delta > 180) delta = 360 - delta;
      return delta >= AUTO_REROUTE_BEHIND_ANGLE_DEGREES;
    };

    const unvisitedEntries = getUnvisitedWaypointEntries();
    let remainingEntries = unvisitedEntries;
    let skippedEntry = null;

    if (skipNextWaypoint) {
      if (remainingEntries.length === 0) {
        setPostbox({
          type: 'info',
          title: 'No waypoint to skip',
          message: 'All waypoints are already complete.',
        });
        return false;
      }

      skippedEntry = remainingEntries[0];
      remainingEntries = remainingEntries.slice(1);

      if (markSkippedVisited) {
        markWaypointVisited(skippedEntry.index);
      }
    }

    // Auto-reroutes should prefer continuing forward. If the next waypoint is
    // clearly behind the current heading, mark it visited and route to the next
    // meaningful target instead of forcing a turn-back.
    if (source === 'auto-offroute' && Number.isFinite(activeHeading) && remainingEntries.length > 0) {
      while (remainingEntries.length > 0) {
        const nextEntry = remainingEntries[0];
        const canSkip = routeDestination
          ? true
          : remainingEntries.length > 1;

        if (!canSkip) break;
        if (isSavedRouteStart(nextEntry.waypoint) || isRoundTripWaypoint(nextEntry.waypoint) ||
          (nextEntry.index === 0 && manualStartPoint && isSameRoutePoint(nextEntry.waypoint, manualStartPoint))) break;
        if (!isWaypointBehindHeading(origin, nextEntry.waypoint, activeHeading)) break;

        markWaypointVisited(nextEntry.index);
        remainingEntries = remainingEntries.slice(1);
        console.log(`[REROUTE] (${source}) Auto-skipped behind waypoint ${nextEntry.index}: ${nextEntry.waypoint?.title || 'untitled waypoint'}`);
        trackUsageEventSafe('route', 'auto_reroute_skipped_behind_waypoint', {
          cooldownMs: 1000,
          meta: { waypointIndex: nextEntry.index },
        });
      }
    }

    let rerouteDestination = routeDestination || null;
    let rerouteWaypoints = remainingEntries.map(({ waypoint }) => waypoint);

    // If there is no explicit destination, use the last remaining waypoint as destination.
    if (!rerouteDestination && rerouteWaypoints.length > 0) {
      rerouteDestination = rerouteWaypoints[rerouteWaypoints.length - 1];
      rerouteWaypoints = rerouteWaypoints.slice(0, -1);
    }

    if (!rerouteDestination) {
      console.warn(`[REROUTE] (${source}) No reroute destination available`);
      return false;
    }

    if (skippedEntry) {
      console.log(`[REROUTE] (${source}) Skipped waypoint ${skippedEntry.index}: ${skippedEntry.waypoint?.title || 'untitled waypoint'}`);
      setPostbox({
        type: 'info',
        title: 'Waypoint skipped',
        message: `Skipping ${skippedEntry.waypoint?.title || 'next waypoint'} and rerouting.`,
      });
    }

    console.log(`[REROUTE] (${source}) Destination: ${rerouteDestination?.title || 'destination'}, waypoints: ${rerouteWaypoints.length}`);

    const requestId = ++routeRequestId.current;
    const rerouteOrigin =
      source === 'auto-offroute' && Number.isFinite(activeHeading)
        ? (offsetCoordinateByHeadingMeters(origin, activeHeading, AUTO_REROUTE_FORWARD_ORIGIN_BIAS_METERS) || origin)
        : origin;

    const success = await mapRoute({
      origin: rerouteOrigin,
      waypoints: rerouteWaypoints,
      destination: rerouteDestination,
      travelMode: userTravelMode,
      routeType: userRouteType,
      avoidMotorways,
      requestId,
      skipFitToView: true,
      vehicleHeading: activeHeading,
    });

    if (!success) {
      console.warn(`[REROUTE] (${source}) mapRoute returned false`);
    }

    return success;
  }

  // Explicit handlers that UI components can call (not via dependency effects)
  const onVehicleTypeSelected = useCallback(() => {
    handleVehicleTypeChange();
  }, [handleVehicleTypeChange]);

  const onRouteTypeSelected = useCallback(() => {
    handleRouteTypeChange();
  }, [handleRouteTypeChange]);

  const handleRefreshRouteToNextWaypoint = async () => {
    closeRefreshRouteMenu();
    await rerouteFromCurrentLocation({ source: 'manual-refresh' });
  };

  const handleSkipNextWaypoint = async () => {
    closeRefreshRouteMenu();
    await rerouteFromCurrentLocation({
      skipNextWaypoint: true,
      markSkippedVisited: true,
      source: 'manual-skip',
    });
  };

  function isSameRoutePoint(a, b, toleranceMeters = 20) {
    const pointA = normalizeCoord(a);
    const pointB = normalizeCoord(b);
    if (!pointA || !pointB) return false;
    return distanceBetweenMeters(pointA, pointB) <= toleranceMeters;
  }

  /**
   * UNIFIED ROUTE STRUCTURE LOGIC
   * 
   * Determines where a new place goes in the route.
   * Returns { start, waypoints, destination, action }
   */
  function determineRouteAction(newPlace, currentState = {}) {
    const {
      currentStart = manualStartPoint,
      currentWaypoints = waypoints,
      currentDestination = routeDestination,
      currentUserLocation = userLocation,
      isExplicitStart = false,
      isExplicitDestination = false,
    } = currentState;

    console.log(`[determineRouteAction] Input:`);
    console.log(`  newPlace: ${newPlace.title || 'unnamed'}`);
    console.log(`  currentWaypoints: ${currentWaypoints.length}`, currentWaypoints.map((w, i) => `[${i}]${w.title}`).join(' '));
    console.log(`  currentDestination: ${currentDestination?.title || 'none'}`);
    console.log(`  isExplicitStart: ${isExplicitStart}, isExplicitDestination: ${isExplicitDestination}`);

    // Rule 1: If user explicitly sets a start point, promote it to waypoint[0]
    if (isExplicitStart) {
      const filteredWaypoints = currentWaypoints.filter((wp) => {
        if (isSameRoutePoint(wp, newPlace)) return false;
        if (currentStart && isSameRoutePoint(wp, currentStart)) return false;
        return true;
      });

      const result = {
        start: newPlace,
        waypoints: [newPlace, ...filteredWaypoints],
        destination: currentDestination,
        action: 'set-start',
      };
      console.log(`[determineRouteAction] Result: set-start`, result);
      return result;
    }

    // Rule 2: If user explicitly sets a destination (and one already exists)
    // promote old destination to waypoint and use new as destination
    if (isExplicitDestination) {
      let newWaypoints = currentWaypoints;
      if (currentDestination) {
        console.log(`[determineRouteAction] Promoting existing destination to waypoint: ${currentDestination.title}`);
        newWaypoints = [...currentWaypoints, currentDestination];
      }
      const result = {
        start: currentStart || currentUserLocation,
        waypoints: newWaypoints,
        destination: newPlace,
        action: 'set-destination',
      };
      console.log(`[determineRouteAction] Result: set-destination, waypoints: ${newWaypoints.length}`);
      return result;
    }

    // Rule 3: User adding a place via "Add Waypoint" - always a waypoint
    const result = {
      start: currentStart || currentUserLocation,
      waypoints: [...currentWaypoints, newPlace],
      destination: currentDestination,
      action: 'add-waypoint',
    };
    console.log(`[determineRouteAction] Result: add-waypoint, waypoints: ${result.waypoints.length}`, result.waypoints.map((w, i) => `[${i}]${w.title}`).join(' '));
    return result;
  }

  /**
   * Updates UI state to reflect the new route structure
   * (For persistence and display only - actual route building is done separately)
   */
  function updateRouteUIState(structure) {
    try {
      const { start, waypoints: newWaypoints, destination, action } = structure;
      
      console.log(`[updateRouteUIState] Action: ${action}`);
      console.log(`  Current: ${waypoints.length} waypoints, dest=${routeDestination?.title}`);
      console.log(`  New: ${newWaypoints.length} waypoints, dest=${destination?.title}`);

      if (action === 'set-start') {
        console.log('[updateRouteUIState] Setting manual start point');

        for (let idx = waypoints.length - 1; idx >= 0; idx -= 1) {
          if (isSameRoutePoint(waypoints[idx], start) || (manualStartPoint && isSameRoutePoint(waypoints[idx], manualStartPoint))) {
            removeWaypoint(idx);
          }
        }

        addWaypointAtStart({
          lat: start.latitude,
          lng: start.longitude,
          title: start.title || 'Start point',
          source: start.source || 'manual-start',
        });

        setManualStartPoint(start);
      } else if (action === 'add-waypoint') {
        // ONLY add the new waypoint, don't rebuild the entire list
        const newWaypoint = newWaypoints[newWaypoints.length - 1];
        if (newWaypoint) {
          if (!newWaypoint.latitude || !newWaypoint.longitude) {
            console.warn(`[updateRouteUIState] Invalid waypoint coordinates:`, newWaypoint);
            return;
          }
          console.log(`[updateRouteUIState] Adding single waypoint: ${newWaypoint.title} (lat: ${newWaypoint.latitude}, lng: ${newWaypoint.longitude})`);
          addFromPlace({
            latitude: newWaypoint.latitude,
            longitude: newWaypoint.longitude,
            title: newWaypoint.title,
            source: newWaypoint.source || 'structured-route',
          });
        }
      } else if (action === 'set-destination') {
        // If destination existed and was promoted to waypoint, add all promoted waypoints
        // Then set new destination
        const promotedWaypoints = newWaypoints.slice(waypoints.length);
        console.log(`[updateRouteUIState] Promoting ${promotedWaypoints.length} waypoint(s) and setting new destination`);
        
        for (const wp of promotedWaypoints) {
          if (wp && wp.latitude && wp.longitude) {
            console.log(`[updateRouteUIState] Adding promoted waypoint: ${wp.title}`);
            addFromPlace({
              latitude: wp.latitude,
              longitude: wp.longitude,
              title: wp.title,
              source: wp.source || 'promoted-destination',
            });
          }
        }
        
        if (destination) {
          if (!destination.latitude || !destination.longitude) {
            console.warn(`[updateRouteUIState] Invalid destination coordinates:`, destination);
            return;
          }
          console.log(`[updateRouteUIState] Setting destination: ${destination.title} (lat: ${destination.latitude}, lng: ${destination.longitude})`);
          setRouteDestination({
            latitude: destination.latitude,
            longitude: destination.longitude,
            title: destination.title,
          });
        }
      }
    } catch (error) {
      console.error('[updateRouteUIState] Error:', error);
    }
  }

  function applyExplicitStartPoint(startPoint) {
    if (!startPoint?.latitude || !startPoint?.longitude) return;

    const structure = determineRouteAction(startPoint, {
      currentStart: manualStartPoint,
      currentWaypoints: waypoints,
      currentDestination: routeDestination,
      currentUserLocation: userLocation,
      isExplicitStart: true,
      isExplicitDestination: false,
    });

    updateRouteUIState(structure);
    const requestId = ++routeRequestId.current;
    activePlanningRequestRef.current = null;
    setIsGeneratingRoute(false);

    if (!followUser && !activeRide && !structure.destination && structure.waypoints.length <= 1) return;

    buildRoute({
      startOverride: structure.start,
      waypointsOverride: structure.waypoints,
      destinationOverride: structure.destination,
      requestId,
    }).catch((error) => console.warn('[applyExplicitStartPoint] Build error:', error));
  }

  const handleAddWaypoint = () => {
    if (!requireAdvancedRoutingAccess('add waypoints and multi-stop routes')) {
      closeAddPointMenu();
      return;
    }

    setSelectedPlaceId(null);
    isLoadingSavedRouteRef.current = false;
    
    const newPlace = formatPoint(pendingMapPoint);
    
    // Convert from formatPoint's lat/lng to latitude/longitude for determineRouteAction
    const placeWithCamelCase = {
      latitude: newPlace.lat,
      longitude: newPlace.lng,
      title: newPlace.title,
    };
    
    const structure = determineRouteAction(placeWithCamelCase, {
      currentStart: manualStartPoint,
      currentWaypoints: waypoints,
      currentDestination: routeDestination,
      currentUserLocation: userLocation,
      isExplicitStart: false,
      isExplicitDestination: false,
    });

    updateRouteUIState(structure);
    
    // Build with explicit structure to avoid state timing issues
    buildRoute({ 
      waypointsOverride: structure.waypoints,
      destinationOverride: structure.destination,
    }).catch(e => console.warn('[handleAddWaypoint] Build error:', e));
    
    closeAddPointMenu();
  };

  const handleSetStart = () => {
    setSelectedPlaceId(null);

    if (!pendingMapPoint?.latitude || !pendingMapPoint?.longitude) {
      console.error('[handleSetStart] No valid pendingMapPoint');
      closeAddPointMenu();
      return;
    }

    const newPlace = {
      latitude: pendingMapPoint.latitude,
      longitude: pendingMapPoint.longitude,
      title: pendingMapPoint.name || pendingMapPoint.geocodeResult || 'Custom Location',
    };

    applyExplicitStartPoint(newPlace);
    closeAddPointMenu();
  };

  const handleSetDestination = async () => {
    try {
      console.log('[handleSetDestination] Starting');
      setSelectedPlaceId(null);
      isLoadingSavedRouteRef.current = false;

      const routeLimit = await enforceDailyRoutePlanLimit();
      if (!routeLimit) {
        closeAddPointMenu();
        return;
      }

      if (!pendingMapPoint) {
        console.error('[handleSetDestination] No pendingMapPoint');
        return;
      }

      const newPlace = formatPoint(pendingMapPoint);
      console.log('[handleSetDestination] New place (from formatPoint):', newPlace);

      if (!newPlace || !newPlace.lat || !newPlace.lng) {
        console.error('[handleSetDestination] Invalid newPlace from formatPoint:', newPlace);
        return;
      }

      // Convert from formatPoint's lat/lng to latitude/longitude
      const placeWithCamelCase = {
        latitude: newPlace.lat,
        longitude: newPlace.lng,
        title: newPlace.title,
      };

      const structure = determineRouteAction(placeWithCamelCase, {
        currentStart: manualStartPoint,
        currentWaypoints: waypoints,
        currentDestination: routeDestination,
        currentUserLocation: userLocation,
        isExplicitStart: false,
        isExplicitDestination: true,
      });

      console.log('[handleSetDestination] Structure determined:', structure);
      updateRouteUIState(structure);

      // Build with explicit structure to immediately use the new waypoints/destination
      buildRoute({
        waypointsOverride: structure.waypoints,
        destinationOverride: structure.destination,
      }).catch(e => console.warn('[handleSetDestination] Build error:', e));

      closeAddPointMenu();
    } catch (error) {
      console.error('[handleSetDestination] Error:', error);
      showPlatformToast(`Error setting destination: ${error.message}`, 'LONG');
      closeAddPointMenu();
    }
  };

// state

  function clearNavigationIntent() {
    console.log('[clearNavigationIntent] Called - clear all');
    clearRoute();
  }

  useEffect(() => {
    if ((!followUser && !activeRide) || !manualStartPoint) return;
    if (waypoints.length > 0 && isSameRoutePoint(waypoints[0], manualStartPoint)) return;

    for (let idx = waypoints.length - 1; idx >= 0; idx -= 1) {
      if (isSameRoutePoint(waypoints[idx], manualStartPoint)) {
        removeWaypoint(idx);
      }
    }

    addWaypointAtStart({
      lat: manualStartPoint.latitude,
      lng: manualStartPoint.longitude,
      title: manualStartPoint.title || 'Start point',
      source: manualStartPoint.source || 'manual-start',
    });
  }, [followUser, activeRide, manualStartPoint, waypoints, removeWaypoint, addWaypointAtStart]);

  useFocusEffect(
    useCallback(() => {
      setMapKey((k) => k + 1);
    }, [])
  );

  useFocusEffect(
    useCallback(() => {
      let isActive = true;
      AsyncStorage.getItem(UNITS_PREFERENCE_KEY)
        .then((value) => {
          if (isActive && value) {
            setLocalUnitsPreference(value);
          }
        })
        .catch(() => {});
      return () => {
        isActive = false;
      };
    }, [])
  );

  // Keep active ride sharing when leaving the map or backgrounding the app.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextAppState) => {
      if (nextAppState === 'active') {
        AsyncStorage.getItem(UNITS_PREFERENCE_KEY)
          .then((value) => {
            if (value) {
              setLocalUnitsPreference(value);
            }
          })
          .catch(() => {});
      }
    });

    return () => {
      subscription.remove();
    };
  }, []);
  async function handleSaveRoute(routeName) {
    if (!routeCoords.length || !user) return;
    if (!capabilities.canSaveRoutes) {
      setPostbox({ type: "info", message: "Your account cannot save routes." });
      return;
    }
    if (!user) {
      setPostbox({
        type: "info",
        message: "You need to be logged in to save routes.",
      });
      return;
    }

    const destination = getFinalDestination();

    // If no name provided and a route is currently loaded, update it
    // If name provided or no loaded route, create a new one
    const isUpdating = !routeName && currentLoadedRouteId;

    await saveRoute({
      user,
      capabilities,
      visibility: "private", // change later via UI
      name: routeName || undefined,
      routeId: isUpdating ? currentLoadedRouteId : undefined,
      origin: manualStartPoint ? {
        lat: manualStartPoint.latitude,
        lng: manualStartPoint.longitude,
      } : {
        lat: userLocation.latitude,
        lng: userLocation.longitude,
      },
      destination: destination
        ? {
            lat: destination.latitude ?? destination.lat,
            lng: destination.longitude ?? destination.lng,
            title: destination.title ?? null,
            placeId: destination.id ?? null,
          }
        : null,
      waypoints: waypoints.map(wp => ({
        lat: wp.latitude ?? wp.lat,
        lng: wp.longitude ?? wp.lng,
        title: wp.title ?? null,
        source: wp.source ?? "manual",
      })),
      routeMeta,
      polyline: lastEncodedPolyline || routeCoords,
      routingPreferences: {
        theme: currentTheme,
        travelMode: userTravelMode,
        routeType: userRouteType,
        customHilliness,
        customWindingness,
        avoidOptions,
      },
      // Debug: Save TomTom steps, guidance, and rawRoute for analysis
      tomtomSteps: routeSteps,
      tomtomGuidance: (routeSteps && routeSteps.length > 0 && routeSteps[0].instruction) ? undefined : undefined, // Placeholder, see below
      tomtomRawRoute: undefined, // Placeholder, see below
    });

    // Note: tomtomGuidance and tomtomRawRoute are not available in state by default.
    // If you want to save them, you need to expose them in state when building the route.
    // For now, only tomtomSteps (routeSteps) is saved. To save more, update mapRoute/buildRoute to store guidance/rawRoute in state.
    
    setPostbox({
      type: "success",
      message: isUpdating ? "Route updated successfully." : "Route saved successfully.",
    });
    setShowSaveRouteModal(false);
    setSaveRouteName("");

  }

  function openRideInviteModal() {
    if (!user?.uid || routeCoords.length < 2 || !routeMeta || !capabilities.canSaveRoutes || !capabilities.canShareRoutes) {
      Alert.alert("Unable to invite", "Save and share ride invitations require a planned route and route-sharing access.");
      return;
    }
    if (activeRide || followUser) {
      Alert.alert("Navigation already active", "End your current ride before sending a new ride invitation.");
      return;
    }
    const proposedStart = new Date(Date.now() + 30 * 60 * 1000);
    setRideInviteSearch("");
    setRideInviteGroupId(null);
    setRideInviteRecipientMode("group");
    setRideInviteRecipientId(null);
    const username = (auth?.profile?.displayName || user.displayName || user.email?.split("@")[0] || "Rider")
      .trim().replace(/\s+/g, "_").replace(/[^A-Za-z0-9_-]/g, "") || "Rider";
    const now = new Date();
    const pad = value => String(value).padStart(2, "0");
    setRideInviteRouteName(`${username}_${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`);
    setRideInviteStartTime(proposedStart.toLocaleString([], {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }));
    setShowRideInviteModal(true);
  }

  async function handleSendRideInvitation() {
    if (sendingRideInvite || !rideInviteGroupId || !user?.uid || routeCoords.length < 2 || !routeMeta) return;
    const eligibleMembers = rideInviteMembers.filter(member => member.uid !== user.uid && member.status !== "left" && member.status !== "kicked");
    const recipientIds = rideInviteRecipientMode === "group"
      ? eligibleMembers.map(member => member.uid)
      : eligibleMembers.filter(member => member.uid === rideInviteRecipientId).map(member => member.uid);
    if (recipientIds.length === 0) {
      Alert.alert("Choose recipients", "Select a group with other active members, or choose a group member.");
      return;
    }
    const routeName = rideInviteRouteName.trim();
    if (!routeName) {
      Alert.alert("Route name required", "Enter a name for this shared route.");
      return;
    }
    const explicitStart = manualStartPoint || (isSavedRouteStart(waypoints[0]) ? waypoints[0] : null);
    const inviteStart = getInviteStart({ explicitStart, position: userLocation, routeCoords, plannedOrigin: lastAppliedRouteOriginRef.current, distanceBetweenMeters });
    if (inviteStart.needsReplan) {
      Alert.alert("Route start changed", "Your location has changed since this route was planned. Replan and check your chosen option before inviting riders.", [
        { text: "Cancel", style: "cancel" },
        { text: "Replan", onPress: () => {
          setShowRideInviteModal(false);
          routeFittedRef.current = false;
          const requestId = ++routeRequestId.current;
          mapRoute({
            origin: userLocation,
            destination: routeDestination,
            waypoints,
            travelMode: userTravelMode,
            routeType: userRouteType,
            avoidMotorways,
            requestId,
          }).catch(error => console.warn('[RideInvite] Unable to replan route:', error?.message || error));
        } },
      ]);
      return;
    }
    if (!inviteStart.start) {
      Alert.alert("Location unavailable", "Your current location is needed to set the shared ride start.");
      return;
    }
    setSendingRideInvite(true);
    let createdRouteId = null;
    try {
      const destination = getFinalDestination();
      const savedRoute = await saveRoute({
        user,
        capabilities,
        visibility: "private",
        name: routeName,
        origin: {
          lat: inviteStart.start.latitude,
          lng: inviteStart.start.longitude,
        },
        destination: destination ? {
          lat: destination.latitude ?? destination.lat,
          lng: destination.longitude ?? destination.lng,
          title: destination.title ?? null,
          placeId: destination.id ?? null,
        } : null,
        waypoints: waypoints.map(point => ({
          lat: point.latitude ?? point.lat,
          lng: point.longitude ?? point.lng,
          title: point.title ?? null,
          source: point.source ?? "manual",
        })),
        routeMeta,
        polyline: lastEncodedPolyline || routeCoords,
        routingPreferences: {
          theme: currentTheme,
          travelMode: userTravelMode,
          routeType: userRouteType,
          customHilliness,
          customWindingness,
          avoidOptions,
        },
        tomtomSteps: routeSteps,
      });
      createdRouteId = savedRoute.id;

      const selectedGroup = rideInviteGroups.find(group => group.id === rideInviteGroupId);
      if (!selectedGroup) throw new Error("Selected group is no longer available");
      await shareRoute({ routeId: createdRouteId, visibility: "group", groupId: rideInviteGroupId, capabilities });
      await activateSharedRoute({ routeId: createdRouteId, userId: user.uid });
      await sendRideInvites({
        routeId: createdRouteId,
        groupId: rideInviteGroupId,
        senderId: user.uid,
        senderName: auth?.profile?.displayName || user.displayName || "A rider",
        routeName,
        distanceMeters: routeMeta.distanceMeters,
        durationSeconds: routeMeta.durationSeconds,
        startTime: rideInviteStartTime.trim() || null,
        routePreview: routeCoords,
        recipients: recipientIds,
      });

      const needsStart = needsRouteStartApproach(inviteStart.start, userLocation, distanceBetweenMeters);
      setPreserveLoadedRouteForNextRide(!needsStart);
      const rideStarted = await startActiveRide(createdRouteId, rideInviteGroupId, routeName);
      if (!rideStarted) {
        setPreserveLoadedRouteForNextRide(false);
        throw new Error("Invitations were sent, but location sharing could not start. Start the ride again from Groups.");
      }
      setCurrentLoadedRouteId(createdRouteId);
      setShowRideInviteModal(false);
      setPostbox({ type: "success", message: `Join Ride invitation sent for ${routeName}. Starting your shared ride.` });
      await activateFollowMe({ reason: "ride-invitation-sent" });
    } catch (error) {
      console.error("[RideInvite] Unable to create shared ride invitation:", error?.message || error);
      if (createdRouteId) {
        setPostbox({ type: "warning", message: `The route was saved (${createdRouteId}), but the invitation could not be completed: ${error?.message || "Please try again."}` });
      } else {
        Alert.alert("Couldn't send ride invitation", error?.message || "Please try again.");
      }
    } finally {
      setSendingRideInvite(false);
    }
  }

function getStepIndexForProgress(steps = [], progressMeters = 0) {
  if (!Array.isArray(steps) || steps.length === 0) return 0;
  let lastValidIndex = 0;

  for (let i = 0; i < steps.length; i++) {
    const stepProgress = steps[i]?.polylineProgress;
    if (typeof stepProgress !== "number") {
      continue;
    }
    lastValidIndex = i;
    if (progressMeters + PROGRESS_TOLERANCE_METERS < stepProgress) {
      return i;
    }
  }

  return lastValidIndex;
}

function getStepCompletionThresholds(step = null) {
  const maneuver = String(step?.nextManeuver || step?.maneuver || '').toUpperCase();
  if (isRoundaboutManeuver(maneuver)) {
    return {
      minProgressPastEnd: ROUNDABOUT_COMPLETION_PROGRESS_METERS,
      minClearanceFromEnd: ROUNDABOUT_COMPLETION_CLEARANCE_METERS,
      minDistanceIncrease: 8,
    };
  }

  return {
    minProgressPastEnd: STEP_COMPLETION_PROGRESS_METERS,
    minClearanceFromEnd: STEP_COMPLETION_CLEARANCE_METERS,
    minDistanceIncrease: 5,
  };
}
  function getFinalDestination() {
    if (routeDestination) return routeDestination;
    if (waypoints.length > 0) return waypoints[waypoints.length - 1];
    const endpoint = routeCoords[routeCoords.length - 1];
    return endpoint ? { ...endpoint, title: "Route destination" } : null;
  }

  async function handleSaveRide(rideName) {
    console.log("[handleSaveRide] Called with name:", rideName);
    console.log("[handleSaveRide] pendingRidePolyline:", pendingRidePolyline ? `array with ${pendingRidePolyline.length} points` : "null");
    console.log("[handleSaveRide] user:", !!user);
    console.log("[handleSaveRide] capabilities.canSaveRoutes:", capabilities?.canSaveRoutes);
    
    if (!pendingRidePolyline) {
      console.warn("[handleSaveRide] No pendingRidePolyline");
      setPostbox({ type: "error", message: "No ride data to save. Please complete a navigation first." });
      return;
    }
    
    if (!Array.isArray(pendingRidePolyline) || pendingRidePolyline.length === 0) {
      console.warn("[handleSaveRide] pendingRidePolyline is empty or not an array");
      setPostbox({ type: "error", message: "Ride polyline is empty. Cannot save." });
      return;
    }
    
    if (!user) {
      console.warn("[handleSaveRide] No user");
      setPostbox({ type: "error", message: "You must be signed in to save rides." });
      return;
    }
    
    if (savingRide) {
      console.warn("[handleSaveRide] Already saving");
      return;
    }
    
    if (!capabilities?.canSaveRoutes) {
      setPostbox({ type: "info", message: "Your account cannot save rides." });
      return;
    }

    setSavingRide(true);
    
    // Close modal immediately so user sees postbox message
    setShowSaveRideModal(false);
    
    // Show "saving" message while processing
    setPostbox({
      type: "info",
      message: "Saving ride...",
    });
    
    try {
      console.log("[handleSaveRide] Starting save process...");
      
      // If viewing a saved ride, save it as a route instead
      if (viewedRideId) {
        console.log("[handleSaveRide] Saving as route (viewedRideId:", viewedRideId, ")");
        // Convert ride polyline to route format and save as route
        const firstPoint = pendingRidePolyline[0];
        const lastPoint = pendingRidePolyline[pendingRidePolyline.length - 1];
        
        await saveRoute({
          user,
          capabilities,
          name: rideName || "Saved Ride",
          origin: {
            latitude: firstPoint.latitude,
            longitude: firstPoint.longitude,
          },
          destination: {
            latitude: lastPoint.latitude,
            longitude: lastPoint.longitude,
            title: rideName || "Destination",
          },
          polyline: pendingRidePolyline,
          routeMeta: {
            distanceMeters: routeDistanceMeters,
            durationSeconds: routeMeta?.durationSeconds,
          },
          waypoints: [], // Rides don't have waypoints, just the polyline
          tomtomSteps: routeSteps,
          tomtomGuidance: undefined,
          tomtomRawRoute: undefined,
        });

        setPostbox({
          type: "success",
          message: "Ride saved as route successfully!",
        });
        setViewedRideId(null);
      } else {
        // Tracking a ride - save it as a ride
        console.log("[handleSaveRide] Saving as ride");
        
        // Extract origin and destination from polyline for marker display
        const rideOrigin = pendingRidePolyline[0];
        const rideDestination = pendingRidePolyline[pendingRidePolyline.length - 1];
        
        const result = await saveRide({
          user,
          capabilities,
          name: rideName || undefined,
          polyline: pendingRidePolyline,
          origin: {
            latitude: rideOrigin.latitude,
            longitude: rideOrigin.longitude,
          },
          destination: {
            latitude: rideDestination.latitude,
            longitude: rideDestination.longitude,
            title: rideName || "Ride End",
          },
          routeMeta: {
            distanceMeters: routeDistanceMeters,
            durationSeconds: routeMeta?.durationSeconds,
          },
          // Don't pass completedAt - let saveRide use serverTimestamp() for consistency
          travelMode: userTravelMode,
          // Save waypoints so they're displayed when viewing the ride
          waypoints: waypoints,
          tomtomSteps: routeSteps,
          tomtomGuidance: undefined,
          tomtomRawRoute: undefined,
        });
        
        console.log("[handleSaveRide] Ride saved successfully with ID:", result.id);

        setPostbox({
          type: "success",
          message: `Ride saved successfully! Distance: ${routeDistanceMeters ? (routeDistanceMeters / 1000).toFixed(1) : '?'} km`,
        });
      }
      
      // Clear modal data after successful save
      setSaveRideName("");
      setPendingRidePolyline(null);
      
    } catch (error) {
      console.error("[handleSaveRide] Error saving ride:", error);
      setPostbox({
        type: "error",
        message: error.message || "Failed to save ride. Please try again.",
      });
    } finally {
      setSavingRide(false);
    }
  }

  /* ------------------------------------------------------------ */
  /* LOAD CR PLACES                                               */
  /* ------------------------------------------------------------ */

  useEffect(() => {
    const unsub = onSnapshot(collection(db, "places"), (snapshot) => {
      incMetric("MapScreen:placesSnapshot");
      incMetric("MapScreen:placesDocs", snapshot.size, 25);
      const places = snapshot.docs.map((doc) => {
        const data = doc.data();
        return {
          id: doc.id,
          source: "cr",
          title: data.name,
          latitude: data.location?.latitude,
          longitude: data.location?.longitude,
          category: data.category || "unknown",
          rating: data.rating,
          ...data,

          // NORMALISED AFTER spread
          suitability: Array.isArray(data.suitability)
            ? data.suitability
            : Object.keys(data.suitability || {}),
          amenities: Array.isArray(data.amenities)
            ? data.amenities
            : Object.keys(data.amenities || {}),
        };
      });

      // Update crPlaces when crPlaces listener changes

      setCrPlaces(places);
      setCrPlacesLoaded(true);
    }, (err) => {
      // Ignore permission errors when user is logging out
      if (err.code !== 'permission-denied') {
        console.error("[MapScreenRN] Error listening to places:", err);
      }
      setCrPlacesLoaded(true);
    });

    return unsub;
  }, [selectedPlaceId]);

  // Load sponsorship data from users to identify sponsored places
  useEffect(() => {
    const unsub = onSnapshot(collection(db, "users"), (snapshot) => {
      const sponsoredIds = new Set();
      const now = Date.now();

      snapshot.docs.forEach((doc) => {
        const userData = doc.data();
        const sponsorship = userData?.sponsorship;
        const linkedPlaceId = userData?.linkedPlaceId;

        // Check if user has active sponsorship
        if (sponsorship?.isActive && linkedPlaceId) {
          const validTo = sponsorship.validTo?.toMillis?.() || sponsorship.validTo;
          // Only include if sponsorship hasn't expired
          if (validTo && validTo > now) {
            sponsoredIds.add(linkedPlaceId);
          }
        }
      });

      setSponsoredPlaceIds(sponsoredIds);
    }, (err) => {
      if (err.code !== 'permission-denied') {
        console.error("[MapScreenRN] Error listening to users:", err);
      }
    });

    return unsub;
  }, []);

  // Monitor newly created places and ensure they
  useEffect(() => {
    if (!newlyCreatedPlace) return;

    const checkNewPlace = async () => {
      try {
        // Small delay to allow Firestore to settle
        await new Promise(resolve => setTimeout(resolve, 500));
        
        const newPlaceInList = crPlaces.find(p => p.id === newlyCreatedPlace.id);
        if (!newPlaceInList) {
          // Force refresh by querying places directly
          const placesSnapshot = await getDocs(collection(db, "places"));
          const refreshedPlaces = placesSnapshot.docs.map((doc) => {
            const data = doc.data();
            return {
              id: doc.id,
              source: "cr",
              title: data.name,
              latitude: data.location?.latitude,
              longitude: data.location?.longitude,
              category: data.category || "unknown",
              rating: data.rating,
              ...data,
              suitability: Array.isArray(data.suitability)
                ? data.suitability
                : Object.keys(data.suitability || {}),
              amenities: Array.isArray(data.amenities)
                ? data.amenities
                : Object.keys(data.amenities || {}),
            };
          });
          setCrPlaces(refreshedPlaces);
        }
      } catch (err) {
        console.error("[MapScreenRN] Error checking new place:", err);
      }
    };

    checkNewPlace();
  }, [newlyCreatedPlace]);

  /* ------------------------------------------------------------ */
  /* USER LOCATION                                                */
  /* ------------------------------------------------------------ */
  async function ensureUserLocation() {
    if (userLocation) return userLocation;

    try {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status !== 'granted') {
        setPostbox({
          type: "warning",
          title: "Location Required",
          message: "Location permission is required to use this feature. Please enable it in your device settings."
        });
        return null;
      }
      const current = await Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.Balanced,
      });
      if (!current?.coords || !Number.isFinite(current.coords.latitude) || !Number.isFinite(current.coords.longitude)) {
        throw new Error('invalid_coords');
      }
      setUserLocation(current.coords);
      return current.coords;
    } catch (e) {
      setPostbox({
        type: "error",
        title: "Location Error",
        message: "Unable to determine your current location. Please check your settings."
      });
      return null;
    }
  }

  const retryLocationBootstrap = useCallback(async () => {
    try {
      const { status } = await Location.getForegroundPermissionsAsync();
      if (status !== 'granted') {
        const requested = await Location.requestForegroundPermissionsAsync();
        if (requested.status !== 'granted') {
          setPostbox({
            type: 'warning',
            title: 'Location Required',
            message: 'Please enable location permission to start navigation.',
          });
          return;
        }
      }

      const current = await Promise.race([
        Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 12000)),
      ]);

      if (current?.coords && Number.isFinite(current.coords.latitude) && Number.isFinite(current.coords.longitude)) {
        setUserLocation(current.coords);
        setLocationWaitExceeded(false);
      }
    } catch (retryErr) {
      console.warn('[MAP] Retry location bootstrap failed:', retryErr?.message || retryErr);
    }
  }, []);

  function clampMapZoom(zoom) {
    const num = Number(zoom);
    if (!Number.isFinite(num)) return FOLLOW_ZOOM;
    const minZoom = Platform.OS === "ios" ? 1 : 0;
    const maxZoom = Platform.OS === "ios" ? 28 : 18;
    return Math.max(minZoom, Math.min(maxZoom, num));
  }

  async function captureCurrentMapZoom(fallback = FOLLOW_ZOOM) {
    try {
      if (mapRef.current?.getCamera) {
        const camera = await mapRef.current.getCamera();
        if (Number.isFinite(camera?.zoom)) {
          const nextZoom = clampMapZoom(camera.zoom);
          preferredFollowZoomRef.current = nextZoom;
          return nextZoom;
        }
      }
    } catch (error) {
      console.warn("[FollowMe] Unable to read current zoom:", error?.message || error);
    }

    return clampMapZoom(preferredFollowZoomRef.current || fallback);
  }

  async function recenterOnUser({ zoom = null, heading = null, pitch = null, followMode = false, preserveZoom = false } = {}) {
    if (useTomTomMap) {
      if (followMode) return;
      const coords = await ensureUserLocation();
      if (!coords) return;
      setTomTomCameraTarget(previous => ({
        latitude: coords.latitude,
        longitude: coords.longitude,
        zoom: zoom ?? RECENTER_ZOOM,
        heading: heading ?? 0,
        pitch: pitch ?? 0,
        requestId: (previous?.requestId || 0) + 1,
      }));
      return;
    }
    if (!mapRef.current) return;

    const coords = await ensureUserLocation();
    if (!coords) return;

    if (Platform.OS === "ios" && followMode && preserveZoom && isAnimatingRef.current) return;
    isAnimatingRef.current = true;

    const hasExplicitHeading = Number.isFinite(heading) && heading !== -1;
    let effectiveHeading = null;
    let headingSource = "none";

    if (followMode) {
      if (hasExplicitHeading) {
        effectiveHeading = heading;
        headingSource = "gps";
      } else if (Number.isFinite(coords?.heading) && coords.heading !== -1) {
        effectiveHeading = coords.heading;
        headingSource = "gps";
      }

      if (!Number.isFinite(effectiveHeading) && Number.isFinite(lastFollowHeadingRef.current)) {
        effectiveHeading = lastFollowHeadingRef.current;
        headingSource = "cache";
      }
    } else {
      // Normal recenter should always return to north-up unless a heading is explicitly provided.
      effectiveHeading = hasExplicitHeading ? heading : 0;
      headingSource = hasExplicitHeading ? "gps" : "north";
    }

    // Simulator and some GPS readings often provide no heading.
    // In Follow Me, derive direction from the current route segment so we can
    // still bias the camera forward and keep the user marker lower on screen.
    if (followMode && !Number.isFinite(effectiveHeading) && Array.isArray(routeCoords) && routeCoords.length > 1) {
      const projection = projectPointToPolylineDetailed(
        coords,
        routeCoords,
        350,
        stepProgressRef.current?.lastProgressMeters || 0
      );

      const segIdx = Number.isInteger(projection?.segmentIndex) ? projection.segmentIndex : -1;
      const segStart = segIdx >= 0 ? routeCoords[segIdx] : null;
      const segEnd = segIdx >= 0 && segIdx + 1 < routeCoords.length ? routeCoords[segIdx + 1] : null;

      if (segStart && segEnd) {
        effectiveHeading = calculateBearing(segStart, segEnd);
        if (Number.isFinite(effectiveHeading)) {
          headingSource = "route";
        }
      }
    }

    if (followMode && !Number.isFinite(effectiveHeading) && Number.isFinite(lastMovementHeadingRef.current)) {
      effectiveHeading = lastMovementHeadingRef.current;
      headingSource = "movement";
    }

    if (followMode && !Number.isFinite(effectiveHeading) && (!routeCoords || routeCoords.length < 2)) {
      effectiveHeading = 0;
      headingSource = "default";
    }

    if (Number.isFinite(effectiveHeading)) {
      lastFollowHeadingRef.current = effectiveHeading;
    }

    // iOS and Android both persist preferred Follow Me zoom.
    let effectiveZoom = null;
    if (preserveZoom && followMode) {
      const preferredZoom = Number(preferredFollowZoomRef.current);
      if (Number.isFinite(preferredZoom)) {
        effectiveZoom = clampMapZoom(preferredZoom);
      }
    } else {
      effectiveZoom = zoom !== null
        ? clampMapZoom(zoom)
        : (followMode ? clampMapZoom(preferredFollowZoomRef.current) : null);
    }

    let zoomDamp = 1;
    if (followMode) {
      const zoomForOffset = Number.isFinite(effectiveZoom)
        ? effectiveZoom
        : Number(preferredFollowZoomRef.current);
      if (Number.isFinite(zoomForOffset)) {
        const zoomDeltaFromFollow = FOLLOW_ZOOM - zoomForOffset;
        // Maintain a stable screen position by scaling offset per zoom step.
        // Each zoom-out step roughly doubles meters-per-pixel, so mirror that.
        const clampedDelta = Math.max(-1.5, Math.min(4.5, zoomDeltaFromFollow));
        zoomDamp = Math.max(0.35, Math.min(22.7, Math.pow(2, clampedDelta)));
      }
    }
    const followOffsetMultiplier = followMode && Number.isFinite(pitch) && pitch > 0 ? 1.35 : 1;
    const aheadMeters = followMode
      ? (isLandscape ? FOLLOW_CENTER_AHEAD_METERS_LANDSCAPE : FOLLOW_CENTER_AHEAD_METERS_PORTRAIT) * followOffsetMultiplier * zoomDamp
      : 0;

    const centerPoint = followMode && Number.isFinite(effectiveHeading)
      ? offsetCoordinateByHeadingMeters(coords, effectiveHeading, aheadMeters)
      : { latitude: coords.latitude, longitude: coords.longitude };
    
    const preserveIosCamera = Platform.OS === "ios" && followMode && preserveZoom;
    // Build camera config with platform-specific zoom handling
    let cameraConfig = {
      center: { latitude: centerPoint.latitude, longitude: centerPoint.longitude },
      ...(Number.isFinite(effectiveHeading) ? { heading: effectiveHeading } : {}),
      ...(!preserveIosCamera && pitch !== null ? { pitch } : {}),
    };

    if (followMode && effectiveZoom !== null) {
      preferredFollowZoomRef.current = effectiveZoom;
    }

    if (!preserveIosCamera && effectiveZoom !== null) {
      if (Platform.OS === "ios") {
        cameraConfig.zoom = effectiveZoom;
        // Convert zoom level to altitude for iOS
        // Lower altitude = closer/more zoomed in
        // zoom 28 ≈ ~100m altitude, zoom 12 ≈ ~5000m altitude
        cameraConfig.altitude = Math.pow(2, 13 - effectiveZoom) * 10;
      } else {
        cameraConfig.zoom = effectiveZoom;
      }
    }
    
    mapRef.current.animateCamera(cameraConfig, { duration: 350 });

    
    // Reset flag after animation completes
    setTimeout(() => { isAnimatingRef.current = false; }, 500);
    // Debounce region change disables for 2 seconds after recenter
    skipRegionChangeUntilRef.current = Date.now() + 2000;
  }

  function handleRecentre() {
    // Always reset to normal zoom and no tilt
    skipNextRegionChangeRef.current = true;
    recenterOnUser({ zoom: RECENTER_ZOOM, pitch: 0, heading: 0 });
  }

  async function adjustFollowZoom(delta) {
    if (!followUser) return;

    try {
      const currentZoom = await captureCurrentMapZoom(preferredFollowZoomRef.current);
      const nextZoom = clampMapZoom(currentZoom + delta);

      if (Math.abs(nextZoom - currentZoom) < 0.01) return;

      skipNextFollowTickRef.current = true;
      skipNextRegionChangeRef.current = true;
      skipRegionChangeUntilRef.current = Date.now() + 2000;
      preferredFollowZoomRef.current = nextZoom;
      setTomTomFollowZoom(nextZoom);
      if (useTomTomMap) {
        resetFollowMeInactivityTimeout();
        return;
      }
      await recenterOnUser({ zoom: nextZoom, pitch: Platform.OS === "ios" ? null : 35, followMode: true });
      resetFollowMeInactivityTimeout();
    } catch (error) {
      console.warn("[FollowMe] Unable to adjust zoom:", error?.message || error);
    }
  }

  function clearFollowMeInactivityTimeout() {
    if (followMeInactivityRef.current) {
      clearTimeout(followMeInactivityRef.current);
      followMeInactivityRef.current = null;
    }
  }

  function resetFollowMeInactivityTimeout() {
    clearFollowMeInactivityTimeout();
    if (followUserStateRef.current) {
      followMeInactivityRef.current = setTimeout(() => {
        setFollowUser(false);
      }, 15 * 60 * 1000); // 15 minutes
    }
  }

  async function activateFollowMe({ reason = "manual" } = {}) {
    if (followActivationInFlightRef.current) {
      return;
    }

    followActivationInFlightRef.current = true;
    try {
      if (!followUserStateRef.current) {
        setFollowUser(true);
        followUserStateRef.current = true;
        trackUsageEventSafe("navigation", "follow_me_started", {
          cooldownMs: 10_000,
          meta: { reason },
        });
      }
      resetFollowMeInactivityTimeout();

      // Let AutoReroute effect handle routing when Follow Me is enabled.
      // We still recenter immediately for consistent UX on join/load paths.
      skipNextFollowTickRef.current = true;
      skipNextRegionChangeRef.current = true;
      skipRegionChangeUntilRef.current = Date.now() + 2000;
      preferredFollowZoomRef.current = FOLLOW_ZOOM;
      setTomTomFollowZoom(FOLLOW_ZOOM);
      await recenterOnUser({ zoom: FOLLOW_ZOOM, pitch: 35, followMode: true });
    } catch (error) {
      console.warn(`[FollowMe] Recenter failed during activation (${reason}):`, error?.message || error);
    } finally {
      followActivationInFlightRef.current = false;
    }
  }

  /* ------------------------------------------------------------ */
  /* FOLLOW MODE                                                  */
  /* ------------------------------------------------------------ */
  async function toggleFollowMe() {
    setSimulateSdkNavigation(false);
    // Turning OFF: clear inactivity timeout and revert camera
    if (followUser) {
      cancelSharedRideApproach();
      followActivationInFlightRef.current = false;
      pendingFollowActivationTimersRef.current.forEach(clearTimeout);
      pendingFollowActivationTimersRef.current = [];
      setFollowUser(false);
      followUserStateRef.current = false;
      clearFollowMeInactivityTimeout();
      const exitZoom = await captureCurrentMapZoom(preferredFollowZoomRef.current);
      // Revert to normal zoom and no tilt
      skipNextRegionChangeRef.current = true;
      skipRegionChangeUntilRef.current = Date.now() + 2000;
      await recenterOnUser({ zoom: exitZoom, pitch: 0, heading: 0 });
      return;
    }

    const navigationWaypoints = withManualNavigationStart(manualStartPoint, waypoints, userLocation, distanceBetweenMeters, visitedWaypointIndices);
    const hasPendingManualStart = manualStartPoint && navigationWaypoints.length > 0 &&
      isSameRoutePoint(navigationWaypoints[0], manualStartPoint) &&
      needsRouteStartApproach(manualStartPoint, userLocation, distanceBetweenMeters);
    if (useTomTomMap && userTravelMode !== 'bike' && userTravelMode !== 'pedestrian' && hasPendingManualStart) {
      if (manualStartPreparationRef.current) return;
      manualStartPreparationRef.current = true;
      try {
        await handleNavigate();
      } finally {
        manualStartPreparationRef.current = false;
      }
      return;
    }

    await activateFollowMe({ reason: "toggle" });
  }

  /* ------------------------------------------------------------ */
  /* ROUTE TO HOME                                                */
  /* ------------------------------------------------------------ */
  async function routeToHome() {
    const homeAddress = auth?.profile?.homeAddress;
    
    if (!homeAddress || !homeAddress.trim()) {
      console.log("[ROUTE_TO_HOME] No home address set");
      await debugLog("ROUTE_TO_HOME", "No home address set");
      setPostbox({
        type: "warning",
        title: "No Home Address",
        message: "Please add your home address in the Profile screen to use this feature."
      });
      return;
    }

    if (!userLocation) {
      console.log("[ROUTE_TO_HOME] No user location");
      await debugLog("ROUTE_TO_HOME", "No user location available");
      setPostbox({
        type: "error",
        title: "No Location",
        message: "Unable to determine your current location."
      });
      return;
    }

    try {
      console.log("[ROUTE_TO_HOME] Geocoding address...");
      await debugLog("ROUTE_TO_HOME", "Geocoding address: " + homeAddress);
      
      // Geocode the home address
      const homeCoords = canUseGooglePlacesApi
        ? await geocodeAddress(homeAddress, { allowExternalLookup: true })
        : null;
      
      if (!homeCoords) {
        console.log("[ROUTE_TO_HOME] Geocoding failed");
        await debugLog("ROUTE_TO_HOME", "Geocoding failed for address", { address: homeAddress });
        setPostbox({
          type: "error",
          title: "Invalid Address",
          message: "Unable to find your home address. Please check it in your Profile settings."
        });
        return;
      }

      // Clear existing waypoints and route
      clearWaypoints();
      setRouteCoords([]);
      setRouteVersion(v => v + 1);  // Ensure old Polyline components unmount
      routeFittedRef.current = false;
      setRouteClearedByUser(false); // Ensure route building is not blocked

      // Set home as destination
      await debugLog("ROUTE_TO_HOME", "Route to home initiated", { lat: homeCoords.lat, lng: homeCoords.lng });
      
      setRouteDestination({
        latitude: homeCoords.lat,
        longitude: homeCoords.lng,
        name: "Home",
      });
      setIsHomeDestination(true);
      
      // Build route BEFORE enabling Follow Me (since Follow Me skips route building)
      const requestId = ++routeRequestId.current;
      console.log("[ROUTE_TO_HOME] Building route before enabling Follow Me, requestId:", requestId);
      
      await mapRoute({
        origin: userLocation,
        waypoints: [],
        destination: {
          latitude: homeCoords.lat,
          longitude: homeCoords.lng,
          name: "Home",
        },
        travelMode: userTravelMode,
        routeType: userRouteType,
        avoidMotorways,
        requestId: requestId,
        skipFitToView: false, // Allow initial fit
      }).catch(error => {
        console.warn('[ROUTE_TO_HOME] mapRoute error:', error);
      });
      
      // Now enable Follow Me mode to guide to home
      skipNextFollowTickRef.current = true;
      skipNextRegionChangeRef.current = true;
      preferredFollowZoomRef.current = FOLLOW_ZOOM;
      setTomTomFollowZoom(FOLLOW_ZOOM);
      await recenterOnUser({ zoom: FOLLOW_ZOOM, followMode: true });
      setFollowUser(true);
      
      await debugLog("ROUTE_TO_HOME", "Follow Me enabled - tracking route home");
    } catch (error) {
      console.error("Error routing to home:", error);
      await debugLog("ROUTE_TO_HOME", "Error: " + error.message, { error });
      setPostbox({
        type: "error",
        title: "Error",
        message: "Failed to create route to home."
      });
    }
  }

  useEffect(() => {
    // Exit early if not in navigation mode (no Follow Me and no active ride)
    if (!isNavigationMode) return;
    if (!userLocation) return;

    if (skipNextFollowTickRef.current) {
      skipNextFollowTickRef.current = false;
      return;
    }

    // Reset inactivity timeout on each location update while in navigation mode
    // This keeps Follow Me on as long as the user is moving
    if (followUser) {
      resetFollowMeInactivityTimeout();
    }

    // Update camera during navigation (Follow Me or active ride)
    // If we have heading, use it for orientation; otherwise just center on location
    if (userLocation.heading !== undefined && userLocation.heading !== -1) {
      recenterOnUser({
        heading: userLocation.heading,
        pitch: 35,
        followMode: true,
        preserveZoom: true,
      });
    } else {
      // Fallback: center on location without heading (for active rides or when heading unavailable)
      recenterOnUser({
        pitch: 0,
        followMode: true,
        preserveZoom: true,
      });
    }
  }, [userLocation, isNavigationMode]);

  // Ensure Follow Me camera offset is re-applied on orientation changes and
  // once route geometry becomes available (prevents delayed/erratic placement).
  useEffect(() => {
    if (!followUser || !userLocation) return;

    const timeoutId = setTimeout(() => {
      recenterOnUser({
        pitch: 35,
        followMode: true,
        heading: Number.isFinite(lastFollowHeadingRef.current) ? lastFollowHeadingRef.current : null,
        preserveZoom: true,
      }).catch((error) => {
        console.warn('[FollowMe] Orientation/route recenter error:', error);
      });
    }, 120);

    return () => clearTimeout(timeoutId);
  }, [followUser, isLandscape, routeCoords.length]);

  // Track progression through steps to detect crossings accurately
  const stepProgressRef = useRef({
    lastStepIdx: 0,
    lastDistToEnd: Infinity,
    lastProgressMeters: 0,
    closestStepEndDistance: Infinity,
  });
  const instructionsSuppressedRef = useRef(false);
  const lastSpokenInstructionRef = useRef({ text: null, timestamp: 0 });
  const lastWaypointSpokenAtRef = useRef(0);
  const speechScheduleRef = useRef({
    currentStepIdx: -1,
    spokenStages: new Set(),
    stepStartedAt: 0,
    initialSpoken: false,
    suppressionStartedAt: null,
  });

  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const subscription = AppState.addEventListener('change', () => {
      Speech.stop();
    });
    return () => subscription.remove();
  }, []);

  // Unified route progress tracking: determine current step based on location projection
  // onto the polyline, then display next junction and track progression
  useEffect(() => {
    if (sdkNavigationEnabled) return;
    if (!isNavigationMode) return;
    if (!userLocation) return;
    if (!routeSteps || routeSteps.length === 0) return;
    if (!routeCoords || routeCoords.length === 0) return;

    // Project current location onto polyline, biased to current progress to avoid
    // snapping to earlier segments when the route crosses a previously-driven road
    const projection = projectPointToPolylineDetailed(
      userLocation, routeCoords, 250,
      stepProgressRef.current.lastProgressMeters || 0
    );
    if (!projection || projection.distanceMeters > NAVIGATION_LOCK_ON_DISTANCE) {
      if (!instructionsSuppressedRef.current) {
        instructionsSuppressedRef.current = true;
        console.log('[Navigation] Waiting to lock onto route before showing instructions', {
          distanceFromRoute: projection?.distanceMeters || null,
        });
      }
      setNextJunctionDistance(null);
      stepProgressRef.current.lastDistToEnd = Infinity;

      let fallbackStepIdx = null;
      let fallbackDistance = Infinity;
      for (let i = 0; i < routeSteps.length; i += 1) {
        const end = routeSteps[i]?.end;
        if (!end || !Number.isFinite(end.latitude) || !Number.isFinite(end.longitude)) continue;
        const dist = distanceBetweenMeters(userLocation, end);
        if (Number.isFinite(dist) && dist < fallbackDistance) {
          fallbackDistance = dist;
          fallbackStepIdx = i;
        }
      }
      if (fallbackStepIdx != null && fallbackStepIdx !== currentStepIndex) {
        setCurrentStepIndex(fallbackStepIdx);
        stepProgressRef.current.lastStepIdx = fallbackStepIdx;
        stepProgressRef.current.closestStepEndDistance = fallbackDistance;
      }
      return; // Skip instruction updates until we are near the route again
    }
    instructionsSuppressedRef.current = false;

    const navigationPosition = projection.point || userLocation;
    const rawProgressMeters = projection.progressMeters || 0;
    const lastProgressMeters = stepProgressRef.current.lastProgressMeters || 0;
    const previousStepIdx = stepProgressRef.current.lastStepIdx || 0;
    let progressForStepMapping = rawProgressMeters;
    let allowStepBacktrack = false;

    const trackedStep = routeSteps[Math.min(previousStepIdx, routeSteps.length - 1)] || null;
    const trackedStepEnd = trackedStep?.end;
    const trackedStepEndDistance =
      trackedStepEnd &&
      Number.isFinite(trackedStepEnd.latitude) &&
      Number.isFinite(trackedStepEnd.longitude)
        ? distanceBetweenMeters(navigationPosition, trackedStepEnd)
        : Infinity;
    const previousClosestStepEndDistance = Number.isFinite(stepProgressRef.current.closestStepEndDistance)
      ? stepProgressRef.current.closestStepEndDistance
      : Infinity;
    const closestStepEndDistance = Number.isFinite(trackedStepEndDistance)
      ? Math.min(previousClosestStepEndDistance, trackedStepEndDistance)
      : previousClosestStepEndDistance;

    if (lastProgressMeters > 0 && rawProgressMeters + PROGRESS_TOLERANCE_METERS < lastProgressMeters) {
      const regressionMeters = lastProgressMeters - rawProgressMeters;
      if (regressionMeters > PROGRESS_BACKTRACK_TOLERANCE_METERS) {
        allowStepBacktrack = true;
        console.log('[Navigation] Allowing backtrack along route', {
          regressionMeters: Math.round(regressionMeters),
        });
      } else {
        progressForStepMapping = lastProgressMeters;
        console.log('[Navigation] Ignoring minor regression near overlapping geometry', {
          raw: Math.round(rawProgressMeters),
          clamped: Math.round(progressForStepMapping),
        });
      }
    }

    let nextStepIdx = getStepIndexForProgress(routeSteps, progressForStepMapping);
    if (!allowStepBacktrack) {
      nextStepIdx = Math.max(nextStepIdx, previousStepIdx);
    }
    const lastInstructionIdx = Math.max(routeSteps.length - 2, 0);
    const isPotentialFinish = nextStepIdx >= routeSteps.length - 1 && routeSteps.length > 1;
    const distToDestination = routeDestination
      ? distanceBetweenMeters(navigationPosition, routeDestination)
      : Infinity;

    if (isPotentialFinish) {
      let hasNearbyJunction = false;
      for (let i = 0; i < routeSteps.length - 1; i++) {
        const step = routeSteps[i];
        if (!step?.end?.latitude) continue;
        if (typeof step.polylineProgress !== 'number') continue;
        if (step.polylineProgress <= progressForStepMapping) continue;
        const distToStep = distanceBetweenMeters(navigationPosition, step.end);
        if (distToStep > 0 && distToStep < 300) {
          hasNearbyJunction = true;
          break;
        }
      }

      const isCloseToDestination = distToDestination <= 12; // require tight lock before Finish

      if (!isCloseToDestination || hasNearbyJunction) {
        nextStepIdx = Math.min(lastInstructionIdx, routeSteps.length - 1);
        if (hasNearbyJunction) {
          console.log('[Navigation] Holding before Finish due to nearby junction');
        } else {
          console.log('[Navigation] Holding before Finish until near destination', {
            distToDestination: Math.round(distToDestination),
          });
        }
      }
    }

    if (!allowStepBacktrack && nextStepIdx > previousStepIdx + 1) {
      nextStepIdx = previousStepIdx + 1;
    }

    if (!allowStepBacktrack && nextStepIdx > previousStepIdx && trackedStep) {
      const currentStepProgress = Number(trackedStep?.polylineProgress);
      const { minProgressPastEnd, minClearanceFromEnd, minDistanceIncrease } = getStepCompletionThresholds(trackedStep);
      const progressPastEnd = Number.isFinite(currentStepProgress)
        ? progressForStepMapping - currentStepProgress
        : Infinity;
      const hasClearedByProgress = progressPastEnd >= minProgressPastEnd;
      const hasMovedAwayFromEnd = Number.isFinite(trackedStepEndDistance)
        ? trackedStepEndDistance >= Math.max(minClearanceFromEnd, closestStepEndDistance + minDistanceIncrease)
        : true;

      if (!(hasClearedByProgress && hasMovedAwayFromEnd)) {
        console.log('[Navigation] Holding current maneuver until cleared', {
          currentStepIndex: previousStepIdx,
          attemptedStepIndex: nextStepIdx,
          progressPastEnd: Math.round(progressPastEnd),
          trackedStepEndDistance: Math.round(trackedStepEndDistance),
          closestStepEndDistance: Math.round(closestStepEndDistance),
        });
        nextStepIdx = previousStepIdx;
      }
    }

    if (nextStepIdx !== currentStepIndex) {
      console.log('[Navigation] Step index updated (progress-based):', {
        from: currentStepIndex,
        to: nextStepIdx,
        progressMeters: Math.round(progressForStepMapping),
      });
      setCurrentStepIndex(nextStepIdx);
    }

    let distToEnd = null;
    if (nextStepIdx < routeSteps.length) {
      const upcomingStep = routeSteps[nextStepIdx];
      const hasEndCoordinates =
        typeof upcomingStep?.end?.latitude === 'number' &&
        typeof upcomingStep?.end?.longitude === 'number' &&
        Number.isFinite(upcomingStep.end.latitude) &&
        Number.isFinite(upcomingStep.end.longitude);

      const straightLineDistance = hasEndCoordinates
        ? distanceBetweenMeters(navigationPosition, upcomingStep.end)
        : null;

      if (typeof upcomingStep?.polylineProgress === 'number') {
        const remainingMeters = Math.max(upcomingStep.polylineProgress - progressForStepMapping, 0);
        if (Number.isFinite(remainingMeters)) {
          distToEnd = remainingMeters;

          if (
            distToEnd <= JUNCTION_DISTANCE_ZERO_FALLBACK_METERS &&
            Number.isFinite(straightLineDistance) &&
            straightLineDistance > JUNCTION_DISTANCE_ZERO_FALLBACK_METERS
          ) {
            distToEnd = straightLineDistance;
          }
        }
      }

      if (!Number.isFinite(distToEnd) && hasEndCoordinates) {
        if (Number.isFinite(straightLineDistance)) {
          distToEnd = straightLineDistance;
        }
      }

      if (!Number.isFinite(distToEnd) && Number.isFinite(distToDestination)) {
        distToEnd = distToDestination;
      }
    }

    if (Number.isFinite(distToEnd)) {
      setNextJunctionDistance(distToEnd);
      stepProgressRef.current.lastDistToEnd = distToEnd;
    } else {
      setNextJunctionDistance(null);
      stepProgressRef.current.lastDistToEnd = Infinity;
    }

    stepProgressRef.current.lastStepIdx = nextStepIdx;
    stepProgressRef.current.lastProgressMeters = progressForStepMapping;
    stepProgressRef.current.closestStepEndDistance = nextStepIdx === previousStepIdx
      ? closestStepEndDistance
      : Infinity;
  }, [sdkNavigationEnabled, userLocation, isNavigationMode, routeSteps, routeCoords, currentStepIndex, routeDestination]);

  useEffect(() => {
    if (!isNavigationMode) {
      sendBleDirectionsFrame({ maneuver: 'IDLE', distance: '--', instruction: 'Not navigating' });
      return;
    }
    if (routeSteps.length === 0) return;
    const plannedStep = routeSteps[currentStepIndex];
    const step = sdkNavigationEnabled && sdkInstruction ? { ...plannedStep, ...sdkInstruction } : plannedStep;
    if (!step) return;
    const maneuver = (step.nextManeuver || 'STRAIGHT').trim().toUpperCase();
    const distance = nextJunctionDistance != null ? formatDistanceForUnit(nextJunctionDistance, distanceUnits) : '--';
    const instruction = getEffectiveInstructionText(step) || step.nextInstruction || step.instruction || 'Continue';
    const roundaboutAngle = isRoundaboutManeuver(maneuver)
      ? getRoundaboutExitAngleDegrees(maneuver, step?.nextRoundaboutExitNumber, step?.nextRoundaboutTurnAngle)
      : null;
    sendBleDirectionsFrame({
      maneuver,
      distance,
      instruction,
      roundaboutAngle,
      roundaboutExitNumber: step?.nextRoundaboutExitNumber,
    });
  }, [sdkNavigationEnabled, sdkInstruction, isNavigationMode, currentStepIndex, nextJunctionDistance, routeSteps, distanceUnits]);

  useEffect(() => {
    if (!isNavigationMode || routeSteps.length === 0) return;
    
    // Log all route steps once when route is loaded
    if (routeSteps.length > 0 && !window.__routeStepsLogged) {
      window.__routeStepsLogged = true;
      console.log('[Navigation] ALL ROUTE STEPS:');
      routeSteps.forEach((step, idx) => {
        console.log(`  [${idx}] Current: ${step.instruction} | Next: ${step.nextInstruction} | Maneuver: ${step.nextManeuver}`);
      });
    }
  }, [isNavigationMode, routeSteps]);

  useEffect(() => {
    if (sdkNavigationEnabled || !isNavigationMode || !isTtsEnabled) return;
    if (!routeSteps || routeSteps.length === 0) return;
    if (currentStepIndex >= routeSteps.length) return;

    const now = Date.now();
    if (lastWaypointSpokenAtRef.current && now - lastWaypointSpokenAtRef.current < 3000) {
      return;
    }

    let schedule = speechScheduleRef.current;
    if (schedule.currentStepIdx !== currentStepIndex) {
      schedule = {
        currentStepIdx: currentStepIndex,
        spokenStages: new Set(),
        stepStartedAt: Date.now(),
        initialSpoken: false,
        suppressionStartedAt: null,
      };
      speechScheduleRef.current = schedule;
      lastKnownDistanceRef.current = null;
    }

    const measuredDistance = Number.isFinite(nextJunctionDistance)
      ? nextJunctionDistance
      : null;
    const prevStepEnd = currentStepIndex > 0 ? routeSteps[currentStepIndex - 1]?.end : null;
    const shouldSuppressTurnCallout =
      prevStepEnd &&
      userLocation &&
      measuredDistance != null &&
      measuredDistance <= POST_TURN_SUPPRESSION_NEXT_LIMIT_METERS;

    if (shouldSuppressTurnCallout) {
      const distFromPrevEnd = distanceBetweenMeters(userLocation, prevStepEnd);
      if (
        typeof distFromPrevEnd === 'number' &&
        distFromPrevEnd <= POST_TURN_SUPPRESSION_METERS
      ) {
        const now = Date.now();
        if (!schedule.suppressionStartedAt) {
          schedule.suppressionStartedAt = now;
        }
        if (now - schedule.suppressionStartedAt < POST_TURN_SUPPRESSION_TIMEOUT_MS) {
          schedule.stepStartedAt = now;
          return;
        }
      }
    }
    schedule.suppressionStartedAt = null;

    const speakInstruction = (overrideText = null) => {
      if (Platform.OS === 'android' && AppState.currentState !== 'active') return false;
      let spokenInstruction = overrideText;
      const currentStep = routeSteps[currentStepIndex];

      if (!spokenInstruction) {
        const effectiveInstruction = getEffectiveInstructionText(currentStep);
        const baseInstruction = effectiveInstruction || currentStep?.nextInstruction || currentStep?.instruction;
        if (!baseInstruction) return false;

        const spokenBaseInstruction = buildSpokenInstructionWithStreet(baseInstruction, currentStep);
        if (!spokenBaseInstruction) return false;

        const distanceForSpeech = nextJunctionDistance ?? lastKnownDistanceRef.current;
        spokenInstruction = buildSpokenInstruction(spokenBaseInstruction, distanceForSpeech, distanceUnits);
        if (!spokenInstruction) return false;
      }

      const currentManeuver = (currentStep?.nextManeuver || currentStep?.maneuver || '').trim().toUpperCase();
      const followingStep = routeSteps[currentStepIndex + 1] || null;
      const followingManeuver = (followingStep?.nextManeuver || followingStep?.maneuver || '').trim().toUpperCase();
      const followingManeuverIsPreviewable =
        followingManeuver.length > 0 &&
        !followingManeuver.includes('ARRIVE');
      const followingGapMeters = getFollowingStepGapMeters(currentStep, followingStep);
      const shouldAddFollowUpClause =
        !currentManeuver.includes('ARRIVE') &&
        followingManeuverIsPreviewable &&
        Number.isFinite(followingGapMeters) &&
        followingGapMeters > 0 &&
        followingGapMeters <= NEXT_JUNCTION_PREVIEW_MAX_GAP_METERS;

      if (shouldAddFollowUpClause) {
        const followingEffectiveInstruction = getEffectiveInstructionText(followingStep);
        const followingBaseInstruction =
          followingEffectiveInstruction ||
          followingStep?.nextInstruction ||
          followingStep?.instruction;
        const followingEnrichedInstruction = buildSpokenInstructionWithStreet(followingBaseInstruction, followingStep);

        if (followingEnrichedInstruction) {
          const loweredFollowingInstruction =
            followingEnrichedInstruction.charAt(0).toLowerCase() +
            followingEnrichedInstruction.slice(1);
          const followUpClause = `and then ${loweredFollowingInstruction}`;
          if (!spokenInstruction.toLowerCase().includes(followUpClause)) {
            spokenInstruction = `${spokenInstruction}, ${followUpClause}`;
          }
        }
      }

      const now = Date.now();
      const { text, timestamp } = lastSpokenInstructionRef.current;
      if (text === spokenInstruction && now - timestamp < SPEECH_REPEAT_WINDOW_MS) {
        return false;
      }

      try {
        Speech.stop();
        Speech.speak(spokenInstruction, {
          language: "en-GB",
          pitch: 1,
          rate: 0.95,
        });
        lastSpokenInstructionRef.current = { text: spokenInstruction, timestamp: now };
        return true;
      } catch (error) {
        console.warn('[TTS] Failed to speak instruction:', error);
        return false;
      }
    };

    const fallbackDistance = Number.isFinite(lastKnownDistanceRef.current)
      ? lastKnownDistanceRef.current
      : null;
    const distanceNow = measuredDistance ?? fallbackDistance ?? null;
    const distToDestination =
      routeDestination && userLocation
        ? distanceBetweenMeters(userLocation, routeDestination)
        : null;
    const isFinalStep = currentStepIndex >= routeSteps.length - 1;
    const shouldAnnounceArrival =
      isFinalStep && typeof distToDestination === 'number' && distToDestination <= ARRIVAL_ANNOUNCE_DISTANCE_METERS;
    const previousDistance = lastKnownDistanceRef.current;
    if (measuredDistance != null) {
      lastKnownDistanceRef.current = measuredDistance;
    } else if (!Number.isFinite(previousDistance)) {
      lastKnownDistanceRef.current = null;
    }

    const nowMs = Date.now();
    if (!schedule.initialSpoken && nowMs - schedule.stepStartedAt >= INITIAL_SPEECH_DELAY_MS) {
      const spoke = speakInstruction();
      if (spoke) {
        schedule.initialSpoken = true;
        schedule.spokenStages.add('initial');
        return;
      }
    }

    if (shouldAnnounceArrival && !schedule.spokenStages.has('arrival')) {
      const destinationName = routeDestination?.name?.trim();
      const arrivalText = destinationName
        ? `You have arrived at ${destinationName}`
        : 'You have arrived at your destination';
      if (speakInstruction(arrivalText)) {
        schedule.spokenStages.add('arrival');
        schedule.initialSpoken = true;
        return;
      }
    }

    if (distanceNow == null) {
      const timeSinceLastSpeech = nowMs - (lastSpokenInstructionRef.current.timestamp || 0);
      if (
        lastSpokenInstructionRef.current.timestamp > 0 &&
        timeSinceLastSpeech >= SPEECH_FAILSAFE_INTERVAL_MS &&
        !schedule.spokenStages.has('failsafe')
      ) {
        if (speakInstruction()) {
          schedule.spokenStages.add('failsafe');
        }
      }
      return;
    }

    for (const stage of SPEECH_DISTANCE_STAGES) {
      if (schedule.spokenStages.has(stage.id)) continue;
      const withinWindow = distanceNow <= stage.triggerMeters && distanceNow >= stage.minMeters;
      const crossedThreshold =
        previousDistance != null && previousDistance > stage.triggerMeters && distanceNow <= stage.triggerMeters;
      if (!withinWindow && !crossedThreshold) continue;
      if (stage.noDistance) {
        const currentStep = routeSteps[currentStepIndex];
        const effectiveInstruction = getEffectiveInstructionText(currentStep);
        const baseInstruction = effectiveInstruction || currentStep?.nextInstruction || currentStep?.instruction;
        const spokenBaseInstruction = buildSpokenInstructionWithStreet(baseInstruction, currentStep);
        if (spokenBaseInstruction && speakInstruction(spokenBaseInstruction)) {
          schedule.spokenStages.add(stage.id);
        }
        break;
      }
      if (speakInstruction()) {
        schedule.spokenStages.add(stage.id);
      }
      break;
    }
  }, [
    currentStepIndex,
    routeSteps,
    sdkNavigationEnabled,
    isNavigationMode,
    isTtsEnabled,
    nextJunctionDistance,
    userLocation,
    routeDestination,
    distanceUnits,
  ]);

  // Track waypoint arrivals and mark them as visited
  useEffect(() => {
    if (sdkNavigationEnabled) return;
    if (!isNavigationMode || !userLocation || waypoints.length === 0) return;
    const waypointSpeechMeters = SPEECH_DISTANCE_STAGES[SPEECH_DISTANCE_STAGES.length - 1]?.triggerMeters ?? 55;
    
    // Check each unvisited waypoint to see if we've reached it
    waypoints.forEach((waypoint, idx) => {
      // Skip if already visited
      if (visitedWaypointIndices.includes(idx)) return;
      
      // Check distance to waypoint
      const waypointCoord = normalizeCoord(waypoint);
      if (waypointCoord) {
        const distToWaypoint = distanceBetweenMeters(userLocation, waypointCoord);
        
        const waypointKey = String(idx);
        if (distToWaypoint <= waypointSpeechMeters && isTtsEnabled && !waypointAnnouncedRef.current.has(waypointKey) &&
          (Platform.OS !== 'android' || AppState.currentState === 'active')) {
          const waypointLabel = typeof waypoint.title === 'string' && waypoint.title.trim().length > 0
            ? waypoint.title.trim()
            : `Waypoint ${idx + 1}`;
          try {
            Speech.stop();
            Speech.speak(`You have reached ${waypointLabel}`, {
              language: "en-GB",
              pitch: 1,
              rate: 0.95,
            });
            lastWaypointSpokenAtRef.current = Date.now();
            waypointAnnouncedRef.current.add(waypointKey);
          } catch (error) {
            console.warn('[Waypoints] Failed to speak waypoint arrival:', error);
          }
        }

        // Mark as visited if within 20m (generous radius for GPS accuracy)
        if (distToWaypoint < 20) {
          console.log(`[Waypoints] Reached waypoint ${idx}: ${waypoint.title} (${distToWaypoint.toFixed(0)}m away)`);
          markWaypointVisited(idx);
        }
      }
    });
  }, [sdkNavigationEnabled, isNavigationMode, userLocation, waypoints, visitedWaypointIndices, markWaypointVisited, isTtsEnabled]);

  // Detect when user reaches destination and capture traveled polyline for saving
  useEffect(() => {
    if (sdkNavigationEnabled) return;
    const hasRouteIntent = routeDestination || waypoints.length > 0;
    if (!hasRouteIntent) {
      if (hasArrivedAtDestination) {
        setHasArrivedAtDestination(false);
        if (arrivalPolylineLockRef.current) {
          arrivalPolylineLockRef.current = false;
          setHidePolylines(false);
        }
      }
      return;
    }

    if (!isNavigationMode || !routeSteps || routeSteps.length === 0 || !userLocation || !routeCoords || routeCoords.length === 0) {
      return;
    }

    // Only consider arrival if we have reached the final step
    const onFinalStep = currentStepIndex >= routeSteps.length - 1;
    if (!onFinalStep) {
      return;
    }

    const lastCoord = routeCoords[routeCoords.length - 1];
    if (!lastCoord) {
      return;
    }

    const distToDestinationMeters = distanceBetweenMeters(userLocation, lastCoord);
    const isCloseToDestination =
      typeof distToDestinationMeters === 'number' &&
      !Number.isNaN(distToDestinationMeters) &&
      distToDestinationMeters <= ARRIVAL_PANEL_DISTANCE_METERS;

    if (!isCloseToDestination) {
      return;
    }

    // Require the rider to be near the planned route before concluding the trip
    const polylineProjection = projectPointToPolylineDetailed(userLocation, routeCoords, 200);
    const isAlignedWithPolyline =
      !!polylineProjection &&
      typeof polylineProjection.distanceMeters === 'number' &&
      polylineProjection.distanceMeters <= ARRIVAL_ONROUTE_TOLERANCE_METERS;

    if (!isAlignedWithPolyline) {
      return;
    }

    if (!hasArrivedAtDestination) {
      setHasArrivedAtDestination(true);
      if (!arrivalPolylineLockRef.current) {
        arrivalPolylineLockRef.current = true;
        setHidePolylines(true);
      }
    }

    if (!pendingRidePolyline && traveledPolyline && traveledPolyline.length > 1) {
      console.log('[DestinationReached] Capturing traveled polyline for save - length:', traveledPolyline.length);
      setPendingRidePolyline(traveledPolyline);
    }
  }, [
    currentStepIndex,
    routeSteps,
    isNavigationMode,
    traveledPolyline,
    pendingRidePolyline,
    routeDestination,
    waypoints.length,
    userLocation,
    routeCoords,
    hasArrivedAtDestination,
  ]);

  /**
   * Calculate bearing from one point to another (in degrees)
   * Returns 0-360 where 0 = North, 90 = East, 180 = South, 270 = West
   */
  const calculateBearing = (from, to) => {
    const lat1 = from.latitude * Math.PI / 180;
    const lat2 = to.latitude * Math.PI / 180;
    const dLng = (to.longitude - from.longitude) * Math.PI / 180;
    
    const y = Math.sin(dLng) * Math.cos(lat2);
    const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
    const bearing = (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
    
    return bearing;
  };

  /**
   * Check if current heading is pointing away from the polyline
   * Returns true if user is heading away (off-course heading detected)
   */
  const isHeadingAwayFromPolyline = (userLoc, polylineCoords) => {
    if (!userLoc || polylineCoords.length === 0) return false;
    
    // Get heading: prefer vehicle heading, fall back to GPS bearing
    let heading = userLoc.heading;
    if (heading === undefined || heading === -1) {
      heading = userLoc.bearing; // Some GPS modules use 'bearing' instead
    }
    if (heading === undefined || heading === -1) {
      return false; // No heading data available
    }
    
    // Find nearest point and next point on polyline
    let nearestIdx = -1;
    let nearestDist = Infinity;
    
    for (let i = 0; i < polylineCoords.length; i++) {
      const dist = distanceBetween(userLoc, polylineCoords[i]);
      if (dist < nearestDist) {
        nearestDist = dist;
        nearestIdx = i;
      }
    }
    
    if (nearestIdx === -1) return false;
    
    // If we're at the end of the polyline, use the end point
    const nextIdx = Math.min(nearestIdx + 2, polylineCoords.length - 1);
    if (nextIdx === nearestIdx) return false;
    
    // Get the direction the polyline is going at this point
    const polylineBearing = calculateBearing(polylineCoords[nearestIdx], polylineCoords[nextIdx]);
    
    // Calculate angle difference between user heading and polyline direction
    let angleDiff = Math.abs(heading - polylineBearing);
    if (angleDiff > 180) {
      angleDiff = 360 - angleDiff; // Get the smaller angle
    }
    
    // If heading is 90+ degrees off from polyline direction, user is heading away
    return angleDiff >= 90;
  };

  // Auto-reroute when significantly off-route during Follow Me
  const lastRerouteAttemptRef = useRef(0); // Track last reroute attempt time to avoid excessive API calls
  const lastOffRouteCheckPos = useRef(null); // Track last position where we checked for off-route
  const followUserPrevRef = useRef(false); // Track previous follow user state to detect transitions
  const consecutiveOffRouteRef = useRef(0);
  const lastOffRouteDistanceRef = useRef(null);
  const lastGpsRerouteLogRef = useRef(0);
  const autoRerouteSessionCountRef = useRef(0);
  const autoRerouteDailyCountRef = useRef(0);
  const autoRerouteDailyLoadedRef = useRef(false);
  const autoRerouteDailyDateRef = useRef(null);
  const autoRerouteNoticeRef = useRef({ reason: null, shownAt: 0 });
  const REROUTE_COOLDOWN_SECONDS = 5; // Minimum seconds between reroute attempts
  const AUTO_REROUTE_SESSION_CAP = 12;
  const AUTO_REROUTE_DAILY_CAP = 40;
  const AUTO_REROUTE_FORWARD_ORIGIN_BIAS_METERS = 15;
  const AUTO_REROUTE_BEHIND_ANGLE_DEGREES = 110;
  const AUTO_REROUTE_BEHIND_MAX_DISTANCE_METERS = 450;
  const MIN_MOVEMENT_BEFORE_CHECK = 20; // Only check off-route after user moves 20m
  const MIN_GPS_ACCURACY = 35; // Ignore off-route checks if GPS accuracy is worse than this (meters)
  const BASE_OFF_ROUTE_THRESHOLD_METERS = 20;
  const MAX_SPEED_BUFFER_METERS = 20;
  const OFF_ROUTE_CONFIRMATION_COUNT = 2; // Consecutive off-route readings required before rerouting
  const OFF_ROUTE_MONITOR_PADDING = 10;

  const buildAutoRerouteCounterKey = useCallback(() => {
    const identity = user?.uid || "anon";
    return `${AUTO_REROUTE_DAILY_COUNTER_PREFIX}:${identity}`;
  }, [user?.uid]);

  const getAutoRerouteCooldownSeconds = useCallback((sessionCount) => {
    if (sessionCount >= 10) return 60;
    if (sessionCount >= 6) return 30;
    if (sessionCount >= 3) return 15;
    return REROUTE_COOLDOWN_SECONDS;
  }, []);

  const maybeShowAutoRerouteNotice = useCallback((reason) => {
    const now = Date.now();
    const previous = autoRerouteNoticeRef.current;
    if (previous.reason === reason && now - previous.shownAt < 60000) {
      return;
    }

    autoRerouteNoticeRef.current = { reason, shownAt: now };

    if (reason === 'session-cap') {
      setPostbox({
        type: 'info',
        title: 'Auto reroute paused',
        message: 'Too many automatic reroutes this ride. Use Route Refresh to reroute manually.',
      });
      return;
    }

    if (reason === 'daily-cap') {
      setPostbox({
        type: 'info',
        title: 'Auto reroute daily limit reached',
        message: 'Automatic rerouting is paused for today. You can still reroute manually.',
      });
    }
  }, []);

  const loadAutoRerouteDailyCounter = useCallback(async () => {
    const today = getLocalDateKey();
    const storageKey = buildAutoRerouteCounterKey();

    try {
      const raw = await AsyncStorage.getItem(storageKey);
      const parsed = raw ? JSON.parse(raw) : null;
      const dailyCount = parsed?.date === today ? Number(parsed?.count || 0) : 0;
      autoRerouteDailyDateRef.current = today;
      autoRerouteDailyCountRef.current = Number.isFinite(dailyCount) ? dailyCount : 0;
      autoRerouteDailyLoadedRef.current = true;
    } catch (error) {
      console.warn('[AutoReroute] Failed to load daily counter:', error);
      autoRerouteDailyDateRef.current = today;
      autoRerouteDailyCountRef.current = 0;
      autoRerouteDailyLoadedRef.current = true;
    }
  }, [buildAutoRerouteCounterKey, getLocalDateKey]);

  const consumeAutoRerouteBudget = useCallback(async () => {
    if (!autoRerouteDailyLoadedRef.current) {
      await loadAutoRerouteDailyCounter();
    }

    const today = getLocalDateKey();
    if (autoRerouteDailyDateRef.current !== today) {
      autoRerouteDailyDateRef.current = today;
      autoRerouteDailyCountRef.current = 0;
    }

    const sessionUsed = autoRerouteSessionCountRef.current;
    if (sessionUsed >= AUTO_REROUTE_SESSION_CAP) {
      return { allowed: false, reason: 'session-cap' };
    }

    const dailyUsed = autoRerouteDailyCountRef.current;
    if (dailyUsed >= AUTO_REROUTE_DAILY_CAP) {
      return { allowed: false, reason: 'daily-cap' };
    }

    const dynamicCooldownSeconds = getAutoRerouteCooldownSeconds(sessionUsed);
    const now = Date.now();
    const secondsSinceLast = (now - lastRerouteAttemptRef.current) / 1000;

    if (secondsSinceLast < dynamicCooldownSeconds) {
      return {
        allowed: false,
        reason: 'cooldown',
        remainingSeconds: Math.max(1, Math.ceil(dynamicCooldownSeconds - secondsSinceLast)),
      };
    }

    const nextSession = sessionUsed + 1;
    const nextDaily = dailyUsed + 1;
    autoRerouteSessionCountRef.current = nextSession;
    autoRerouteDailyCountRef.current = nextDaily;
    lastRerouteAttemptRef.current = now;

    const storageKey = buildAutoRerouteCounterKey();
    AsyncStorage.setItem(storageKey, JSON.stringify({ date: today, count: nextDaily })).catch((error) => {
      console.warn('[AutoReroute] Failed to persist daily counter:', error);
    });

    return {
      allowed: true,
      sessionUsed: nextSession,
      dailyUsed: nextDaily,
      dynamicCooldownSeconds,
    };
  }, [
    buildAutoRerouteCounterKey,
    getAutoRerouteCooldownSeconds,
    getLocalDateKey,
    loadAutoRerouteDailyCounter,
  ]);

  useEffect(() => {
    loadAutoRerouteDailyCounter();
  }, [loadAutoRerouteDailyCounter]);
  
  useEffect(() => {
    // Detect Follow Me enable transition
    const justEnabledFollowMe = !followUserPrevRef.current && followUser;
    followUserPrevRef.current = followUser;

    if (sdkNavigationEnabled) return;

    if (hasArrivedAtDestination) {
      return;
    }

    // On Follow Me start: delay navigation if GPS is poor
    if (justEnabledFollowMe) {
      autoRerouteSessionCountRef.current = 0;
      autoRerouteNoticeRef.current = { reason: null, shownAt: 0 };

        if (!needsRouteStartApproach(manualStartPoint, userLocation, distanceBetweenMeters) &&
          canFollowSelectedRoute(routeCoords, routeSteps, userLocation, distanceBetweenMeters, lastAppliedRouteOriginRef.current)) {
        return;
      }

      const startFromPosition = (position) => {
        if (Platform.OS === 'ios' && activeRide && isSavedRouteStart(waypoints[0]) && routeCoords.length > 1 && routeSteps.length > 0) {
          buildSharedRideApproach(position).catch(error => {
            console.warn('[SharedRide] Unable to route to the ride start:', error?.message || error);
          });
          return;
        }
        const requestId = ++routeRequestId.current;
        mapRoute({
          origin: position,
          waypoints: withManualNavigationStart(manualStartPoint, waypoints, position, distanceBetweenMeters, visitedWaypointIndices),
          destination: routeDestination,
          travelMode: userTravelMode,
          routeType: userRouteType,
          avoidMotorways,
          requestId,
          skipFitToView: true,
          vehicleHeading: resolveActiveRerouteHeading(position),
        }).catch(error => {
          console.warn('[AutoReroute] mapRoute error on Follow Me enable:', error);
        });
      };

      if (userLocation && routeDestination) {
        if (userLocation.accuracy && userLocation.accuracy > MAX_LOCATION_ACCURACY) {
          // Delay navigation start until GPS improves
          console.log('[AutoReroute] Follow Me enabled but GPS accuracy poor (' + userLocation.accuracy.toFixed(0) + 'm), waiting for better fix...');
          // Optionally, show a UI indicator here (not implemented)
          // Set up a watcher for improved GPS
          const gpsWaitInterval = setInterval(() => {
            if (lastGoodGPSRef.current && lastGoodGPSRef.current.accuracy <= MAX_LOCATION_ACCURACY) {
              clearInterval(gpsWaitInterval);
              console.log('[AutoReroute] Good GPS fix obtained (' + lastGoodGPSRef.current.accuracy.toFixed(0) + 'm), starting navigation');
              startFromPosition(lastGoodGPSRef.current);
            }
          }, 1000);
        } else {
          // GPS is good, start navigation immediately
          console.log('[AutoReroute] Follow Me enabled - rebuilding route from current location');
          startFromPosition(userLocation);
        }
      }
      return; // Exit early, don't do off-route checking on first run
    }

    // Only check off-route if in Follow Me with an active route
    if (!followUser || !routeCoords || routeCoords.length === 0 || !userLocation || !routeDestination) {
      return;
    }

    const nowMs = Date.now();
    const accuracy = Math.max(0, userLocation.accuracy || 0);
    const lastGoodAgeMs = lastGPSTimeRef.current ? nowMs - lastGPSTimeRef.current : Infinity;
    const canUseLastGood =
      accuracy > MIN_GPS_ACCURACY &&
      lastGoodGPSRef.current &&
      Number.isFinite(lastGoodAgeMs) &&
      lastGoodAgeMs <= 15000;

    const checkPosition = canUseLastGood ? lastGoodGPSRef.current : userLocation;
    const checkAccuracy = canUseLastGood ? (lastGoodGPSRef.current?.accuracy || 0) : accuracy;

    if (canUseLastGood && nowMs - lastGpsRerouteLogRef.current > 15000) {
      lastGpsRerouteLogRef.current = nowMs;
      debugLog(
        'GPS_REROUTE',
        'Using last good GPS fix for reroute checks',
        {
          liveAccuracy: Math.round(accuracy),
          lastGoodAccuracy: Math.round(lastGoodGPSRef.current?.accuracy || 0),
          lastGoodAgeSec: Math.round(lastGoodAgeMs / 1000),
        }
      );
    }

    // Skip off-route check if GPS accuracy is poor and no recent good fix exists
    if (checkAccuracy > MIN_GPS_ACCURACY) {
      console.log(`[AutoReroute] GPS accuracy poor (${checkAccuracy.toFixed(0)}m), skipping off-route check`);
      if (nowMs - lastGpsRerouteLogRef.current > 15000) {
        lastGpsRerouteLogRef.current = nowMs;
        debugLog('GPS_REROUTE', 'Skipping off-route check (poor GPS accuracy)', {
          accuracy: Math.round(checkAccuracy),
        });
      }
      return;
    }


    // Only check off-route if user has moved significantly since last check
    if (lastOffRouteCheckPos.current) {
      const distFromLastCheck = distanceBetweenMeters(checkPosition, lastOffRouteCheckPos.current);
      if (distFromLastCheck < MIN_MOVEMENT_BEFORE_CHECK) {
        return; // User hasn't moved enough to warrant another check
      }
    }
    lastOffRouteCheckPos.current = checkPosition;


    // Forward-biased projection: measure distance to the UPCOMING route, not an old segment
    const projection = projectPointToPolylineDetailed(
      checkPosition,
      routeCoords,
      200,
      stepProgressRef.current.lastProgressMeters || 0
    );
    const distanceToRoute = typeof projection?.distanceMeters === 'number'
      ? projection.distanceMeters
      : distanceBetweenMeters(checkPosition, routeCoords[0]);
    const distanceFromRoute = Number.isFinite(distanceToRoute) ? distanceToRoute : Infinity;

    const speed = Math.max(0, checkPosition.speed || 0); // m/s
    const speedBuffer = Math.min(MAX_SPEED_BUFFER_METERS, speed * 1.2);
    const rerouteThreshold = BASE_OFF_ROUTE_THRESHOLD_METERS + speedBuffer;
    const effectiveDistance = Math.max(0, distanceFromRoute - checkAccuracy);
    const monitorThreshold = rerouteThreshold + OFF_ROUTE_MONITOR_PADDING;

    if (effectiveDistance <= rerouteThreshold) {
      consecutiveOffRouteRef.current = 0;
      lastOffRouteDistanceRef.current = effectiveDistance;
      console.log(`[AutoReroute] On route (${effectiveDistance.toFixed(0)}m effective / ${distanceFromRoute.toFixed(0)}m raw, accuracy ${accuracy.toFixed(0)}m, threshold ${rerouteThreshold.toFixed(0)}m)`);
      return;
    }

    if (effectiveDistance <= monitorThreshold) {
      consecutiveOffRouteRef.current = 0;
      lastOffRouteDistanceRef.current = effectiveDistance;
      console.log(`[AutoReroute] Near threshold (${effectiveDistance.toFixed(0)}m effective), monitoring...`);
      return;
    }

    if (lastOffRouteDistanceRef.current != null && effectiveDistance < lastOffRouteDistanceRef.current - 5) {
      // Getting closer again, reset confirmation window
      consecutiveOffRouteRef.current = 0;
    }

    consecutiveOffRouteRef.current += 1;
    lastOffRouteDistanceRef.current = effectiveDistance;

    if (consecutiveOffRouteRef.current < OFF_ROUTE_CONFIRMATION_COUNT) {
      console.log(`[AutoReroute] Off-route reading ${consecutiveOffRouteRef.current}/${OFF_ROUTE_CONFIRMATION_COUNT} (${effectiveDistance.toFixed(0)}m effective)`);
      return;
    }

    consecutiveOffRouteRef.current = 0;
    lastOffRouteDistanceRef.current = null;

    // User is confirmed off route - apply cooldown/backoff and hard caps before rerouting.
    const runAutoReroute = async () => {
      const budget = await consumeAutoRerouteBudget();

      if (!budget.allowed) {
        if (budget.reason === 'cooldown') {
          const currentCooldown = getAutoRerouteCooldownSeconds(autoRerouteSessionCountRef.current);
          console.log(`[AutoReroute] Cooldown active (${budget.remainingSeconds}s/${currentCooldown}s), skipping reroute`);
          trackUsageEventSafe('route', 'auto_reroute_blocked_cooldown', {
            cooldownMs: 1500,
            meta: { remainingSeconds: budget.remainingSeconds || 0 },
          });
          return;
        }

        if (budget.reason === 'session-cap' || budget.reason === 'daily-cap') {
          console.log(`[AutoReroute] Blocked by ${budget.reason}`);
          maybeShowAutoRerouteNotice(budget.reason);
          trackUsageEventSafe('route', budget.reason === 'session-cap'
            ? 'auto_reroute_blocked_session_cap'
            : 'auto_reroute_blocked_daily_cap', {
            cooldownMs: 1500,
          });
        }
        return;
      }

      console.log(`[AutoReroute] User off-route (${effectiveDistance.toFixed(0)}m effective), rerouting... session=${budget.sessionUsed}/${AUTO_REROUTE_SESSION_CAP}, daily=${budget.dailyUsed}/${AUTO_REROUTE_DAILY_CAP}, cooldown=${budget.dynamicCooldownSeconds}s`);
      trackUsageEventSafe('route', 'auto_reroute_attempt', {
        cooldownMs: 700,
        meta: {
          distanceMeters: Math.round(effectiveDistance),
          sessionUsed: budget.sessionUsed,
          dailyUsed: budget.dailyUsed,
        },
      });

      rerouteFromCurrentLocation({
        originOverride: checkPosition,
        source: 'auto-offroute',
      }).catch((error) => {
        console.warn('[AutoReroute] rerouteFromCurrentLocation error:', error);
      });
    };

    runAutoReroute().catch((error) => {
      console.warn('[AutoReroute] Guarded reroute flow failed:', error);
    });
  }, [
    consumeAutoRerouteBudget,
    sdkNavigationEnabled,
    getAutoRerouteCooldownSeconds,
    maybeShowAutoRerouteNotice,
    userLocation,
    followUser,
    routeCoords,
    routeDestination,
    waypoints,
    visitedWaypointIndices,
    userTravelMode,
    userRouteType,
    hasArrivedAtDestination,
  ]);

  // Accumulate persistent travelled path during Follow Me
  // This path persists across reroutes and is only updated on real user movement
  const lastTravelledWaypointRef = useRef(null);
  useEffect(() => {
    if (!followUser || !userLocation || hasArrivedAtDestination) {
      return;
    }

    // Check if we've moved enough to add a new waypoint
    const lastWaypoint = lastTravelledWaypointRef.current;
    const hasMovedEnough = !lastWaypoint || 
      distanceBetweenMeters(userLocation, lastWaypoint) >= MIN_LOCATION_MOVE_DISTANCE;

    if (hasMovedEnough) {
      setPersistentTravelledPath(prev => {
        // Avoid duplicate consecutive points
        if (prev.length > 0 && 
            prev[prev.length - 1].latitude === userLocation.latitude &&
            prev[prev.length - 1].longitude === userLocation.longitude) {
          return prev;
        }
        return [...prev, userLocation];
      });
      lastTravelledWaypointRef.current = userLocation;
    }
  }, [followUser, userLocation, hasArrivedAtDestination]);

  // When Follow Me turns off, use persistent path for save (not recalculated one)
  // Clear persistent path when Follow Me re-enables or ride is saved
  useEffect(() => {
    if (!followUser && persistentTravelledPath.length > 0) {
      // Follow Me just turned off, save the accumulated path
      if (persistentTravelledPath.length > 1) {
        setPendingRidePolyline(persistentTravelledPath);
        setShowSaveRideModal(true);
        setSaveRideName("");
      }
    }
  }, [followUser, persistentTravelledPath]);

  // Clear persistent travelled path when Follow Me starts (fresh start)
  useEffect(() => {
    if (followUser) {
      setPersistentTravelledPath([]);
      lastTravelledWaypointRef.current = null;
    }
  }, [followUser]);

  const tomTomTravelledCoordinates = useMemo(() => {
    if (persistentTravelledPath.length <= 4000) return persistentTravelledPath;
    const stride = Math.ceil((persistentTravelledPath.length - 1) / 3999);
    return persistentTravelledPath.filter((_, index) => index % stride === 0 || index === persistentTravelledPath.length - 1);
  }, [persistentTravelledPath]);

  // Compute traveled and remaining polyline portions for Follow Me mode
  const { traveledPolyline, remainingPolyline } = useMemo(() => {
    if (!followUser || !routeCoords || routeCoords.length === 0 || !userLocation) {
      return { traveledPolyline: [], remainingPolyline: routeCoords };
    }

    // Special case: If at destination already, show no traveled portion
    // This prevents marking the entire route as traveled before the user has moved
    if (routeDestination && distanceBetweenMeters(userLocation, routeDestination) < 100) {
      // User is at or very close to destination - don't show any traveled portion yet
      return { traveledPolyline: [], remainingPolyline: routeCoords };
    }

    // Find the closest coordinate to current user location
    // BUT: Exclude the last point (destination) from the search
    // When destination = current location, we don't want the algorithm to find
    // the end point as closest, which would mark the entire route as traveled
    let closestIdx = 0;
    let minDistance = Infinity;
    const searchEndIdx = routeCoords.length - 1; // Exclude the final destination point
    
    for (let i = 0; i < searchEndIdx; i++) {
      const dist = distanceBetweenMeters(userLocation, routeCoords[i]);
      if (dist < minDistance) {
        minDistance = dist;
        closestIdx = i;
      }
    }

    // Mark points as completed: find all consecutive points leading up to the closest point
    // that are reasonably close (within 50m). This handles sparse polylines better.
    const proximityThreshold = 50; // meters - higher than passedThreshold to handle sparse points
    let completedIdx = -1;
    
    // Start from closest point and work forward to find the furthest point we're still close to
    for (let i = closestIdx; i < routeCoords.length; i++) {
      const dist = distanceBetweenMeters(userLocation, routeCoords[i]);
      if (dist < proximityThreshold) {
        completedIdx = i;
      } else {
        // Once we're far from a point, stop - we haven't reached points further ahead
        break;
      }
    }
    
    // If closest point is very far away (>50m), user might be off-route; mark nothing as completed
    if (minDistance > proximityThreshold) {
      completedIdx = -1;
    }

    // Split polyline at the current user location
    return {
      traveledPolyline: completedIdx >= 0 ? routeCoords.slice(0, completedIdx + 1) : [],
      remainingPolyline: completedIdx >= 0 ? routeCoords.slice(completedIdx) : routeCoords,
    };
  }, [followUser, routeCoords, userLocation]);

  // Calculate remaining distance and ETA during navigation using live progress on the route.
  const { remainingDistanceMeters, remainingDurationSeconds } = useMemo(() => {
    if (sdkNavigationEnabled && sdkProgress) {
      return { remainingDistanceMeters: sdkProgress.remainingDistance, remainingDurationSeconds: sdkProgress.remainingTime };
    }
    const totalDistanceMeters = Number(routeDistanceMeters ?? routeMeta?.distanceMeters);
    const totalDurationSeconds = Number(routeMeta?.durationSeconds);

    if (!Number.isFinite(totalDistanceMeters) || totalDistanceMeters <= 0) {
      return { remainingDistanceMeters: null, remainingDurationSeconds: null };
    }

    if (!Number.isFinite(totalDurationSeconds) || totalDurationSeconds <= 0) {
      return { remainingDistanceMeters: totalDistanceMeters, remainingDurationSeconds: null };
    }

    if (!isNavigationMode || !userLocation || !routeCoords || routeCoords.length < 2) {
      return {
        remainingDistanceMeters: totalDistanceMeters,
        remainingDurationSeconds: totalDurationSeconds,
      };
    }

    let totalPolylineMeters = 0;
    for (let i = 0; i < routeCoords.length - 1; i++) {
      totalPolylineMeters += distanceBetweenMeters(routeCoords[i], routeCoords[i + 1]);
    }

    if (!Number.isFinite(totalPolylineMeters) || totalPolylineMeters <= 0) {
      return {
        remainingDistanceMeters: totalDistanceMeters,
        remainingDurationSeconds: totalDurationSeconds,
      };
    }

    const lastProgressMeters = Number(stepProgressRef.current?.lastProgressMeters) || 0;
    const projection = projectPointToPolylineDetailed(
      userLocation,
      routeCoords,
      250,
      Math.max(0, lastProgressMeters - PROGRESS_BACKTRACK_TOLERANCE_METERS)
    );

    const progressMeters = Number.isFinite(projection?.progressMeters)
      ? projection.progressMeters
      : lastProgressMeters;
    const progressRatio = Math.max(0, Math.min(1, progressMeters / totalPolylineMeters));
    const remainingDist = Math.max(0, totalDistanceMeters * (1 - progressRatio));
    const remainingTime = Math.max(
      0,
      Math.round(totalDurationSeconds * (remainingDist / totalDistanceMeters))
    );

    return {
      remainingDistanceMeters: remainingDist,
      remainingDurationSeconds: remainingTime,
    };
  }, [sdkNavigationEnabled, sdkProgress, isNavigationMode, userLocation, routeCoords, routeDistanceMeters, routeMeta?.distanceMeters, routeMeta?.durationSeconds]);

  // Detect when Follow Me is turned off with a tracked ride
  useEffect(() => {
    // Update the ref for tracking state changes
    previousFollowUserRef.current = followUser;
  }, [followUser]);

  // Keep screen awake during Follow Me or active ride
  useEffect(() => {
    if (followUser || activeRide) {
      KeepAwake.activateKeepAwake();
      return () => {
        // Keep awake will be deactivated when both Follow Me and active ride end
      };
    } else {
      KeepAwake.deactivateKeepAwake();
    }
  }, [followUser, activeRide]);

  // DEBUG: Log routeCoords changes to see if something is rebuilding after clearRoute
  useEffect(() => {
    console.log('[DEBUG routeCoords change] New length:', routeCoords.length, 'routeVersion:', routeVersion);
    if (routeCoords.length === 0) {
      console.log('[DEBUG] routeCoords is now EMPTY');
    } else {
      console.log('[DEBUG] routeCoords has', routeCoords.length, 'points');
    }
  }, [routeCoords, routeVersion]);

  /**
   * Route to the currently selected place and start Follow Me navigation
   * Used by the Follow Me tab button when a place is selected
   */
  async function routeToSelectedPlace() {
    if (!selectedPlace) return;
    
    // Route to the selected place
    await handleRoute(selectedPlace);
    
    // Close the place card
    setSelectedPlaceId(null);
    clearTempIfSafe();
    
    // Start Follow Me navigation after a brief delay to ensure route is set up
    setTimeout(() => {
      if (!followUser && userLocation) {
        console.log('[routeToSelectedPlace] Starting Follow Me');
        toggleFollowMe();
      }
    }, 300);
  }

  function openCurrentRouteInMaps() {
    handleNavigate();
  }

  useEffect(() => {
    setMapActions({
      recenter: handleRecentre,
      toggleFollow: toggleFollowMe,
      isFollowing: () => followUser,
      showRefreshMenu: () => setShowRefreshRouteMenu(true),
      canRefreshRoute: () => userLocation && (waypoints.length > 0 || routeDestination),
      refreshRoute: handleRefreshRouteToNextWaypoint,
      routeToHome: routeToHome,
      routeToSelectedPlace: routeToSelectedPlace,
      endRide: endRide,
      selectedPlaceId: selectedPlaceId,
      openInMaps: openCurrentRouteInMaps,
    });

    return () => {
      setMapActions(null);
    };
  }, [useTomTomMap, followUser, userLocation, waypoints, routeDestination, auth?.profile?.homeAddress, endRide, selectedPlace, selectedPlaceId]);

  useEffect(() => {
    let subscription;

    (async () => {
      try {
        const { status } = await Location.requestForegroundPermissionsAsync();
        if (status !== "granted") {
          console.warn("[MAP] Location permission denied");
          return;
        }

        // Also request background location permission for locked screen tracking
        try {
          const bgStatus = await Location.requestBackgroundPermissionsAsync();
          if (bgStatus.status === "granted") {
            console.log("[MAP] Background location permission granted - voice will work when locked");
          } else {
            console.warn("[MAP] Background location permission denied - voice won't work with locked screen");
          }
        } catch (bgPermError) {
          console.warn("[MAP] Failed to request background location:", bgPermError.message);
        }

        // 1️⃣ IMMEDIATE location (fixes first tap issue)
        try {
          const current = await Location.getCurrentPositionAsync({
            accuracy: Location.Accuracy.Balanced,
          });
          if (current?.coords && Number.isFinite(current.coords.latitude) && Number.isFinite(current.coords.longitude)) {
            setUserLocation(current.coords);
          }
        } catch (initialLocationError) {
          const message = String(initialLocationError?.message || initialLocationError || 'Unknown location error');
          const isTransientUnavailable =
            message.includes('Cannot obtain current location') ||
            message.includes('kCLErrorDomain error 0');

          if (isTransientUnavailable) {
            if (shouldLogLocationIssue('initial-transient-unavailable')) {
              debugLog('GPS_UNAVAILABLE', 'Initial location temporarily unavailable; watcher will retry.');
            }
          } else if (shouldLogLocationIssue(`initial-${message}`)) {
            console.warn('[MAP] Initial location fetch failed, waiting for watcher update:', message);
          }
        }

        // 2️⃣ CONTINUOUS updates (Follow Me)
        subscription = await Location.watchPositionAsync(
        {
          accuracy: Location.Accuracy.Balanced,
          timeInterval: 1000,
          distanceInterval: 0,
        },
        (location) => {
          try {
            if (stationaryTrackingEnabledRef.current) {
              recordStationaryLocation(location);
            }
            if (!location?.coords) {
              console.warn('[MAP] Skipping location update with missing coords');
              return;
            }

            const rawCoords = location.coords;
            if (!Number.isFinite(rawCoords.latitude) || !Number.isFinite(rawCoords.longitude)) {
              console.warn('[MAP] Skipping location update with invalid coordinates:', rawCoords);
              return;
            }

            const now = Date.now();
            let coordsToUse = rawCoords;
            
            // Filter out inaccurate readings
            if (rawCoords.accuracy && rawCoords.accuracy > MAX_LOCATION_ACCURACY) {
              
              // Dead reckoning: estimate position using heading when GPS is poor
              if (lastGoodGPSRef.current && lastGPSTimeRef.current && rawCoords.heading !== undefined && rawCoords.heading !== -1) {
                const timeDiffSec = (now - lastGPSTimeRef.current) / 1000;
                const estimatedDistance = estimatedSpeedRef.current * timeDiffSec; // meters
                
                if (estimatedDistance > 0 && estimatedDistance < 200) { // Max 200m extrapolation
                  const heading = rawCoords.heading * (Math.PI / 180); // Convert to radians
                  const lat = lastGoodGPSRef.current.latitude + (estimatedDistance / 111111) * Math.cos(heading);
                  const lng = lastGoodGPSRef.current.longitude + (estimatedDistance / 111111 / Math.cos(lastGoodGPSRef.current.latitude * Math.PI / 180)) * Math.sin(heading);
                  
                  coordsToUse = { ...lastGoodGPSRef.current, latitude: lat, longitude: lng };
                }
              }
              
              if (coordsToUse === rawCoords) return; // No valid estimate, skip update
            }
            
            // Filter out movements < 3m (reduces jitter)
            if (userLocation) {
              const dist = distanceBetween(userLocation, coordsToUse);
              if (dist < MIN_LOCATION_MOVE_DISTANCE) {
                return;
              }
              
              // Update estimated speed (moving average)
              const timeDiffSec = (now - (lastGPSTimeRef.current || now)) / 1000;
              if (timeDiffSec > 0) {
                const speed = dist / timeDiffSec;
                estimatedSpeedRef.current = estimatedSpeedRef.current * 0.7 + speed * 0.3; // Exponential moving average
              }
            }

            if (lastMovementLocationRef.current) {
              const movementDistance = distanceBetween(lastMovementLocationRef.current, coordsToUse);
              if (Number.isFinite(movementDistance) && movementDistance >= 5) {
                lastMovementHeadingRef.current = calculateBearing(
                  lastMovementLocationRef.current,
                  coordsToUse
                );
              }
            }
            lastMovementLocationRef.current = coordsToUse;
            
            // Track good GPS readings for dead reckoning
            if (rawCoords.accuracy && rawCoords.accuracy <= MAX_LOCATION_ACCURACY) {
              lastGoodGPSRef.current = rawCoords;
              lastGPSTimeRef.current = now;
            }
            
            // Snap to polyline only when GPS accuracy is reasonable
            let coords = coordsToUse;
            const snapAccuracy = Math.max(0, coordsToUse.accuracy || 0);
            if (isNavigationMode && routeCoords && routeCoords.length > 0 && snapAccuracy <= MIN_GPS_ACCURACY) {
              const snappedPoint = projectPointToPolyline(coords, routeCoords);
              if (snappedPoint) {
                coords = { ...coords, ...snappedPoint };
              }
            }
            
            setUserLocation(coords);
          } catch (err) {
            console.error("[MAP] Error in location callback:", err);
            debugLog("GPS_ERROR", "Location callback error: " + err.message, { error: err.message });
          }
        },
        (error) => {
          const message = String(error?.message || error || 'Unknown location error');
          const code = error?.code;
          const isPermissionError =
            code === 'PERMISSION_DENIED' ||
            message.toLowerCase().includes('permission');
          const isTransientUnavailable =
            code === 'POSITION_UNAVAILABLE' ||
            code === 0 ||
            message.includes('Cannot obtain current location') ||
            message.includes('kCLErrorDomain error 0');
          const isTimeout = code === 'TIMEOUT';

          const errorKey = isPermissionError
            ? 'watch-permission'
            : isTransientUnavailable
              ? 'watch-transient-unavailable'
              : isTimeout
                ? 'watch-timeout'
                : `watch-${code || 'unknown'}-${message}`;
          const shouldLog = shouldLogLocationIssue(errorKey);

          // Handle specific location permission/service errors
          if (isPermissionError) {
            if (shouldLog) {
              console.warn('[MAP] Location permission error from watcher:', message);
            }
            showPlatformToast('Location permission required to use map', 'SHORT');
          } else if (isTransientUnavailable) {
            // This is a temporary GPS signal loss - don't overwhelm with ToastAndroid
            if (shouldLog) {
              debugLog("GPS_UNAVAILABLE", "GPS signal temporarily unavailable", { code, message });
            }
          } else if (isTimeout) {
            if (shouldLog) {
              console.warn('[MAP] Location watcher timeout:', message);
              debugLog("GPS_TIMEOUT", "Location request timeout", { code, message });
            }
          } else {
            console.error("[MAP] Location watch error:", error);
            if (shouldLog) {
              debugLog("GPS_ERROR", "Unexpected location error: " + message, { code, message });
            }
          }
        }
      );
      } catch (watchStartError) {
        console.error('[MAP] Failed to start location watcher:', watchStartError);
        debugLog('GPS_ERROR', 'Failed to start location watcher: ' + (watchStartError?.message || watchStartError));
      }
    })();

    return () => {
      subscription?.remove();
      clearFollowMeInactivityTimeout(); // Clean up inactivity timeout on unmount
    };
  }, []);

  /* ------------------------------------------------------------ */
  /* FETCH GOOGLE POIS ON REGION CHANGE                            */
  /* ------------------------------------------------------------ */

  const handleRegionChangeComplete = async (region) => {
    setMapRegion(region);

    // IMPORTANT: Do NOT disable Follow Me during active Follow Me mode
    // All camera updates during Follow Me are programmatic (from location updates)
    // Only disable if user manually pans AFTER they were in Follow Me
    if (followUser) {
      // Keep Follow Me active, but preserve whatever zoom the rider just chose.
      if (isAnimatingRef.current || skipNextRegionChangeRef.current) {
        skipNextRegionChangeRef.current = false;
        return;
      }
      await captureCurrentMapZoom(preferredFollowZoomRef.current);
      skipNextRegionChangeRef.current = false;
      return;
    }

    // Debounce disables for 2s after programmatic camera moves
    if (skipRegionChangeUntilRef.current && Date.now() < skipRegionChangeUntilRef.current) {
      // Ignore region changes during debounce window
      return;
    }

    // For non-Follow Me mode: Disable if user panned the map
    // isAnimatingRef detects our own recenterOnUser() calls
    // skipNextRegionChangeRef catches route-to-home and other animations
    if (!isAnimatingRef.current && !skipNextRegionChangeRef.current) {
      lastUserPanTimeRef.current = Date.now();
    }
    skipNextRegionChangeRef.current = false;
    
    // Temporarily disable requests to Google Places
    if (!ENABLE_GOOGLE_AUTO_FETCH || !canUseGooglePlacesApi) {
      return;
    }
    const radius =
      region.latitudeDelta < 0.03 ? 800 :
      region.latitudeDelta < 0.08 ? 1500 :
      3000;
// Google nearby auto-fetch disabled by design.
// Text search is the only Google entry point.
//    const pois = await fetchNearbyPois(region.latitude, region.longitude, radius, capabilities);
//    setGooglePois(pois);
  };
  
  useEffect(() => {
    if (!pendingSavedRouteId) return;

    // Check if it's a ride or a route
    const checkAndLoadData = async () => {
      try {
        // First try to load as a ride
        const rideRef = doc(db, "rides", pendingSavedRouteId);
        const rideSnap = await getDoc(rideRef);
        
        if (rideSnap.exists()) {
          // It's a ride
          await loadSavedRide(rideSnap.data(), pendingSavedRouteId);
          return true;
        }
      } catch (error) {
        // If ride check fails (permissions, not found, etc.), just try as route
      }
      
      // Try as a route (either ride doesn't exist or failed to check)
      return loadSavedRouteById(pendingSavedRouteId);
    };

    checkAndLoadData().then((loaded) => {
      setPendingSavedRouteId(null);
      if (!loaded) {
        setEnableFollowMeAfterLoad(false);
        Alert.alert('Route unavailable', 'Unable to load the shared route. Please try again.');
        return;
      }
      if (!enableFollowMeAfterLoad) return;
      setEnableFollowMeAfterLoad(false);
      setPendingLoadedRideId(pendingSavedRouteId);
    }).catch((error) => {
      setPendingSavedRouteId(null);
      setEnableFollowMeAfterLoad(false);
      console.warn('[MAP] Unable to load shared route:', error?.message || error);
      Alert.alert('Route unavailable', 'Unable to load the shared route. Please try again.');
    });
  }, [pendingSavedRouteId]);

  useEffect(() => {
    if (!isSharedRideReady({
      pendingRideId: pendingLoadedRideId, activeRideId: activeRide?.rideId, userLocation,
      mapReady: useTomTomMap || isMapReady, routeDestination, waypointCount: waypoints.length,
    })) return;
    setPendingLoadedRideId(null);
    if (followUserStateRef.current) return;
    activateFollowMe({ reason: 'shared-route-loaded' }).catch((error) => {
      console.warn('[FollowMe] Shared route activation error:', error?.message || error);
    });
  }, [pendingLoadedRideId, activeRide?.rideId, userLocation, useTomTomMap, isMapReady, routeDestination, waypoints.length]);

  /* ------------------------------------------------------------ */
  /* TEMP PROMOTION (GOOGLE -> TEMP CR)                            */
  /* ------------------------------------------------------------ */

  function promoteGoogleToTempCr(googlePlace) {
    if (!googlePlace) return null;

    const temp = {
      // Core CR identity
      id: `temp-${googlePlace.id}`,
      source: "cr",              // ✅ MUST be "cr"
      _temp: true,

      // Location & display
      title: googlePlace.title,
      address: googlePlace.address,
      latitude: googlePlace.latitude,
      longitude: googlePlace.longitude,

      // CR fields
      photos: [],                // no CR photos yet
      amenities: [],

      // Category from search result
      category: googlePlace.category,

      // 🔑 The critical join key
      googlePlaceId: googlePlace.id,

      // Google-only ephemeral data
      googlePhotoRefs: googlePlace.googlePhotoRefs ?? [],
      googleRating: googlePlace.rating,
      googleUserRatingsTotal: googlePlace.userRatingsTotal,
      regularOpeningHours: googlePlace.regularOpeningHours,
      utcOffsetMinutes: googlePlace.utcOffsetMinutes ?? null,
    };

    setTempCrPlace(temp);
    return temp;
  }


  function clearTempIfSafe() {
    // Keep the temp place if it is the current route destination (so it doesn’t vanish mid-route).
    if (tempCrPlace && (routeDestination === tempCrPlace.id || routeDestination?.id === tempCrPlace.id)) return;
    setTempCrPlace(null);
  }

  function dismissPlaceCard() {
    setSelectedPlaceId(null);
    clearTempIfSafe();
  }

  function clearRoute() {
    console.log('[clearRoute] Clearing route');
    lastAppliedRouteOriginRef.current = null;
    setLastMappedDestination(null);
    sharedApproachPendingRef.current = null;
    setRouteAlternatives([]);
    setSelectedRoundTripId(null);
    setNativeRouteId(null);
    setSdkProgress(null);
    setSdkInstruction(null);
    setSimulateSdkNavigation(false);
    
    // Cancel any pending operations
    if (pendingFlushRef.current) {
      pendingFlushRef.current.cancelled = true;
      if (pendingFlushRef.current.timeoutId) {
        clearTimeout(pendingFlushRef.current.timeoutId);
      }
      pendingFlushRef.current = null;
    }
    
    routeRequestId.current += 1;   // invalidate in-flight requests
    activePlanningRequestRef.current = null;
    setIsGeneratingRoute(false);
    
    try {
      // Hide polylines temporarily for visual clearness (extra failsafe for Android)
      setHidePolylines(true);
      
      // Clear all route state - Polyline components stay mounted and update naturally
      setRouteCoords([]);
      setPendingRidePolyline(null);
      setLastEncodedPolyline(null);
      setRoutingActive(false);
      setRouteDestination(null);
      setIsHomeDestination(false);
      setRouteDistanceMeters(null);
      setRouteMeta(null);
      speedLimitProgressRef.current = 0;
      speedLimitDisplayRef.current = { current: null, pending: null, pendingSince: 0 };
      setCurrentSpeedLimitMph(null);
      setManualStartPoint(null);
      setPersistentTravelledPath([]);  // Clear tracked ride polyline
      setHasArrivedAtDestination(false);
      arrivalPolylineLockRef.current = false;
      lastTravelledWaypointRef.current = null;  // Reset last waypoint tracker
      
      // Store timeout ID so we can cancel it if needed
      const timeoutId = setTimeout(() => {
        try {
          console.log('[clearRoute] Restoring polyline visibility');
          setHidePolylines(false);
        } catch (error) {
          console.warn('[clearRoute] Error restoring polylines:', error);
        }
      }, 100);
      
      // Store timeout ID for potential cancellation
      if (pendingFlushRef.current) {
        pendingFlushRef.current.timeoutId = timeoutId;
      }
      
      clearWaypoints();
      routeFittedRef.current = false;
      setCurrentLoadedRouteId(null);

      const hasActiveRide = Boolean(activeRideRef.current);
      if (!hasActiveRide) {
        // Regular route clears should exit Follow Me.
        followUserPrevRef.current = false; // Reset Follow Me transition detector for next route
        followUserStateRef.current = false;
        setFollowUser(false);
      }

      setCurrentStepIndex(0);        // Reset step index
      setRouteSteps([]);
      routeStepsLoggedRef.current = false;

      setNextJunctionDistance(null); // Clear junction distance
      stepProgressRef.current = { lastStepIdx: 0, lastDistToEnd: Infinity, lastProgressMeters: 0, closestStepEndDistance: Infinity }; // Reset step progress tracker
      
      // Cancel any pending instruction display update
      if (pendingDisplayTimeoutRef?.current) {
        clearTimeout(pendingDisplayTimeoutRef.current);
        pendingDisplayTimeoutRef.current = null;
      }
    } catch (error) {
      console.error('[clearRoute] Error during route clearing:', error);
    }
  }

  /**
   * Update route coordinates directly via state
   * 
   * No longer needs complex two-phase flush because Polyline components
   * are no longer remounted (no version-based keys). React updates 
   * coordinates naturally and the native layer responds properly.
   * 
   * Best practice from react-native-maps: Create layer once, update only data.
   */
  function setRouteCoordsWithFlush(newCoords, metadata = {}) {
    console.log('[setRouteCoordsWithFlush] Updating route with', newCoords.length, 'coords');
    
    // Cancel any previous pending operations
    if (pendingFlushRef.current) {
      pendingFlushRef.current.cancelled = true;
      if (pendingFlushRef.current.timeoutId) {
        clearTimeout(pendingFlushRef.current.timeoutId);
      }
      pendingFlushRef.current = null;
    }
    
    // Simple: Just update coordinates. Polyline component stays mounted.
    // React detects coordinates changed and updates native layer properly.
    speedLimitProgressRef.current = 0;
    speedLimitDisplayRef.current = { current: null, pending: null, pendingSince: 0 };
    setCurrentSpeedLimitMph(null);
    setRouteCoords(newCoords);
    
    // Update metadata if provided
    if (metadata.distance !== undefined) {
      setRouteDistanceMeters(metadata.distance);
    }
    if (metadata.steps) {
      const normalizedSteps = normalizeRouteSteps(metadata.steps, newCoords);
      routeStepsLoggedRef.current = false;
      setRouteSteps(normalizedSteps);
    }
  }

  function clearSearch() {
    setIsSearchingGoogle(false);
    setActiveQuery("");
    setGooglePois([]);
    setSearchInput("");
  }

  /* Used for Follow Me mode */

  async function doTextSearch({ query, latitude, longitude, radius = 50000 }) {
    if (!GOOGLE_PLACES_LIVE_SEARCH_ENABLED || !canUseGooglePlacesApi) {
      console.log("[GOOGLE] doTextSearch blocked by global disable or role capability");
      return [];
    }

    const allowGooglePhotos = false;
    const cacheKey = getGoogleTextSearchCacheKey(query, latitude, longitude, radius, allowGooglePhotos);
    const cached = GOOGLE_TEXT_SEARCH_CACHE.get(cacheKey);
    if (cached && Date.now() - cached.createdAt < GOOGLE_TEXT_SEARCH_CACHE_TTL_MS) {
      return cached.results;
    }

    const persistedResults = await readPersistedGoogleTextSearch(cacheKey, GOOGLE_TEXT_SEARCH_CACHE_TTL_MS);
    if (persistedResults) {
      GOOGLE_TEXT_SEARCH_CACHE.set(cacheKey, {
        createdAt: Date.now(),
        results: persistedResults,
      });
      return persistedResults;
    }

    const inflight = GOOGLE_TEXT_SEARCH_INFLIGHT.get(cacheKey);
    if (inflight) {
      return inflight;
    }

    const budget = await checkGoogleTextSearchBudget(user?.uid || 'guest');
    if (!budget.allowed) {
      console.log("[GOOGLE] doTextSearch blocked by daily budget limit", { count: budget.count, limit: GOOGLE_TEXT_SEARCH_DAILY_LIMIT });
      setSearchNotice({
        title: "Daily Google search limit reached",
        message: "Google text search has reached the daily limit. You can still search the Coffee Rider cached places.",
      });
      return [];
    }

    const allowedForTextSearch = await canUseGooglePlacesAccess({
      latitude,
      longitude,
      context: "map_text_search",
    });
    if (!allowedForTextSearch) {
      return [];
    }

    const apiKey = Constants.expoConfig?.extra?.googlePlacesApiKey;
    if (!apiKey) {
      console.log("[GOOGLE] Missing googlePlacesApiKey in Constants.expoConfig.extra");
      return [];
    }
    const fieldMask = [
      "places.id",
      "places.displayName",
      "places.formattedAddress",
      "places.location",
      "places.types",
      "places.rating",
      "places.userRatingCount",
      "places.regularOpeningHours",
    ];

    const requestPromise = (async () => {
      try {
        const res = await fetch("https://places.googleapis.com/v1/places:searchText", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Goog-Api-Key": apiKey,
            "X-Goog-FieldMask": fieldMask.join(","),
          },
          body: JSON.stringify({
            textQuery: query,
            locationBias: {
              circle: {
                center: { latitude, longitude },
                radius,
              },
            },
            maxResultCount: 20,
          }),
          
        });

        const json = await res.json();
        if (!res.ok) {
          console.log("[GOOGLE] text search error:", json?.error || json);
          return [];
        }

        const places = json?.places || [];
        const mappedResults = places
          .map((p) => mapGooglePlace(p, capabilities))
          .filter(p => p && Number.isFinite(p.latitude) && Number.isFinite(p.longitude));

        GOOGLE_TEXT_SEARCH_CACHE.set(cacheKey, {
          createdAt: Date.now(),
          results: mappedResults,
        });
        writePersistedGoogleTextSearch(cacheKey, mappedResults);

        return mappedResults;
      } catch (error) {
        console.log("[GOOGLE] text search fetch error:", error.message);
        throw error; // Propagate to caller for user-facing error message
      } finally {
        GOOGLE_TEXT_SEARCH_INFLIGHT.delete(cacheKey);
      }
    })();

    GOOGLE_TEXT_SEARCH_INFLIGHT.set(cacheKey, requestPromise);
    return requestPromise;
  }

  useEffect(() => {
    if (!postbox) return;

    const timer = setTimeout(() => {
      setPostbox(null);
    }, 3000);

    return () => clearTimeout(timer);
  }, [postbox]);

  useEffect(() => {
    if (!activeQuery || !searchOrigin || !crPlacesLoaded) return;

    let cancelled = false;
    const restrictedToCrSearch = !canUseGooglePlacesApi;
    const crSearchResults = crPlaces.filter((p) => p.source === "cr" && matchesQuery(p, activeQuery));
    const exactCrMatch = crSearchResults.find((p) => isExactMatch(p, activeQuery));

    const focusSearchResultsOnMap = (points) => {
      const coords = points
        .map((p) => ({ latitude: Number(p.latitude ?? p.lat), longitude: Number(p.longitude ?? p.lng) }))
        .filter((c) => Number.isFinite(c.latitude) && Number.isFinite(c.longitude));
      if (!coords.length) return;

      if (coords.length === 1) {
        if (useTomTomMap) {
          setTomTomCameraTarget(previous => ({
            latitude: coords[0].latitude,
            longitude: coords[0].longitude,
            zoom: RECENTER_ZOOM,
            heading: 0,
            pitch: 0,
            requestId: (previous?.requestId || 0) + 1,
          }));
        } else {
          mapRef.current?.animateCamera({ center: coords[0] }, { duration: 600 });
        }
        return;
      }

      if (useTomTomMap) {
        const latitudes = coords.map((c) => c.latitude);
        const longitudes = coords.map((c) => c.longitude);
        const minLat = Math.min(...latitudes), maxLat = Math.max(...latitudes);
        const minLng = Math.min(...longitudes), maxLng = Math.max(...longitudes);
        // span = 360 / 2^zoom (mirrors the native camera-change zoom math)
        const span = Math.max(maxLat - minLat, maxLng - minLng, 0.005);
        const zoom = Math.max(3, Math.min(16, Math.log2(360 / span) - 1.2));
        setTomTomCameraTarget(previous => ({
          latitude: (minLat + maxLat) / 2,
          longitude: (minLng + maxLng) / 2,
          zoom,
          heading: 0,
          pitch: 0,
          requestId: (previous?.requestId || 0) + 1,
        }));
      } else if (mapRef.current) {
        mapRef.current.fitToCoordinates(coords, {
          edgePadding: { top: 80, right: 80, bottom: 80, left: 80 },
          animated: true,
        });
      }
    };

    const finishWithResults = (results) => {
      if (cancelled) return;

      const mergedResults = mergePlaceSearchResults(crPlacesRef.current, activeQuery, results);
      const exactMatches = mergedResults.filter((place) => isExactMatch(place, activeQuery));
      const exactGoogleMatches = results.filter((place) => isExactMatch(place, activeQuery));
      const exactMatch = mergedResults.length === 1 && exactMatches.length === 1
        ? exactMatches[0]
        : exactMatches.length === 0 && mergedResults.length === 1 && exactGoogleMatches.length === 1
          ? mergedResults[0]
          : null;

      if (exactMatch && (useTomTomMap || mapRef.current)) {
        if (exactMatch.source === "cr" || exactMatch.source === "google") {
          setSelectedPlaceId(exactMatch.id);
        }
        if (useTomTomMap) {
          setTomTomCameraTarget(previous => ({
            latitude: exactMatch.latitude,
            longitude: exactMatch.longitude,
            zoom: RECENTER_ZOOM,
            heading: 0,
            pitch: 0,
            requestId: (previous?.requestId || 0) + 1,
          }));
          return true;
        }
        mapRef.current.animateCamera(
          {
            center: {
              latitude: exactMatch.latitude,
              longitude: exactMatch.longitude,
            },
          },
          { duration: 600 }
        );
        return true;
      }

      // No exact match: zoom out to show all near matches without opening a card.
      focusSearchResultsOnMap(mergedResults);

      return false;
    };

    if (restrictedToCrSearch) {
      console.log("[SEARCH] Google text search blocked by role capability; running CR-only search");
      setGooglePois([]); // ensure no stale Google results linger
      setSearchNotice({
        title: "Google search limited",
        message: "Google text search is available to Pro/Admin users only. Free users can search Coffee Rider cached places.",
      });
      finishWithResults([]);
    } else {
      setSearchNotice(null);
    }

    trackUsageEventSafe("search", "search_query", {
      cooldownMs: 800,
      meta: {
        restrictedToCrSearch,
        queryLength: String(activeQuery || "").length,
      },
    });

    async function run() {
      const { latitude, longitude, latitudeDelta } = searchOrigin;

      const radius =
        latitudeDelta < 0.03 ? 15000 :
        latitudeDelta < 0.08 ? 30000 :
        50000;

      // A raw exact title match is enough on its own; no Google prompt.
      const rawExactCrMatches = crSearchResults.filter((p) => isRawExactMatch(p, activeQuery));
      if (rawExactCrMatches.length === 1 && crSearchResults.length === 1) {
        finishWithResults([]);
        return;
      }

      if (restrictedToCrSearch) {
        finishWithResults([]);
        return;
      }

      const runGoogleSearch = async () => {
        if (cancelled) return;
        setIsSearchingGoogle(true);
        try {
          const results = await doTextSearch({
            query: activeQuery,
            latitude,
            longitude,
            radius,
            capabilities,
          });

          if (cancelled) return;

          setGooglePois(results);
          finishWithResults(results);
        } catch (error) {
          if (cancelled) return;
          console.log("[SEARCH] Google search failed:", error.message);
          setGooglePois([]);
          finishWithResults([]);
        } finally {
          if (!cancelled) setIsSearchingGoogle(false);
        }
      };

      // Small-word and partial matches are shown on the map, but Google
      // search is still offered for wider coverage.
      if (exactCrMatch || crSearchResults.length) {
        finishWithResults([]);
      }

      const nearMatchNote = exactCrMatch
        ? `Found “${exactCrMatch.title || exactCrMatch.name}” on Coffee Rider.`
        : crSearchResults.length
          ? `Coffee Rider has ${crSearchResults.length} near match${crSearchResults.length === 1 ? "" : "es"} on the map.`
          : `No exact Coffee Rider match was found for “${activeQuery}”.`;

      Alert.alert(
        "Search Google too?",
        `${nearMatchNote} Search Google places as well?`,
        [
          { text: "Not now", style: "cancel", onPress: () => finishWithResults([]) },
          { text: "Search Google", onPress: runGoogleSearch },
        ]
      );
    }

    run();
    return () => {
      cancelled = true;
      setIsSearchingGoogle(false);
    };
  }, [activeQuery, searchOrigin, canUseGooglePlacesApi, crPlacesLoaded]);

  useEffect(() => {
    
    if (skipNextRebuildRef.current) {
      skipNextRebuildRef.current = false;
      return;
    }
    if (routeClearedByUser) {
      return;
    }
    if (isLoadingSavedRouteRef.current) {
      return;
    }
    if (followUser) {
      return;
    }
    if (!userLocation) {
      return;
    }

    const hasOnlyManualStart = manualStartPoint && !routeDestination && waypoints.length === 1 &&
      isSameRoutePoint(waypoints[0], manualStartPoint);
    const hasInputs = !hasOnlyManualStart && (routeDestination !== null || waypoints.length > 0);

    if (!hasInputs) {
      if (routeCoords.length > 0) {
        setRouteCoords([]);
        setRouteVersion(v => v + 1);  // Ensure old Polyline components unmount
      }
      return;
    }

    const routePreferencesSignature = JSON.stringify({
      routeType: userRouteType,
      hilliness: customHilliness,
      windingness: customWindingness,
      avoids: avoidOptions,
    });
    const routePreferencesChanged = routePreferencesSignature !== lastRoutePreferencesRef.current;
    
    // Helper to safely get lat/lng from waypoint (handles both naming conventions)
    const getWpCoords = (wp) => ({
      lat: wp?.lat ?? wp?.latitude,
      lng: wp?.lng ?? wp?.longitude,
    });
    
    // If waypoints changed, always rebuild (ignore distance threshold)
    const waypointsChanged = waypoints.length !== lastWaypoints.current.length ||
      waypoints.some((wp, idx) => {
        const lastWp = lastWaypoints.current[idx];
        if (!lastWp) return true;
        const wpCoords = getWpCoords(wp);
        const lastWpCoords = getWpCoords(lastWp);
        return wpCoords.lat !== lastWpCoords.lat || wpCoords.lng !== lastWpCoords.lng;
      });
    
    if (waypoints.length === lastWaypoints.current.length) {
      waypoints.forEach((wp, idx) => {
        const lastWp = lastWaypoints.current[idx];
        if (!lastWp) {
          console.log(`    [${idx}] No previous waypoint`);
        } else {
          const wpCoords = getWpCoords(wp);
          const lastWpCoords = getWpCoords(lastWp);
          if (wpCoords.lat !== lastWpCoords.lat || wpCoords.lng !== lastWpCoords.lng) {
            console.log(`    [${idx}] Coords differ: (${wpCoords.lat?.toFixed(5) ?? 'null'}, ${wpCoords.lng?.toFixed(5) ?? 'null'}) vs (${lastWpCoords.lat?.toFixed(5) ?? 'null'}, ${lastWpCoords.lng?.toFixed(5) ?? 'null'})`);
          } else {
            console.log(`    [${idx}] Same coords`);
          }
        }
      });
    }
    
    // If manual start point was cleared (Follow Me transition), always rebuild
    const manualStartPointCleared = lastManualStartPointRef.current !== null && manualStartPoint === null;
    
    // GUARD: If user is still on the existing polyline heading the correct direction, don't rebuild
    // This prevents unnecessary reroutes when GPS accuracy changes slightly but user is still on track
    if (!routePreferencesChanged && !waypointsChanged && !manualStartPointCleared && routeCoords.length > 0) {
      // Check if user is within 50m of any point on the polyline and heading forward
      let nearestDistance = Infinity;
      let nearestIndex = -1;
      
      // Find nearest point on polyline to user
      for (let i = 0; i < routeCoords.length; i++) {
        const dist = distanceBetween(userLocation, routeCoords[i]);
        if (dist < nearestDistance) {
          nearestDistance = dist;
          nearestIndex = i;
        }
      }
      
      // If user is within 50m of the polyline and we've already traveled some of it
      if (nearestDistance < 50 && nearestIndex > 0) {
        // User is still on the polyline, likely just GPS noise or slight jitter
        // Don't rebuild - prevents yellow flash and unnecessary route recalculation
        return;
      }
    }
    
    // Check if user has moved far enough to warrant a route rebuild
    // This prevents excessive API calls from GPS noise (small accuracy variations)
    // Skip the movement threshold when any route preference, stop, or origin changed.
    if (!routePreferencesChanged && !waypointsChanged && !manualStartPointCleared && lastRouteBuildLocationRef.current) {
      const distanceMoved = distanceBetween(lastRouteBuildLocationRef.current, manualStartPoint || userLocation);
      if (distanceMoved < MIN_ROUTE_REBUILD_DISTANCE_METERS) {
        return; // Skip rebuild if movement is less than threshold
      }
    }

    const requestId = ++routeRequestId.current;
    // Background rebuild from a new location: refresh the polyline without
    // re-fitting the camera, so the user can keep browsing the map.
    buildRoute({ requestId, skipCameraFit: true }).catch(error => {
      console.warn('[MAP_EFFECT] buildRoute error:', error);
      // Error already handled as toast in buildRoute, no need to display again
    });
  }, [routeDestination, waypoints, routeClearedByUser, userLocation, userRouteType, customHilliness, customWindingness, avoidOptions, manualStartPoint]);

  /* ------------------------------------------------------------ */
  /* TOP 20 SELECTOR                                               */
  /* ------------------------------------------------------------ */

  const paddedRegion = useMemo(() => expandRegion(mapRegion, 1.4), [mapRegion]);

  const crMarkers = useMemo(() => {
    if (!paddedRegion) return [];

    let list = crPlaces.filter((p) => inRegion(p, paddedRegion));

    // If sponsor filter is active, include ALL sponsored places even if outside region
    if (appliedFilters.sponsor) {
      const sponsoredPlaces = crPlaces.filter(p => sponsoredPlaceIds.has(p.id));
      // Add any sponsored places that weren't in the region-filtered list
      sponsoredPlaces.forEach(sp => {
        if (!list.find(p => p.id === sp.id)) {
          console.log("[SPONSOR_FILTER] Adding sponsored place (outside region):", sp.id, sp.title);
          list = [...list, sp];
        }
      });
    }

    if (
      appliedFilters.suitability.size ||
      appliedFilters.categories.size ||
      appliedFilters.amenities.size ||
      appliedFilters.openNow ||
      appliedFilters.bikeBrew ||
      appliedFilters.chatable ||
      appliedFilters.sponsor
    ) {
      console.log("[SPONSOR_FILTER] Filter active - sponsored places in list:", Array.from(sponsoredPlaceIds));
      
      list = list.filter((p) => {
        // Check sponsor filter first
        if (appliedFilters.sponsor) {
          const isSponsored = sponsoredPlaceIds.has(p.id);
          console.log("[SPONSOR_FILTER] Place", p.id, p.title, "- sponsored:", isSponsored);
          // Only show place if it's in the sponsored list
          if (!isSponsored) {
            return false;
          }
        }
        // Then check other filters
        return applyFilters(p, appliedFilters);
      });
    }

    // Visited filter — mode: any (default), show (only visited), hide (exclude visited)
    if (appliedFilters.visited === 'show') {
      list = list.filter((p) => visitedPlaceIds.has(p.id));
    } else if (appliedFilters.visited === 'hide') {
      list = list.filter((p) => !visitedPlaceIds.has(p.id));
    }

    return list;
  }, [
    crPlaces,
    paddedRegion,
    appliedFilters,
    sponsoredPlaceIds,
    visitedPlaceIds,
  ]);

  const searchMarkers = useMemo(() => {
    if (!activeQuery) return [];
    let combined = mergePlaceSearchResults(crPlaces, activeQuery, googlePois);

    combined = combined.filter((p) => applyFilters(p, appliedFilters, { allowUnknownGoogle: true }));

    if (appliedFilters.visited === 'show') {
      combined = combined.filter((p) => visitedPlaceIds.has(p.id));
    } else if (appliedFilters.visited === 'hide') {
      combined = combined.filter((p) => !visitedPlaceIds.has(p.id));
    }

    return combined;
  }, [googlePois, crPlaces, activeQuery, appliedFilters, visitedPlaceIds]);

  const tomTomMapPlaces = useMemo(() => {
    const visiblePlaces = activeQuery ? searchMarkers : crMarkers;
    const markers = visiblePlaces.map((place) => {
      const category = place.category || "unknown";
      const isCr = place.source === "cr" && !place._temp;
      const isTemp = Boolean(place._temp);
      const isSponsor = sponsoredPlaceIds.has(place.id);
      const exactMatch = Boolean(activeQuery && isExactMatch(place, activeQuery));
      const markerMode = exactMatch
        ? (isCr ? "searchCRExact" : "searchGoogleExact")
        : activeQuery
          ? (isCr ? "searchCRPartial" : "searchGooglePartial")
          : isSponsor
            ? "sponsor"
            : isCr
              ? "cr"
              : isTemp
                ? "temp"
                : "default";
      const stylesByMode = {
        sponsor: { fill: theme.colors.accentMid, circle: theme.colors.accentLight, stroke: "#A855F7" },
        searchCRExact: { fill: "#FFD700", circle: "#FFA500", stroke: theme.colors.danger },
        searchCRPartial: { fill: theme.colors.accentMid, circle: theme.colors.accentLight, stroke: theme.colors.accentDark },
        searchGoogleExact: { fill: theme.colors.primaryMid, circle: theme.colors.accentMid, stroke: theme.colors.danger },
        searchGooglePartial: { fill: theme.colors.primaryMid, circle: theme.colors.primaryLight, stroke: theme.colors.accentDark },
        cr: { fill: theme.colors.accentMid, circle: theme.colors.accentLight, stroke: theme.colors.accentDark },
        temp: { fill: theme.colors.primaryMid, circle: theme.colors.accentDark, stroke: theme.colors.primaryDark },
        default: { fill: theme.colors.primaryMid, circle: theme.colors.accentDark, stroke: theme.colors.primaryDark },
      };
      const markerStyle = stylesByMode[markerMode];
      const iconName = getIconForCategory(category);
      return {
        id: String(place.id),
        title: place.title || place.name || "Coffee Rider place",
        latitude: Number(place.latitude),
        longitude: Number(place.longitude),
        iconGlyph: MaterialCommunityIcons.glyphMap[iconName] || MaterialCommunityIcons.glyphMap["map-marker"],
        iconColor: "#000000",
        fillColor: markerStyle.fill,
        circleColor: markerStyle.circle,
        strokeColor: markerStyle.stroke,
        visited: visitedPlaceIds.has(place.id),
      };
    });
    if (routeDestination?.latitude != null && routeDestination?.longitude != null) {
      markers.push({
        id: `route-destination-${routeDestination.id || "active"}`,
        title: routeDestination.title || routeDestination.name || "Destination",
        latitude: Number(routeDestination.latitude),
        longitude: Number(routeDestination.longitude),
        iconGlyph: MaterialCommunityIcons.glyphMap["flag-checkered"],
        iconColor: "#000000",
        fillColor: theme.colors.primary,
        circleColor: theme.colors.accentMid,
        strokeColor: theme.colors.danger,
      });
    }
    waypoints.forEach((waypoint, index) => {
      markers.push({
        id: `route-waypoint-${index}`,
        title: waypoint.title || waypoint.name || `Waypoint ${index + 1}`,
        latitude: Number(waypoint.latitude),
        longitude: Number(waypoint.longitude),
        iconGlyph: MaterialCommunityIcons.glyphMap["map-marker-star"],
        iconColor: "#000000",
        fillColor: theme.colors.accentMid,
        circleColor: theme.colors.accentLight,
        strokeColor: theme.colors.accentDark,
      });
    });
    return markers.filter((marker) => Number.isFinite(marker.latitude) && Number.isFinite(marker.longitude));
  }, [activeQuery, searchMarkers, crMarkers, routeDestination, waypoints, theme, sponsoredPlaceIds, visitedPlaceIds]);

  const selectedPlace = useMemo(() => {
    if (!selectedPlaceId) {
      return null;
    }

    // 0️⃣ Place loaded via route params (e.g., from Calendar)
    if (loadedPlaceFromRoute && loadedPlaceFromRoute.id === selectedPlaceId) {
      return loadedPlaceFromRoute;
    }

    // 1️⃣ Newly created place
    if (newlyCreatedPlace && newlyCreatedPlace.id === selectedPlaceId) {
      return newlyCreatedPlace;
    }

    // 2️⃣ Temp Google-promoted place
    if (tempCrPlace && tempCrPlace.id === selectedPlaceId) {
      return tempCrPlace;
    }

    // 3️⃣ CR place
    const crPlace = crMarkers.find(p => p.id === selectedPlaceId);
    if (crPlace) {
      const googleMatch = crPlace.googlePlaceId
        ? searchMarkers.find(
            g =>
              g.source === "google" &&
              g.id === crPlace.googlePlaceId
          )
        : null;

      return {
        ...crPlace,
        googlePhotoRefs: googleMatch?.googlePhotoRefs ?? [],
        googleRating: googleMatch?.rating ?? crPlace.googleRating,
        googleUserRatingsTotal:
          googleMatch?.userRatingsTotal ?? crPlace.googleUserRatingsTotal,
        regularOpeningHours:
          googleMatch?.regularOpeningHours ?? crPlace.regularOpeningHours,
        utcOffsetMinutes:
          googleMatch?.utcOffsetMinutes ?? crPlace.utcOffsetMinutes ?? null,
      };
    }

    // 4️⃣ Google-only place
    return searchMarkers.find(p => p.id === selectedPlaceId) || null;
  }, [selectedPlaceId, crMarkers, searchMarkers, tempCrPlace, newlyCreatedPlace, loadedPlaceFromRoute]);

  const placeRouteActionsReady = !isGeneratingRoute && routeCoords.length > 1 &&
    isSameRoutePoint(routeDestination || waypoints[waypoints.length - 1], lastMappedDestination);

  useEffect(() => {
    if (!selectedPlace || !userLocation || followUser || activeRide || !capabilities.canCreateRoutes) return;
    if (routeCoords.length > 1) return;
    let cancelled = false;
    const scheduledRequestId = routeRequestId.current;
    const timer = setTimeout(() => {
      handleRoute(selectedPlace, { background: true, shouldPrepare: () => !cancelled && routeRequestId.current === scheduledRequestId }).catch(error => {
        console.warn('[PlaceCard] Background route preparation failed:', error?.message || error);
      });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [selectedPlace?.id, Boolean(userLocation), followUser, activeRide?.rideId, capabilities.canCreateRoutes]);

  /* ------------------------------------------------------------ */
  /* ROUTING                                                      */
  /* ------------------------------------------------------------ */

  async function applyRouteDrag(pressedPoint, droppedPoint) {
    if (followUser || activeRide || followUserStateRef.current || activeRideRef.current || routeDragSelectedPlaceRef.current || routeDragPlanningRef.current || isGeneratingRoute) return;
    if (!requireAdvancedRoutingAccess('add waypoints and multi-stop routes')) return;
    const insertion = prepareRouteWaypointInsertion({
      route: routeCoords,
      waypoints,
      pressedPoint,
      droppedPoint,
      hasDestination: Boolean(routeDestination),
      maximumDistanceMeters: Infinity,
    });
    if (!insertion) {
      Alert.alert('Unable to edit route', 'Choose a clear section of the route and try again.');
      return;
    }

    routeDragPlanningRef.current = true;
    const previousRequestId = routeRequestId.current;
    try {
      const routeLimit = await enforceDailyRoutePlanLimit();
      if (!routeLimit || routeRequestId.current !== previousRequestId || followUserStateRef.current || activeRideRef.current || routeDragSelectedPlaceRef.current || routeDragWaypointsRef.current !== waypoints) return;
      const requestId = ++routeRequestId.current;
      const shouldApply = () => routeRequestId.current === requestId && !followUserStateRef.current && !activeRideRef.current && !routeDragSelectedPlaceRef.current && routeDragWaypointsRef.current === waypoints;
      const mapped = await buildRoute({
        requestId,
        waypointsOverride: insertion.waypoints,
        destinationOverride: routeDestination,
        skipCameraFit: true,
        shouldApply,
      });
      if (!mapped || !shouldApply()) return;
      skipNextRebuildRef.current = true;
      insertWaypoint(insertion.waypoint, insertion.index);
    } catch (error) {
      console.warn('[RouteDrag] Unable to update route:', error?.message || error);
      Alert.alert('Unable to edit route', 'The route could not be updated. Please try again.');
    } finally {
      routeDragPlanningRef.current = false;
    }
  }

  async function addPlaceAsStop(place) {
    if (!placeRouteActionsReady || followUser || activeRide || followUserStateRef.current || activeRideRef.current || routeDragPlanningRef.current) return;
    if (!requireAdvancedRoutingAccess('add waypoints and multi-stop routes')) return;
    const coordinate = normalizeCoord(place);
    const destination = routeDestination || waypoints[waypoints.length - 1];
    if (!coordinate || isSameRoutePoint(coordinate, destination) || waypoints.some(point => isSameRoutePoint(point, coordinate))) return;

    const waypoint = { ...coordinate, title: place.title || place.name || 'Dropped pin', source: place.source || 'manual' };
    const index = routeDestination ? waypoints.length : Math.max(0, waypoints.length - 1);
    const updatedWaypoints = [...waypoints];
    updatedWaypoints.splice(index, 0, waypoint);
    const requestId = ++routeRequestId.current;
    const selectedId = selectedPlaceId;
    const shouldApply = () => routeRequestId.current === requestId && !followUserStateRef.current && !activeRideRef.current &&
      (!routeDragSelectedPlaceRef.current || routeDragSelectedPlaceRef.current === selectedId) && routeDragWaypointsRef.current === waypoints;

    routeDragPlanningRef.current = true;
    try {
      const mapped = await buildRoute({ requestId, waypointsOverride: updatedWaypoints, destinationOverride: routeDestination, skipCameraFit: true, shouldApply });
      if (!mapped || !shouldApply()) return;
      skipNextRebuildRef.current = true;
      insertWaypoint(waypoint, index);
      dismissPlaceCard();
    } catch (error) {
      console.warn('[PlaceCard] Unable to add stop:', error?.message || error);
      Alert.alert('Unable to add stop', 'The route could not be updated. Please try again.');
    } finally {
      routeDragPlanningRef.current = false;
    }
  }

  async function handleRoute(place, { background = false, shouldPrepare = () => true, showRouteActions = false } = {}) {
    if (!capabilities.canCreateRoutes) {
      showProUpgradeMessage('create routes');
      return;
    }

    const routeLimit = await enforceDailyRoutePlanLimit();
    if (!routeLimit || !shouldPrepare()) {
      return;
    }

    if (showRouteActions) {
      setSelectedPlaceId(null);
    }
    routeRequestId.current += 1;
    const requestId = routeRequestId.current;

    isLoadingSavedRouteRef.current = false;
    setRoutingActive(true);
    
    // Use unified route structure logic
    const structure = determineRouteAction(place, {
      currentStart: manualStartPoint,
      currentWaypoints: waypoints || [],
      currentDestination: background ? null : routeDestination,
      currentUserLocation: userLocation,
      isExplicitStart: false,
      isExplicitDestination: true,
    });

    // Update UI state for persistence
    if (background) skipNextRebuildRef.current = true;
    updateRouteUIState(structure);
    
    // Fit the newly chosen route immediately, even when it replaces an
    // existing polyline (background location rebuilds must not re-fit).
    if (!background) routeFittedRef.current = false;

    // Build route with explicit structure (don't rely on state being updated)
    console.log('[handleRoute] Building with explicit structure');
    const routeMapped = await buildRoute({ 
      waypointsOverride: structure.waypoints,
      destinationOverride: structure.destination,
      requestId,
      skipCameraFit: background,
    });
  }

  function getActiveDestination() {
    if (!routeDestination) return null;

    // 1️⃣ Temp promoted Google place
    if (tempCrPlace?.id === routeDestination) {
      return tempCrPlace;
    }

    // 2️⃣ Any CR place (NOT region-filtered)
    const cr = crPlaces.find(p => p.id === routeDestination);
    if (cr) return cr;

    // 3️⃣ Fallback: selectedPlace (edge safety)
    if (selectedPlace?.id === routeDestination) {
      return selectedPlace;
    }

    return null;
  }

  /* ================================================================ */
  /* ROUTING ARCHITECTURE (Unified Flow - Nov 2024)                 */
  /* ================================================================ */
  /* 
   * ALL routing now flows through a single path to eliminate bugs:
   * 
   *  User Action
   *      ↓
   *  buildRoute() ← convenience wrapper, handles state setup
   *      ↓
   *  mapRoute() ← core routing, validates params + state updates
   *      ↓
   *  fetchRoute() ← single source of truth
   *      ├─ Check cache (if enabled via useCache param)
   *      ├─ Call TomTom/Google API (based on vehicle type)
   *      └─ Cache result (if enabled)
   *
   * Key Benefits:
   * - Bug fixes only need to happen once (in fetchRoute)
   * - Parameter changes (like travelMode in cache key) only happen once
   * - No divergent routing logic = no conflicting state
   * - Colors derived from userTravelMode, not separate flags
   * - Tests can mock one point (fetchRoute) instead of multiple
   *
   * Cache Control:
   * - Normal routes: useCache=true (optimization)
   * - Follow Me: useCache=false (via skipFitToView=true in mapRoute)
   * - AutoReroute: useCache=false (via skipFitToView=true in mapRoute)
   * - Refresh: useCache=false (explicit in handleRefreshRouteToNextWaypoint)
   */

  /**
   * Core routing function that takes explicit parameters
   * Does not depend on component state - all inputs are passed in
   * Returns true if route was successfully mapped and displayed
   */
  function cancelSharedRideApproach() {
    const pending = sharedApproachPendingRef.current;
    sharedApproachPendingRef.current = null;
    if (!pending || pending.requestId !== routeRequestId.current) return;
    routeRequestId.current += 1;
    setRouteSteps(pending.steps);
  }

  async function buildSharedRideApproach(position) {
    const shared = { polyline: routeCoords, steps: routeSteps };
    const requestId = ++routeRequestId.current;
    sharedApproachPendingRef.current = { requestId, steps: shared.steps };
    setRouteSteps([]);
    setNextJunctionDistance(null);
    try {
      const approach = await fetchRoute({
        origin: normalizeCoord(position),
        destination: shared.polyline[0],
        waypoints: [],
        travelMode: userTravelMode,
        routeType: userRouteType,
        routeTypeMap,
        customHilliness,
        customWindingness,
        avoidMotorways,
        avoidOptions,
        useCache: false,
        includeAlternatives: false,
      });
      if (requestId !== routeRequestId.current) return;
      sharedApproachPendingRef.current = null;
      if (!followUserStateRef.current) {
        setRouteSteps(shared.steps);
        return;
      }
      const combined = combineSharedRouteApproach(approach, shared, distanceBetweenMeters);
      const approachDistance = approach.distanceMeters ?? approach.distance ?? 0;
      const approachDuration = approach.durationSeconds ?? approach.duration ?? 0;
      const distance = (routeMeta?.distanceMeters ?? 0) + approachDistance;
      setNativeRouteId(null);
      setRouteCoordsWithFlush(combined.polyline, { distance, steps: combined.steps });
      setRouteMeta({
        distanceMeters: distance,
        durationSeconds: routeMeta?.durationSeconds == null ? null : routeMeta.durationSeconds + approachDuration,
        speedLimits: [],
      });
      setLastEncodedPolyline(combined.polyline);
      setCurrentStepIndex(0);
      stepProgressRef.current = { lastStepIdx: 0, lastDistToEnd: Infinity, lastProgressMeters: 0, closestStepEndDistance: Infinity };
    } catch (error) {
      if (requestId === routeRequestId.current) {
        sharedApproachPendingRef.current = null;
        setRouteSteps(shared.steps);
        if (followUserStateRef.current) {
          followUserStateRef.current = false;
          setFollowUser(false);
          setPostbox({ type: 'error', title: 'Unable to start ride', message: 'Unable to plan a route to the ride start. Please try again.' });
        }
      }
      throw error;
    }
  }

  async function mapRoute({
    origin,
    waypoints: waypointsList,
    destination,
    travelMode,
    routeType,
    avoidMotorways: avoidMotorwaysOverride = avoidMotorways,
    avoidOptions: avoidOptionsOverride = avoidOptions,
    requestId,
    skipFitToView = false, // Don't auto-center when in Follow Me mode
    skipCameraFit = false, // Background rebuilds: update the polyline without moving the camera
    vehicleHeading = null, // User's current heading in degrees (0-359), used for rerouting
    shouldApply = null,
  } = {}) {
    if (!origin) {
      console.log("[mapRoute] No origin provided");
      return false;
    }

    // Determine final destination
    let finalDestination = null;
    
    if (destination) {
      finalDestination = normalizeCoord(destination);
      if (!finalDestination) {
        console.error('[mapRoute] Failed to normalize destination coordinates:', destination);
        return false;
      }
    } else if (waypointsList.length > 0) {
      finalDestination = normalizeCoord(waypointsList[waypointsList.length - 1]);
      if (!finalDestination) {
        console.error('[mapRoute] Failed to normalize last waypoint coordinates');
        return false;
      }
    }

    if (!finalDestination) {
      console.error('[mapRoute] No valid final destination');
      return false;
    }

    // Determine intermediates
    let intermediates = [];
    if (destination) {
      // Only user-added waypoints go in intermediates; destination will be final
      intermediates = waypointsList;
    } else if (waypointsList.length > 0) {
      // No explicit destination, so all but the last waypoint are intermediates
      intermediates = waypointsList.slice(0, -1);
    }

    // Normalize intermediates
    const normalizedIntermediates = omitReachedRouteStart(origin, intermediates, distanceBetweenMeters)
      .map(wp => normalizeCoord(wp))
      .filter(wp => wp !== null);
    
    // Validate origin
    const startCoord = normalizeCoord(origin);
    if (!startCoord) {
      console.error('[mapRoute] Failed to normalize origin:', origin);
      return false;
    }

    // Try cache first if offline or as optimization
    // BUT: Always skip cache for Follow Me or AutoReroute (skipFitToView=true)
    // to ensure we get a fresh route with the correct travel mode and current location
    const useCache = !skipFitToView && !followUser;
    
    // Use unified routing engine
    let result;
    const planningToken = !skipFitToView && !followUser ? Symbol('route-planning') : null;
    if (planningToken) {
      activePlanningRequestRef.current = planningToken;
      setIsGeneratingRoute(true);
    }
    try {
      result = await fetchRoute({
        origin: startCoord,
        destination: finalDestination,
        waypoints: normalizedIntermediates,
        travelMode,
        routeType,
        routeTypeMap,
        useCache,
        includeAlternatives: !skipFitToView && !isNavigationMode,
        customHilliness,
        customWindingness,
        avoidMotorways: avoidMotorwaysOverride,
        avoidOptions: intermediates.some(isRoundTripWaypoint)
          ? { ...avoidOptionsOverride, alreadyUsedRoads: true }
          : avoidOptionsOverride,
        vehicleHeading, // Pass heading to prevent backward rerouting
      });
    } catch (error) {
      if (requestId != null && requestId !== routeRequestId.current) return false;
      console.warn('[mapRoute] Error fetching route:', error.message);
      const isUnauthorized = /\b401\b|unauthorized/i.test(error.message || "");
      const routeProvider = travelMode === "pedestrian" || travelMode === "bike" ? "Google Directions" : "TomTom Routing";
      const routeErrorMessage = isUnauthorized
        ? routeProvider === "TomTom Routing"
          ? "TomTom Navigation SDK route planning failed with 401. Confirm this Android build was compiled with TOMTOM_NAVIGATION_SDK_KEY_ANDROID."
          : "Google Directions rejected its platform API key (401). Check the Android Google Maps key restrictions and confirm the Directions API is enabled."
        : `Unable to fetch route: ${error.message}`;
      setPostbox({
        type: 'error',
        title: 'Routing error',
        message: routeErrorMessage,
      });

      if (Platform.OS === 'android') {
        ToastAndroid.show(routeErrorMessage, ToastAndroid.LONG);
      }
      return false;
    } finally {
      if (planningToken && activePlanningRequestRef.current === planningToken) {
        activePlanningRequestRef.current = null;
        setIsGeneratingRoute(false);
      }
    }

    if (!result) {
      console.log("[mapRoute] Result is null, returning");
      return false;
    }

    // Check if this result is still relevant (request ID hasn't changed)
    if (requestId != null && requestId !== routeRequestId.current) {
      console.log("[mapRoute] Request ID mismatch - expected:", routeRequestId.current, "got:", requestId, "- discarding stale result");
      return false;
    }
    if (shouldApply && !shouldApply()) return false;

    if (!result?.polyline) {
      console.log("[mapRoute] No polyline in result");
      return false;
    }

    // Simplify polyline for rendering
    const decoded = result.polyline;
    const simplifiedRaw = simplifyPolyline(decoded, 0.00001); // ~1m tolerance for detailed road tracing
    const simplified = (simplifiedRaw || []).filter(
      (pt) => pt && Number.isFinite(pt.latitude) && Number.isFinite(pt.longitude)
    );
    console.log("[mapRoute] Decoded", decoded.length, "points, simplified to", simplified.length, "valid points");

    if (simplified.length < 2) {
      console.warn('[mapRoute] Route polyline invalid after filtering, aborting route apply');
      setPostbox({
        type: 'error',
        title: 'Routing error',
        message: 'Route data was incomplete. Please retry when signal improves.',
      });
      return false;
    }
    setLastMappedDestination(finalDestination);
    lastAppliedRouteOriginRef.current = {
      ...startCoord,
      accuracy: Number.isFinite(origin?.accuracy) ? origin.accuracy : null,
    };
    
    // DEBUG: Log the start and end points of the polyline
    if (simplified.length > 0) {
      const first = simplified[0];
      const last = simplified[simplified.length - 1];
      console.log("[mapRoute] POLYLINE START:", Number(first.latitude).toFixed(6), Number(first.longitude).toFixed(6));
      console.log("[mapRoute] POLYLINE END:", Number(last.latitude).toFixed(6), Number(last.longitude).toFixed(6));
      if (Number.isFinite(finalDestination?.latitude) && Number.isFinite(finalDestination?.longitude)) {
        console.log("[mapRoute] DESTINATION:", Number(finalDestination.latitude).toFixed(6), Number(finalDestination.longitude).toFixed(6));
      }
      
      // Check distance from end of polyline to destination
      if (Number.isFinite(finalDestination?.latitude) && Number.isFinite(finalDestination?.longitude)) {
        const endDist = Math.sqrt(
          Math.pow((last.latitude - finalDestination.latitude) * 111000, 2) +
          Math.pow((last.longitude - finalDestination.longitude) * 111000 * Math.cos(finalDestination.latitude * Math.PI / 180), 2)
        );
        console.log("[mapRoute] Distance from polyline end to destination (meters):", endDist.toFixed(1));
      }
    }
    
    // Get distance value
    const distance = result.distanceMeters ?? result.distance;
    const alternatives = Array.isArray(result.alternatives) && result.nativeRouteId
      ? [
          {
            nativeRouteId: result.nativeRouteId,
            label: result.label || 'Route 1',
            distance,
            duration: result.durationSeconds ?? result.duration,
            routeFingerprint: result.routeFingerprint,
          },
          ...result.alternatives,
        ]
      : [];
    setRouteAlternatives(alternatives);
    
    // Use flush mechanism to prevent Android polyline ghosting
    setNativeRouteId(result.nativeRouteId || null);
    setHasArrivedAtDestination(false);
    setRouteCoordsWithFlush(simplified, {
      distance: distance,
      steps: result.steps ?? [],
    });
    
    setRouteMeta({
      distanceMeters: distance,
      durationSeconds: result.durationSeconds ?? result.duration,
      speedLimits: result.speedLimits ?? [],
    });
    
    setCurrentStepIndex(0);
    stepProgressRef.current = { lastStepIdx: 0, lastDistToEnd: Infinity, lastProgressMeters: 0, closestStepEndDistance: Infinity };

    // Auto-fit view if not in Follow Me and not already fitted
    if (!skipFitToView && !skipCameraFit && !routeFittedRef.current && !followUser) {
      routeFittedRef.current = true;
      setRouteFitRequestId((id) => id + 1);
      mapRef.current?.fitToCoordinates(simplified, {
        edgePadding: { top: 80, right: 80, bottom: 80, left: 80 },
        animated: true,
      });
    }
    
    setLastEncodedPolyline(result.polyline);
    await debugLog("ROUTE_BUILT", `Route built: ${simplified.length} points, ${(distance / 1000).toFixed(1)}km`, { points: simplified.length, distanceKm: (distance / 1000).toFixed(1) });
    
    return true;
  }

  function applyRoundTripAlternative(alternative, settings) {
    const { itinerary, result } = alternative.roundTrip;
    const simplified = simplifyPolyline(result.polyline, 0.00001).filter(
      point => point && Number.isFinite(point.latitude) && Number.isFinite(point.longitude),
    );
    if (simplified.length < 2) throw new Error('Route data was incomplete.');
    const { start, destination, waypoints: routeWaypoints } = getRoundTripRouteState(itinerary, settings.startTitle);
    const distance = result.distanceMeters ?? result.distance;

    skipNextRebuildRef.current = true;
    lastWaypoints.current = routeWaypoints;
    lastManualStartPointRef.current = start;
    lastRouteBuildLocationRef.current = normalizeCoord(userLocation);
    lastRoutePreferencesRef.current = JSON.stringify({
      routeType: 'curvy', hilliness: settings.hilliness, windingness: settings.windingness, avoids: avoidOptions,
    });
    restoreRoutingPreferences({
      theme: currentTheme, travelMode: 'motorcycle', routeType: 'curvy',
      customHilliness: settings.hilliness, customWindingness: settings.windingness, avoidOptions,
    });
    clearWaypoints();
    routeWaypoints.forEach(addWaypoint);
    isLoadingSavedRouteRef.current = false;
    setCurrentLoadedRouteId(null);
    setViewedRideId(null);
    setPendingRidePolyline(null);
    setPreserveLoadedRouteForNextRide(false);
    setIsHomeDestination(false);
    setPersistentTravelledPath([]);
    arrivalPolylineLockRef.current = false;
    setHidePolylines(false);
    setManualStartPoint(start);
    setRouteDestination(destination);
    setLastMappedDestination(destination);
    setRouteClearedByUser(false);
    setRoutingActive(true);
    setHasArrivedAtDestination(false);
    setSelectedRoundTripId(alternative.id);
    setNativeRouteId(result.nativeRouteId || null);
    setSdkProgress(null);
    setSdkInstruction(null);
    setRouteCoordsWithFlush(simplified, { distance, steps: result.steps ?? [] });
    setRouteMeta({ distanceMeters: distance, durationSeconds: result.durationSeconds ?? result.duration, speedLimits: result.speedLimits ?? [] });
    setLastEncodedPolyline(result.polyline);
    setCurrentStepIndex(0);
    stepProgressRef.current = { lastStepIdx: 0, lastDistToEnd: Infinity, lastProgressMeters: 0, closestStepEndDistance: Infinity };
    routeFittedRef.current = true;
    setRouteFitRequestId(id => id + 1);
    mapRef.current?.fitToCoordinates(simplified, { edgePadding: { top: 80, right: 80, bottom: 150, left: 80 }, animated: true });
  }

  function openRoundTripOptions(point) {
    if (userTravelMode !== 'motorcycle' || followUser || activeRide) return;
    if (!requireAdvancedRoutingAccess('create round trips')) return;
    const coordinate = normalizeCoord(point);
    if (!coordinate) {
      Alert.alert('Round trip', 'Unable to find the selected starting point.');
      return;
    }
    const start = { ...coordinate, title: point?.title || point?.name || point?.geocodeResult || 'Round trip start' };
    if (Platform.OS === 'ios') pendingRoundTripStartRef.current = start;
    else setRoundTripStart(start);
    closeMarkerMenu();
    closeAddPointMenu();
  }

  function showPendingRoundTripOptions() {
    if (!pendingRoundTripStartRef.current) return;
    setRoundTripStart(pendingRoundTripStartRef.current);
    pendingRoundTripStartRef.current = null;
  }

  async function createRoundTrip(settings) {
    if (!roundTripStart || roundTripPlanningRef.current) return;
    if (!networkStatus.isOnline) {
      Alert.alert('Round trip', 'An internet connection is required to plan a round trip.');
      return;
    }
    roundTripPlanningRef.current = true;
    setIsPlanningRoundTrip(true);
    try {
      const routeLimit = await enforceDailyRoutePlanLimit();
      if (!routeLimit) return;
      const requestId = ++routeRequestId.current;
      const { routes, errors } = await planRoundTrips({
        origin: roundTripStart, distance: settings.distance, unit: distanceUnits, direction: settings.direction,
        hilliness: settings.hilliness, windingness: settings.windingness, avoidOptions, routeTypeMap, fetchRoute,
      });
      if (requestId !== routeRequestId.current) return;
      if (!routes.length) throw new Error('No round trips could be planned from this location. Try another location or distance.');
      const routeSettings = { ...settings, startTitle: roundTripStart.title };
      const alternatives = routes.map(route => ({
        id: route.id, label: route.label, nativeRouteId: route.result.nativeRouteId || null,
        distance: route.result.distanceMeters ?? route.result.distance,
        duration: route.result.durationSeconds ?? route.result.duration,
        roundTrip: route, roundTripSettings: routeSettings,
      }));
      alternatives[0] = await prepareRoundTripAlternative(alternatives[0]);
      if (requestId !== routeRequestId.current) return;
      applyRoundTripAlternative(alternatives[0], routeSettings);
      setSelectedPlaceId(null);
      setRouteAlternatives(alternatives);
      setRoundTripStart(null);
      if (errors.length) Alert.alert('Round trip', `Only ${routes.length} of 3 routes could be planned. Try another location or distance for more options.`);
    } catch (error) {
      Alert.alert('Round trip', error.message || 'Unable to plan round trips. Please try again.');
    } finally {
      roundTripPlanningRef.current = false;
      setIsPlanningRoundTrip(false);
    }
  }

  async function prepareRoundTripAlternative(alternative) {
    if (Platform.OS !== 'android') return alternative;
    const route = await restoreRoundTripRoute(alternative.roundTrip, {
      hilliness: alternative.roundTripSettings.hilliness,
      windingness: alternative.roundTripSettings.windingness,
      avoidOptions, routeTypeMap, fetchRoute, hasNativeRoute: hasNativeTomTomRoute,
    });
    return {
      ...alternative,
      roundTrip: route,
      nativeRouteId: route.result.nativeRouteId || null,
      distance: route.result.distanceMeters ?? route.result.distance,
      duration: route.result.durationSeconds ?? route.result.duration,
    };
  }

  function confirmRoundTrip(settings) {
    if (!routeCoords.length && !hasRouteIntent) {
      createRoundTrip(settings);
      return;
    }
    Alert.alert('Replace route?', 'Creating a round trip will replace your current route.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Replace', onPress: () => createRoundTrip(settings) },
    ]);
  }

  async function selectTomTomAlternative(alternative) {
    if (routeDragPlanningRef.current) return;
    if (alternative?.roundTrip) {
      if (alternative.id === selectedRoundTripId || isSelectingAlternative) return;
      setIsSelectingAlternative(true);
      const requestId = ++routeRequestId.current;
      try {
        const prepared = await prepareRoundTripAlternative(alternative);
        if (requestId !== routeRequestId.current) return;
        applyRoundTripAlternative(prepared, prepared.roundTripSettings);
        setRouteAlternatives(current => current.map(item => item.id === prepared.id ? prepared : item));
      } catch (error) {
        Alert.alert('Round trip', error.message || 'Unable to select this route.');
      } finally {
        setIsSelectingAlternative(false);
      }
      return;
    }
    if (!alternative?.nativeRouteId || alternative.nativeRouteId === nativeRouteId || isSelectingAlternative) return;
    setIsSelectingAlternative(true);
    try {
      const result = await getNativeTomTomRoute(alternative.nativeRouteId);
      const simplified = simplifyPolyline(result.polyline || [], 0.00001).filter(
        point => point && Number.isFinite(point.latitude) && Number.isFinite(point.longitude),
      );
      if (simplified.length < 2) throw new Error('TomTom returned incomplete geometry for this route');
      const distance = result.distanceMeters ?? result.distance;
      setNativeRouteId(result.nativeRouteId);
      setRouteCoordsWithFlush(simplified, { distance, steps: result.steps ?? [] });
      setRouteMeta({
        distanceMeters: distance,
        durationSeconds: result.durationSeconds ?? result.duration,
        speedLimits: result.speedLimits ?? [],
      });
      setLastEncodedPolyline(result.polyline);
      setCurrentStepIndex(0);
      setSdkProgress(null);
      setSdkInstruction(null);
      stepProgressRef.current = { lastStepIdx: 0, lastDistToEnd: Infinity, lastProgressMeters: 0, closestStepEndDistance: Infinity };
      setRouteAlternatives(current => current.map(item => ({
        ...item,
        selected: item.nativeRouteId === result.nativeRouteId,
      })));
      if (!followUser) {
        mapRef.current?.fitToCoordinates(simplified, {
          edgePadding: { top: 80, right: 80, bottom: 150, left: 80 },
          animated: true,
        });
      }
    } catch (error) {
      console.warn('[TomTomRoutes] Unable to select route alternative:', error?.message || error);
      showPlatformToast(error?.message || 'Unable to select that route', 'LONG');
    } finally {
      setIsSelectingAlternative(false);
    }
  }

  async function buildRoute({ 
    destinationOverride = null, 
    requestId,
    waypointsOverride = null,
    startOverride = null,
    skipCameraFit = false,
    shouldApply = null,
  } = {}) {
    const finalRequestId = requestId || routeRequestId.current;
    
    const effectiveWaypoints = waypointsOverride !== null ? waypointsOverride : waypoints;
    const effectiveDestination = destinationOverride || routeDestination;
    const effectiveStart = startOverride || manualStartPoint;
    
    console.log("[buildRoute] Starting");
    console.log(`  requestId: ${finalRequestId}`);
    console.log(`  waypointsOverride provided: ${waypointsOverride !== null} (count: ${waypointsOverride?.length ?? 'n/a'})`);
    console.log(`  using waypoints: ${effectiveWaypoints?.length || 0}`, effectiveWaypoints?.map((w, i) => `[${i}]${w.title}`).join(' '));
    console.log(`  using destination: ${effectiveDestination?.title || 'none'}`);
    
    if (!effectiveDestination && effectiveWaypoints?.length === 0) {
      console.log("[buildRoute] No destination or waypoints, returning");
      return false;
    }
    if (!userLocation) {
      console.log("[buildRoute] No user location, returning");
      return false;
    }

    const destination = effectiveDestination || null;

    if (!destination && !effectiveWaypoints?.length) {
      console.log("[buildRoute] No destination and no waypoints, returning");
      return false;
    }

    const updateBuildTracking = () => {
      const startCoord = normalizeCoord(effectiveStart || userLocation);
      lastRouteBuildLocationRef.current = startCoord;
      lastRouteTypeRef.current = userRouteType;
      lastRoutePreferencesRef.current = JSON.stringify({
        routeType: userRouteType,
        hilliness: customHilliness,
        windingness: customWindingness,
        avoids: avoidOptions,
      });
      lastWaypoints.current = effectiveWaypoints;
      lastManualStartPointRef.current = effectiveStart;
    };
    if (!shouldApply) updateBuildTracking();

    // During Follow Me / joined rides, route from current location and keep the
    // original chosen start point as waypoint[0]. In planning mode, avoid duplicating
    // the manual start point as both origin and waypoint[0].
    const origin = (followUser || activeRide) ? userLocation : (effectiveStart || userLocation);
    const promotedStartWaypoint = effectiveStart
      ? {
          latitude: effectiveStart.latitude,
          longitude: effectiveStart.longitude,
          title: effectiveStart.title || 'Start point',
          source: effectiveStart.source || 'manual-start',
        }
      : null;
    const hasPromotedStart = promotedStartWaypoint && effectiveWaypoints.length > 0 && isSameRoutePoint(effectiveWaypoints[0], promotedStartWaypoint);
    const shouldUseLiveOrigin = followUser || activeRide;
    const canAutoSkipPromotedStart = shouldUseLiveOrigin && hasPromotedStart && effectiveWaypoints.length > 1;
    const distanceToPromotedStart = canAutoSkipPromotedStart
      ? distanceBetweenMeters(origin, promotedStartWaypoint)
      : Infinity;
    const startArrivalDistance = getStartWaypointArrivalDistance(effectiveWaypoints[0], START_WAYPOINT_AUTO_SKIP_DISTANCE_METERS);
    const shouldAutoSkipPromotedStart = Number.isFinite(distanceToPromotedStart) && distanceToPromotedStart <= startArrivalDistance;

    if (shouldAutoSkipPromotedStart && !autoSkippedStartWaypointRef.current) {
      const promotedWaypointIndex = waypoints.findIndex((wp) => isSameRoutePoint(wp, promotedStartWaypoint));
      if (promotedWaypointIndex >= 0 && !visitedWaypointIndices.includes(promotedWaypointIndex)) {
        markWaypointVisited(promotedWaypointIndex);
      }
      autoSkippedStartWaypointRef.current = true;
      console.log('[buildRoute] Auto-skipping promoted start waypoint and routing to next waypoint', {
        distanceToPromotedStart: Math.round(distanceToPromotedStart),
        threshold: START_WAYPOINT_AUTO_SKIP_DISTANCE_METERS,
      });
    } else if (!shouldAutoSkipPromotedStart) {
      autoSkippedStartWaypointRef.current = false;
    }

    const waypointsForRoute = shouldUseLiveOrigin
      ? (promotedStartWaypoint && !hasPromotedStart
          ? [promotedStartWaypoint, ...effectiveWaypoints.filter((wp) => !isSameRoutePoint(wp, promotedStartWaypoint))]
          : effectiveWaypoints)
      : (effectiveStart && hasPromotedStart
          ? effectiveWaypoints.slice(1)
          : effectiveWaypoints);

    const waypointsAfterStartSkip = shouldAutoSkipPromotedStart
      ? waypointsForRoute.filter((wp) => !isSameRoutePoint(wp, promotedStartWaypoint))
      : waypointsForRoute;

    // For active rides and Follow Me, always fetch fresh to ensure polyline from current location
    // is included and correct travel mode is used (not a cached route from different mode)
    const skipFit = (activeRide || followUser) ? true : false;

    // Call the core mapRoute function
    const mapped = await mapRoute({
      origin,
      waypoints: waypointsAfterStartSkip,
      destination,
      travelMode: userTravelMode,
      routeType: userRouteType,
      avoidMotorways,
      requestId: finalRequestId,
      skipFitToView: skipFit,
      skipCameraFit,
      shouldApply,
    });
    if (mapped && shouldApply) updateBuildTracking();

    // Count user planning reroutes (including waypoint updates) once per distinct
    // route shape, while avoiding Follow Me / active-ride background reroutes.
    if (mapped === true && !skipFit) {
      const toKey = (point) => {
        const lat = Number(point?.latitude ?? point?.lat);
        const lng = Number(point?.longitude ?? point?.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return "x";
        return `${lat.toFixed(4)},${lng.toFixed(4)}`;
      };

      const destinationKey = toKey(destination);
      const waypointsKey = Array.isArray(waypointsAfterStartSkip)
        ? waypointsAfterStartSkip.map(toKey).join("|")
        : "";
      const signature = `${userTravelMode || "na"}|${userRouteType || "na"}|${destinationKey}|${waypointsKey}`;
      const now = Date.now();
      const isDuplicateRecent =
        lastRouteTelemetryRef.current.signature === signature &&
        now - (lastRouteTelemetryRef.current.trackedAt || 0) < 20_000;

      if (!isDuplicateRecent) {
        lastRouteTelemetryRef.current = { signature, trackedAt: now };
        trackUsageEventSafe("route", "route_mapped", {
          cooldownMs: 1200,
          meta: {
            hasDestination: Boolean(destination),
            waypointCount: Array.isArray(waypointsAfterStartSkip)
              ? waypointsAfterStartSkip.length
              : 0,
          },
        });
      }
    }

    return mapped === true;
  }

  async function loadSavedRouteById(routeId) {
    const ref = doc(db, "routes", routeId);
    const snap = await getDoc(ref);

    if (!snap.exists()) {
      console.warn("[MAP] saved route not found", routeId);
      return false;
    }

    const route = snap.data();

    await loadSavedRoute(route, routeId);
    setCurrentLoadedRouteId(routeId);
    return true;
  }

  async function loadSavedRoute(route, routeId) {
    console.log('[loadSavedRoute] Starting - route ID:', routeId);
    clearRoute();
    clearWaypoints();
    isLoadingSavedRouteRef.current = true;

    const restoredPreferences = route.routingPreferences && typeof route.routingPreferences === "object"
      ? restoreRoutingPreferences(route.routingPreferences)
      : null;

    // Waypoints (normalise + rebuild)
    // ALWAYS load waypoints for display, regardless of distance from origin
    let actualOrigin = route.origin;
    
    const savedWaypoints = withSavedRouteStart(actualOrigin, route.waypoints, distanceBetweenMeters);
    if (savedWaypoints.length > 0) {
      const normalisedWaypoints = savedWaypoints.map((wp, idx) => {
        const normalized = {
          latitude: wp.latitude ?? wp.lat,
          longitude: wp.longitude ?? wp.lng,
          title: wp.title ?? null,
          source: wp.source ?? "saved",
        };
        console.log(`  [${idx}] ${normalized.latitude}, ${normalized.longitude} (${normalized.title})`);
        return normalized;
      });

      normalisedWaypoints.forEach((wp) => {
        addFromPlace(wp);
      });
      lastWaypoints.current = normalisedWaypoints;
    } else {
      lastWaypoints.current = [];
    }
    
    // Do not set manualStartPoint when loading saved routes.
    // Navigation should originate from current location; manual start points
    // are only created by explicit user action.
    if (manualStartPoint) {
      setManualStartPoint(null);
    }
    lastManualStartPointRef.current = null;
    
    if (route.destination) {
      setRouteDestination({
        latitude: route.destination.latitude ?? route.destination.lat,
        longitude: route.destination.longitude ?? route.destination.lng,
        title: route.destination.title ?? null,
        id: route.destination.placeId ?? null,
      });
    }

    const savedPreferences = restoredPreferences || route.routingPreferences;
    const routeTypeForLoadedRoute = savedPreferences?.routeType ?? userRouteType;
    const hillinessForLoadedRoute = savedPreferences?.customHilliness ?? customHilliness;
    const windingnessForLoadedRoute = savedPreferences?.customWindingness ?? customWindingness;
    const avoidsForLoadedRoute = savedPreferences?.avoidOptions ?? avoidOptions;
    lastRoutePreferencesRef.current = JSON.stringify({
      routeType: routeTypeForLoadedRoute,
      hilliness: hillinessForLoadedRoute,
      windingness: windingnessForLoadedRoute,
      avoids: avoidsForLoadedRoute,
    });
    lastRouteTypeRef.current = routeTypeForLoadedRoute;
    lastRouteBuildLocationRef.current = userLocation;


    if (route.routePolyline) {
      // Handle both encoded strings and already-decoded arrays
      let decoded;
      
      if (Array.isArray(route.routePolyline)) {
        // Already decoded - just normalize the format
        decoded = route.routePolyline.map(point => ({
          latitude: point.latitude ?? point[0],
          longitude: point.longitude ?? point[1],
        }));
      } else if (typeof route.routePolyline === 'string') {
        // Encoded polyline - decode it
        decoded = decode(route.routePolyline).map(([lat, lng]) => ({
          latitude: lat,
          longitude: lng,
        }));
      } else {
        console.warn('[loadSavedRoute] Invalid routePolyline format:', typeof route.routePolyline);
        decoded = [];
      }

      // Use flush mechanism to prevent Android polyline ghosting
      const routeDistance = typeof route.distanceMeters === 'number' && route.distanceMeters > 0 
        ? route.distanceMeters 
        : (typeof route.distance === 'number' && route.distance > 0 ? route.distance : null);
      const restoredDistance = routeDistance ?? decoded.reduce((total, point, index) => (
        index === 0 ? total : total + distanceBetweenMeters(decoded[index - 1], point)
      ), 0);
      setRouteMeta({
        distanceMeters: restoredDistance,
        durationSeconds: route.durationSeconds ?? route.duration ?? null,
        speedLimits: [],
      });
      
      // LOG: Check if polyline first point matches manualStartPoint
      if (decoded.length > 0 && actualOrigin) {
        const polylineStart = decoded[0];
        const expectedStart = {
          latitude: actualOrigin.lat ?? actualOrigin.latitude,
          longitude: actualOrigin.lng ?? actualOrigin.longitude,
        };
        const startDist = distanceBetweenMeters(polylineStart, expectedStart);
        console.log('[loadSavedRoute] Polyline start check:', {
          polylineFirstPoint: polylineStart,
          expectedManualStartPoint: expectedStart,
          distanceBetweenMeters: startDist.toFixed(1),
          mismatch: startDist > 1 ? 'YES - MISMATCH!' : 'OK'
        });
      }
      
      console.log('[loadSavedRoute] About to set polyline via flush -', decoded.length, 'coords, distance:', routeDistance);
      setRouteCoordsWithFlush(decoded, {
        distance: routeDistance,
      });
      setLastMappedDestination(normalizeCoord(route.destination || savedWaypoints[savedWaypoints.length - 1]));

      const savedSteps = Array.isArray(route.tomtomSteps)
        ? route.tomtomSteps
        : (Array.isArray(route.routeSteps) ? route.routeSteps : []);
      if (savedSteps.length > 0) {
        setRouteSteps(normalizeRouteSteps(savedSteps, decoded));
      }
      
      setLastEncodedPolyline(typeof route.routePolyline === 'string' ? route.routePolyline : null);

      // 🔑 use the pending-fit system you already built
      pendingFitRef.current = decoded;
      attemptRouteFit();
    }

    // Allow rebuild when route loading is complete (regardless of polyline source)
    isLoadingSavedRouteRef.current = false;
    setRoutingActive(true);
    
    // Special handling: If destination equals current location, we have an edge case
    // The saved route is from originalOrigin → waypoints → originalDestination
    // If user is AT the destination, they can still navigate the same route again
    // But Follow Me needs special handling to avoid marking everything as traveled
    // This is managed in the Auto-Reroute effect when Follow Me is enabled
  }

  async function loadSavedRideById(rideId) {
    const ref = doc(db, "rides", rideId);
    const snap = await getDoc(ref);

    if (!snap.exists()) {
      console.warn("[MAP] saved ride not found", rideId);
      return;
    }

    const ride = snap.data();
    loadSavedRide(ride, rideId);
  }

  async function loadSavedRide(ride, rideId) {
      // Debug: Log loaded route steps and polyline for analysis
      if (ride.routeSteps) {
        console.log('[Navigation][DEBUG] Loaded route steps:', JSON.stringify(ride.routeSteps, null, 2));
      }
      if (ride.routePolyline) {
        console.log('[Navigation][DEBUG] Loaded route polyline:', JSON.stringify(ride.routePolyline, null, 2));
      }
    clearRoute();
    clearWaypoints();

    // Restore waypoints if they were saved with this ride
    if (ride.waypoints && Array.isArray(ride.waypoints) && ride.waypoints.length > 0) {
      console.log('[loadSavedRide] Restoring', ride.waypoints.length, 'waypoints from saved ride');
      // Add waypoints in order
      ride.waypoints.forEach((wp) => {
        addWaypoint(wp);
      });
    }

    // Check for routePolyline (unified structure - both routes and rides use this)
    // Also fallback to ridePolyline for old rides that haven't been normalized yet
    const polyline = ride.routePolyline || ride.ridePolyline;
    
    if (polyline && Array.isArray(polyline)) {
      const decoded = polyline;
      
      // Set the exact polyline from the ride - don't recalculate
      // This is the key difference from handleNavigate - we use the stored polyline exactly
      setRouteCoordsWithFlush(decoded, {
        distance: ride.distanceMeters,
      });

      const savedSteps = Array.isArray(ride.tomtomSteps)
        ? ride.tomtomSteps
        : (Array.isArray(ride.routeSteps) ? ride.routeSteps : []);
      if (savedSteps.length > 0) {
        setRouteSteps(normalizeRouteSteps(savedSteps, decoded));
      }

      // Use stored destination if available, otherwise fallback to last polyline point
      const destPoint = ride.destination || {
        latitude: decoded[decoded.length - 1]?.latitude || 0,
        longitude: decoded[decoded.length - 1]?.longitude || 0,
      };
      setLastMappedDestination(normalizeCoord(destPoint));

      // Set title to show this is a completed ride
      setRouteDestination({
        title: ride.name || "Completed Ride",
        latitude: destPoint.latitude,
        longitude: destPoint.longitude,
      });

      // If ride has stored origin, set manual start point for proper marker display
      if (ride.origin) {
        setManualStartPoint({
          latitude: ride.origin.latitude,
          longitude: ride.origin.longitude,
        });
      }

      setRoutingActive(true);

      // Track that we're viewing a saved ride (for save-as-route flow)
      setViewedRideId(rideId);
      setPendingRidePolyline(decoded);

      // Use pending-fit system to zoom to the route
      pendingFitRef.current = decoded;
      attemptRouteFit();

      // Show save modal for converting to route
      setShowSaveRideModal(true);
    }
  }

  async function handleNavigate(placeOverride = null) {
    const destination = placeOverride || routeDestination;
    if (!userLocation) return;

    if (useTomTomMap && userTravelMode !== "bike" && userTravelMode !== "pedestrian") {
      const navigationWaypoints = withManualNavigationStart(manualStartPoint, waypoints, userLocation, distanceBetweenMeters, visitedWaypointIndices);
      if (!destination && !navigationWaypoints.length) return;
      setSimulateSdkNavigation(false);
      if (!placeOverride && nativeRouteId && routeCoords.length > 1 && routeSteps.length > 0 &&
          !needsRouteStartApproach(manualStartPoint, userLocation, distanceBetweenMeters) &&
          !needsRouteStartApproach(routeCoords[0], userLocation, distanceBetweenMeters)) {
        await activateFollowMe({ reason: "selected-route-navigate" });
        return;
      }
      if (!networkStatus.isOnline && !placeOverride && routeCoords.length > 1 && routeSteps.length > 0) {
        const start = manualStartPoint || (isSavedRouteStart(waypoints[0]) ? waypoints[0] : null);
        if (needsRouteStartApproach(start, userLocation, distanceBetweenMeters)) {
          Alert.alert('Connection required', 'Connect to the internet to plan a route to the start point.');
          return;
        }
        setNativeRouteId(null);
        await activateFollowMe({ reason: "offline-cached-route" });
        return;
      }
      const requestId = ++routeRequestId.current;
      const startAlreadyReached = isRoundTripStart(waypoints[0]) && isSameRoutePoint(waypoints[0], userLocation, getStartWaypointArrivalDistance(waypoints[0], START_WAYPOINT_AUTO_SKIP_DISTANCE_METERS));
      if (startAlreadyReached) markWaypointVisited(0);
      const built = await mapRoute({
        origin: userLocation,
        destination,
        waypoints: startAlreadyReached && isSameRoutePoint(navigationWaypoints[0], waypoints[0])
          ? navigationWaypoints.slice(1)
          : navigationWaypoints,
        travelMode: userTravelMode,
        routeType: userRouteType,
        avoidMotorways,
        requestId,
        skipFitToView: true,
      });
      if (!built) return;
      if (destination) setRouteDestination(destination);
      await activateFollowMe({ reason: "sdk-navigate" });
      return;
    }

    // Build navigation waypoints starting with saved origin if present
    const navWaypoints = [];

    if (manualStartPoint) {
      navWaypoints.push({
        lat: manualStartPoint.latitude,
        lng: manualStartPoint.longitude,
        title: "Route start",
      });
    }

    // ─────────────────────────────
    // Case 1: Destination exists
    // ─────────────────────────────
    if (destination) {
      // No waypoints → simple navigation
      if (!waypoints.length) {
        openNavigationWithWaypoints({
          origin: userLocation,
          waypoints: [
            ...navWaypoints,
            {
              lat: destination.latitude,
              lng: destination.longitude,
              title: destination.title || "Destination",
            },
          ],
        });
        return;
      }

      // Waypoints → intermediates + destination
      openNavigationWithWaypoints({
        origin: userLocation,
        waypoints: [
          ...navWaypoints,
          ...waypoints.map(wp => ({
            lat: wp.lat,
            lng: wp.lng,
            title: wp.title,
          })),
          {
            lat: destination.latitude,
            lng: destination.longitude,
            title: destination.title || "Destination",
          },
        ],
      });
      return;
    }

    // ─────────────────────────────
    // Case 2: No destination, waypoints only
    // ─────────────────────────────
    if (waypoints.length) {
      openNavigationWithWaypoints({
        origin: userLocation,
        waypoints: [
          ...navWaypoints,
          ...waypoints.map(wp => ({
            lat: wp.lat,
            lng: wp.lng,
            title: wp.title,
          })),
        ],
      });
    }
  }

  function attemptRouteFit() {
    if (!mapRef.current) return;
    if (!mapReadyRef.current) return;
    if (!pendingFitRef.current) return;
    if (followUser) return; // Don't interrupt Follow Me mode

    mapRef.current.fitToCoordinates(pendingFitRef.current, {
      edgePadding: { top: 80, right: 80, bottom: 140, left: 80 },
      animated: true,
    });

    pendingFitRef.current = null;
    routeFittedRef.current = true;
  }

  function findNearbyCrPlace(lat, lng, places, thresholdMeters = 40) {
    return places.find(place => {
      const dLat = lat - place.latitude;
      const dLng = lng - place.longitude;

      // rough distance check (good enough at small radius)
      const distanceMeters = Math.sqrt(dLat * dLat + dLng * dLng) * 111_000;
      return distanceMeters <= thresholdMeters;
    }) || null;
  }

  async function handleMapLongPressAt(latitude, longitude) {
    if (!capabilities.canCreateRoutes) return;
    const nearbyCrPlace = findNearbyCrPlace(latitude, longitude, crPlaces);
    let label = nearbyCrPlace?.title || nearbyCrPlace?.name || null;
    if (!nearbyCrPlace && canUseGooglePlacesApi) {
      try {
        label = await getPlaceLabel(latitude, longitude, { allowExternalLookup: true });
      } catch (error) {
        console.warn("[MAP] getPlaceLabel failed", error);
      }
    } else if (!nearbyCrPlace) {
      label = `${latitude.toFixed(5)}, ${longitude.toFixed(5)}`;
    }
    setPendingMapPoint({ latitude, longitude, geocodeResult: label });
    setShowAddPointMenu(true);
  }

  // Category → outline color map for markers
  function getCategoryStrokeColor(category) {
    return theme.poi?.[category] || theme.poi?.unknown || "#696969";
  }

  /* ------------------------------------------------------------ */
  /* RENDER                                                       */
  /* ------------------------------------------------------------ */
  const renderMarker = (poi) => {
    const category = poi.category || "unknown";
    const icon = getIconForCategory(category);

    const isCr = poi.source === "cr" && !poi._temp;
    const isDestination = routeDestination && poi.id === routeDestination;
    const isTemp = !!poi._temp;
    const isSponsor = sponsoredPlaceIds.has(poi.id); // Check if place has active sponsorship

    const isSearchHitCR = activeQuery && isCr && matchesQuery(poi, activeQuery);
    const isSearchHitGoogle = activeQuery && !isCr && matchesQuery(poi, activeQuery);
    const isExactCR = isSearchHitCR && isExactMatch(poi, activeQuery);
    const isExactGoogle = isSearchHitGoogle && isExactMatch(poi, activeQuery);

    let markerMode = "default";
    let zIndex = 1;
    if (isDestination) {
      markerMode = "destination";
      zIndex = 1000;
    } else if (isExactCR) {
      markerMode = "searchCRExact";
      zIndex = 900; // Highest search priority
    } else if (isSearchHitCR) {
      markerMode = "searchCRPartial";
      zIndex = 800; // Partial CR matches
    } else if (isExactGoogle) {
      markerMode = "searchGoogleExact";
      zIndex = 750; // Exact Google matches
    } else if (isSearchHitGoogle) {
      markerMode = "searchGooglePartial";
      zIndex = 700; // Partial Google matches
    } else if (isSponsor) {
      markerMode = "sponsor";
      zIndex = 600; // Higher priority than regular CR places
    } else if (isCr) {
      markerMode = "cr";
      zIndex = 500;
    } else if (isTemp) {
      markerMode = "temp";
      zIndex = 600;
    }

    const categoryStroke = getCategoryStrokeColor(category);

    const markerStyles = {
      destination: {
        fill: theme.colors.primary,
        circle: theme.colors.accentMid,
        stroke: theme.colors.danger,
      },
      sponsor: {
        fill: theme.colors.accentMid,
        circle: theme.colors.accentLight,
        stroke: "#A855F7", // vibrant purple for sponsors
      },
      searchCRExact: {
        fill: "#FFD700",         // bright gold for CR places
        circle: "#FFA500",
        stroke: theme.colors.danger, // dark red outline for exact match
      },
      searchCRPartial: {
        fill: theme.colors.accentMid,    // accent for partial CR matches
        circle: theme.colors.accentLight,
        stroke: theme.colors.accentDark, // dark accent outline for partials
      },
      searchGoogleExact: {
        fill: theme.colors.primaryMid,   // primary blue for exact Google matches
        circle: theme.colors.accentMid,  // accent circle (not sinister)
        stroke: theme.colors.danger,     // dark red outline for exact matches
      },
      searchGooglePartial: {
        fill: theme.colors.primaryMid,   // primary blue for partial Google matches
        circle: theme.colors.primaryLight,
        stroke: theme.colors.accentDark, // dark accent outline for partials
      },
      cr: {
        fill: theme.colors.accentMid,
        circle: theme.colors.accentLight,
        stroke: theme.colors.accentDark,
      },
      temp: {
        fill: theme.colors.primaryMid,
        circle: theme.colors.accentDark,
        stroke: theme.colors.primaryDark,
      },
      default: {
        fill: theme.colors.primaryMid,
        circle: theme.colors.accentDark,
        stroke: theme.colors.primaryDark,
      },
    };

    const { fill, circle, stroke, strokeWidth } = markerStyles[markerMode];
    const pinSize = isSponsor ? 38 : 36; // Slightly bigger size for sponsors
    const isVisited = visitedPlaceIds.has(poi.id);

    const handleMarkerPress = (e) => {
      console.log("[MARKER] Marker.onPress on:", poi.title || poi.name, "selectedPlaceId will be:", poi.id);
      markerPressedRef.current = true;
      // Reset the flag after a short delay so MapView.onPress can check it
      setTimeout(() => {
        markerPressedRef.current = false;
      }, 100);
      

      if (poi.source === "google") {
        if (!canUseGooglePlacesApi) return;

        // Check for CR place at this location (proximity or Google Place ID)
        const crNearby = findMatchingCoffeeRiderPlace(poi, crPlaces);
        if (crNearby) {
          console.log("[MARKER] Google place matches CR place, opening CR placecard:", crNearby.id);
          setSelectedPlaceId(crNearby.id);
          return;
        }

        // Otherwise, promote to temp CR as before
        const temp = promoteGoogleToTempCr(poi);
        if (temp) {
          console.log("[MARKER] Google place, promoting to temp:", temp.id);
          setSelectedPlaceId(temp.id);
        }
        return;
      }

      console.log("[MARKER] Setting selectedPlaceId to:", poi.id);
      setSelectedPlaceId(poi.id);
    };

    const handleMarkerLongPress = () => {
      console.log("[MARKER] Long press on:", poi.title || poi.name);
      if (!capabilities.canCreateRoutes) return;
      
      setPendingMarker(poi);
      setShowMarkerMenu(true);
    };

    return (
      <Marker
        key={`${poi.source}-${poi.id}`}
        coordinate={{ latitude: poi.latitude, longitude: poi.longitude }}
        onPress={handleMarkerPress}
        anchor={{ x: 0.5, y: 1 }}
        zIndex={zIndex}
      >
        <Pressable
          delayLongPress={500}
          onLongPress={handleMarkerLongPress}
          onPress={() => {}} // Consume the press to avoid double-triggering
        >
          <SvgPin icon={icon} fill={fill} circle={circle} stroke={stroke} strokeWidth={strokeWidth} size={pinSize} visited={isVisited} />
        </Pressable>
      </Marker>
    );
  };

  const renderDirectionsPanel = () => {
    if (!isNavigationMode || !hasRoute || (!routeSteps.length && !sdkInstruction)) {
      return null;
    }

    let step = routeSteps[currentStepIndex];
    const sdkInstructionType = sdkInstruction?.instructionType;
    const sdkRoundaboutExit = sdkNavigationEnabled && sdkInstructionType === "ExitRoundaboutGuidanceInstruction";
    const sdkRoundaboutEntry = sdkNavigationEnabled && sdkInstructionType === "RoundaboutGuidanceInstruction";
    const sdkRoundaboutPanel = sdkNavigationEnabled ? getSdkRoundaboutPanel(sdkInstruction) : null;
    if (!step && !sdkRoundaboutExit && !sdkRoundaboutEntry && !sdkInstruction?.maneuver) return null;
    step ||= {};
    if (sdkRoundaboutPanel) {
      step = {
        ...step,
        nextRoundaboutExitNumber: sdkRoundaboutPanel.exitNumber,
        nextRoundaboutTurnAngle: sdkRoundaboutPanel.turnAngle,
      };
    }

    const hasRouteIntent = routeDestination || waypoints.length > 0;
    const hasValidRouteSteps = routeSteps && routeSteps.length >= 1;
    const isAtFinalStep = currentStepIndex >= routeSteps.length - 1;

    let distToDestinationMeters = null;
    let isCloseToDestination = false;
    if (routeDestination && routeCoords.length > 0 && userLocation) {
      const lastCoord = routeCoords[routeCoords.length - 1];
      distToDestinationMeters = distanceBetweenMeters(userLocation, lastCoord);
      isCloseToDestination = typeof distToDestinationMeters === 'number' && distToDestinationMeters <= ARRIVAL_PANEL_DISTANCE_METERS;
    }

    const hasReachedDestination = hasRouteIntent && hasValidRouteSteps && isAtFinalStep && isCloseToDestination;
    const shouldShowArrivalPanel = hasArrivedAtDestination || hasReachedDestination;
    const fullscreenPaddingTop = (isLandscape ? insets.top + 8 : insets.top + 32);
    const fullscreenPaddingBottom = (isLandscape ? insets.bottom + 8 : insets.bottom + 32);
    const fullscreenPaddingHorizontal = isLandscape ? 32 : 24;
    const fullscreenIconSize = isLandscape ? 80 : 160;

    if (shouldShowArrivalPanel) {
      return (
        <>
          <View style={[styles.junctionPanel, getJunctionPanelStyle()]}> 
            <MaterialCommunityIcons name="check-circle" size={80} color="rgba(76, 175, 80, 0.95)" style={styles.junctionIcon} />
            <View style={styles.junctionContent}>
              <Text style={styles.junctionLabel}>You have</Text>
              <Text style={styles.junctionLabel}>reached your</Text>
              <Text style={styles.junctionLabel}>destination</Text>
            </View>
          </View>

          <Modal
            visible={showDirectionsFullscreen}
            animationType="fade"
            transparent={false}
            supportedOrientations={["portrait", "portrait-upside-down", "landscape", "landscape-left", "landscape-right"]}
            onRequestClose={closeDirectionsFullscreen}
          >
            <Pressable style={styles.fullscreenDirectionsContainer} onPress={closeDirectionsFullscreen}>
              <ScrollView
                contentContainerStyle={[
                  styles.fullscreenDirectionsContent,
                  isLandscape && styles.fullscreenDirectionsContentLandscape,
                  {
                    paddingTop: fullscreenPaddingTop,
                    paddingBottom: fullscreenPaddingBottom,
                    paddingHorizontal: fullscreenPaddingHorizontal,
                  },
                ]}
                showsVerticalScrollIndicator={false}
                alwaysBounceVertical={false}
              >
                <MaterialCommunityIcons
                  name="check-circle"
                  size={fullscreenIconSize}
                  color="rgba(76, 175, 80, 0.95)"
                  style={styles.fullscreenDirectionsIcon}
                />
                <Text style={[styles.fullscreenDirectionsLabel, isLandscape && styles.fullscreenDirectionsLabelLandscape]}>You have reached your destination</Text>
                <Text style={[styles.fullscreenDirectionsInstruction, isLandscape && styles.fullscreenDirectionsInstructionLandscape]}>Tap anywhere to exit navigation.</Text>
                <Text style={[styles.fullscreenDirectionsHint, isLandscape && styles.fullscreenDirectionsHintLandscape]}>Tap anywhere to exit fullscreen</Text>
              </ScrollView>
            </Pressable>
          </Modal>
        </>
      );
    }

    const nextManeuver = sdkRoundaboutExit
      ? "ROUNDABOUT_EXIT"
      : sdkRoundaboutEntry
        ? "ROUNDABOUT_ENTER"
        : ((sdkNavigationEnabled && sdkInstruction?.maneuver) || step?.nextManeuver || "STRAIGHT").trim().toUpperCase();
    const sdkExitNumber = sdkRoundaboutPanel?.exitNumber;
    const sdkRoundaboutText = sdkRoundaboutPanel?.text;
      const sdkTurnText = sdkNavigationEnabled && sdkInstruction?.maneuver ? sdkInstruction.instruction : null;
      const rawNextInstruction = sdkRoundaboutText || sdkTurnText || step?.nextInstruction || "Continue";
      const normalizedNextInstruction = sdkRoundaboutText || sdkTurnText || getEffectiveInstructionText(step);
    const effectiveInstruction = normalizedNextInstruction || rawNextInstruction;
    let meta = MANEUVER_ICON_MAP[nextManeuver];

    if (!meta) {
      meta = nextManeuver.includes("ROUNDABOUT")
        ? MANEUVER_ICON_MAP.ROUNDABOUT_ENTER
        : MANEUVER_ICON_MAP.STRAIGHT;
    }

    const distText = nextJunctionDistance != null ? formatDistanceForUnit(nextJunctionDistance, distanceUnits) : "";
    let label;
    let displayMeta = meta;
    let suppressInstruction = false;

    if (nextManeuver.includes("ROUNDABOUT")) {
      if (rawNextInstruction && rawNextInstruction.toLowerCase().includes("exit")) {
        label = rawNextInstruction;
        suppressInstruction = true;
        displayMeta = MANEUVER_ICON_MAP.ROUNDABOUT_EXIT;
        console.log('[Roundabout] Using nextInstruction as label:', label);
      }
    }

    const uTurnInstruction = /u[-\s]?turn/i.test(effectiveInstruction || rawNextInstruction || "");
    if (!label && (nextManeuver.includes("UTURN") || uTurnInstruction)) {
      label = "Make a U-turn";
      suppressInstruction = true;
      if (nextManeuver.includes("RIGHT")) {
        displayMeta = U_TURN_RIGHT_META;
      } else if (nextManeuver.includes("LEFT")) {
        displayMeta = U_TURN_LEFT_META;
      } else {
        displayMeta = U_TURN_LEFT_META;
      }
    }

    if (!label) {
      if (nextManeuver.includes("ROUNDABOUT_EXIT") && (sdkExitNumber || step?.nextRoundaboutExitNumber)) {
        label = `Take Exit ${sdkExitNumber || step.nextRoundaboutExitNumber}`;
      } else {
        label = effectiveInstruction || displayMeta?.label || rawNextInstruction;
      }
    }

    if (!sdkNavigationEnabled && nextManeuver === "STRAIGHT" && step?.start && step?.end && currentStepIndex > 0) {
      const prevStep = routeSteps[currentStepIndex - 1];
      if (prevStep?.end) {
        const arrivalBearing = calculateBearing(prevStep.end, step.start);
        const courseHeading = calculateBearing(step.start, step.end);

        let diff = courseHeading - arrivalBearing;
        const normalizedDiff = diff > 180 ? diff - 360 : (diff < -180 ? diff + 360 : diff);

        if (Math.abs(normalizedDiff) > 20) {
          if (normalizedDiff > 0) {
            displayMeta = MANEUVER_ICON_MAP.BEAR_LEFT;
            label = "Bear left";
          } else {
            displayMeta = MANEUVER_ICON_MAP.BEAR_RIGHT;
            label = "Bear right";
          }
        }
      }
    }

    console.log('[DirectionsPanel] Step:', {
      stepIndex: currentStepIndex,
      nextManeuver,
      nextInstruction: rawNextInstruction,
      displayLabel: label,
      nextRoundaboutExitNumber: step?.nextRoundaboutExitNumber,
      distance: Math.round(nextJunctionDistance || 0),
      currentInstruction: step?.instruction,
      currentManeuver: step?.maneuver,
      normalizedInstruction: effectiveInstruction,
    });

    let totalRemainingPrimary = null;
    let totalRemainingSecondary = null;
    if (Number.isFinite(remainingDistanceMeters) && remainingDistanceMeters >= 0) {
      const totalMins = Number.isFinite(remainingDurationSeconds)
        ? Math.max(0, Math.round(remainingDurationSeconds / 60))
        : null;
      const hours = totalMins != null ? Math.floor(totalMins / 60) : 0;
      const mins = totalMins != null ? totalMins % 60 : 0;
      const durationText = totalMins == null
        ? null
        : (hours > 0 ? `${hours}h ${mins}m` : `${totalMins} min`);
      const etaText = Number.isFinite(remainingDurationSeconds)
        ? formatEtaFromNow(remainingDurationSeconds)
        : null;

      totalRemainingPrimary = [
        formatDistanceForUnit(remainingDistanceMeters, distanceUnits),
        durationText,
      ].filter(Boolean).join(' • ');

      totalRemainingSecondary = etaText ? `ETA ${etaText}` : null;
    }

    let nextWaypointPrimary = null;
    let nextWaypointSecondary = null;
    const nextUnvisitedWaypointIndex = waypoints.findIndex((_, idx) => !visitedWaypointIndices.includes(idx));
    if (nextUnvisitedWaypointIndex >= 0 && userLocation) {
      const nextWaypointCoord = normalizeCoord(waypoints[nextUnvisitedWaypointIndex]);
      const distanceToNextWaypoint = nextWaypointCoord
        ? distanceBetweenMeters(userLocation, nextWaypointCoord)
        : null;

      if (Number.isFinite(distanceToNextWaypoint) && distanceToNextWaypoint >= 0) {
        const totalDistanceForEta = Number.isFinite(remainingDistanceMeters) ? remainingDistanceMeters : null;
        const totalSecondsForEta = Number.isFinite(remainingDurationSeconds) ? remainingDurationSeconds : null;
        const nextWaypointSeconds =
          totalDistanceForEta != null && totalSecondsForEta != null && totalDistanceForEta > 0
            ? Math.max(0, Math.round((distanceToNextWaypoint / totalDistanceForEta) * totalSecondsForEta))
            : null;
        const nextWaypointMins = Number.isFinite(nextWaypointSeconds)
          ? Math.max(0, Math.round(nextWaypointSeconds / 60))
          : null;
        const nextWaypointHours = nextWaypointMins != null ? Math.floor(nextWaypointMins / 60) : 0;
        const nextWaypointMinsRemainder = nextWaypointMins != null ? nextWaypointMins % 60 : 0;
        const nextWaypointDurationText = nextWaypointMins == null
          ? null
          : (nextWaypointHours > 0 ? `${nextWaypointHours}h ${nextWaypointMinsRemainder}m` : `${nextWaypointMins} min`);
        const nextWaypointEtaText = Number.isFinite(nextWaypointSeconds)
          ? formatEtaFromNow(nextWaypointSeconds)
          : null;

        nextWaypointPrimary = [
          `${nextUnvisitedWaypointIndex + 1}/${waypoints.length}`,
          formatDistanceForUnit(distanceToNextWaypoint, distanceUnits),
          nextWaypointDurationText,
        ].filter(Boolean).join(' • ');

        nextWaypointSecondary = nextWaypointEtaText ? `ETA ${nextWaypointEtaText}` : null;
      }
    }

    let remainingPrimary = totalRemainingPrimary;
    let remainingSecondary = totalRemainingSecondary;
    let remainingPrimaryIcon = totalRemainingPrimary ? 'flag-checkered' : null;
    if (totalRemainingPrimary && nextWaypointPrimary) {
      remainingPrimary = showWaypointSummaryLine ? nextWaypointPrimary : totalRemainingPrimary;
      remainingSecondary = showWaypointSummaryLine ? nextWaypointSecondary : totalRemainingSecondary;
      remainingPrimaryIcon = showWaypointSummaryLine ? 'map-marker-outline' : 'flag-checkered';
    } else if (!totalRemainingPrimary && nextWaypointPrimary) {
      remainingPrimary = nextWaypointPrimary;
      remainingSecondary = nextWaypointSecondary;
      remainingPrimaryIcon = 'map-marker-outline';
    }

    const continueCheckSource = (label || effectiveInstruction || rawNextInstruction || '').trim();
    const nextArrivalDetails = step?.nextArrivalDetails || null;
    const isArrivalApproach = nextManeuver.includes('ARRIVE');
    const isContinueInstruction = continueCheckSource.length > 0 && GENERIC_CONTINUE_REGEX.test(continueCheckSource);
    const shouldShowDistance = Boolean(distText) && (!isContinueInstruction || isArrivalApproach);

    let arrivalInstructionDisplay = null;
    if (isArrivalApproach) {
      const baseInstruction = nextArrivalDetails?.side
        ? `Your destination will be on the ${nextArrivalDetails.side}`
        : (nextArrivalDetails?.text || 'Your destination is ahead');
      if (distText) {
        const lowered = baseInstruction.length > 0
          ? baseInstruction.charAt(0).toLowerCase() + baseInstruction.slice(1)
          : baseInstruction;
        arrivalInstructionDisplay = `In ${distText}, ${lowered}`;
      } else {
        arrivalInstructionDisplay = baseInstruction;
      }
      label = nextArrivalDetails?.side
        ? `Destination on the ${nextArrivalDetails.side}`
        : 'Destination ahead';
      displayMeta = MANEUVER_ICON_MAP[nextManeuver] || MANEUVER_ICON_MAP.ARRIVE || displayMeta;
    }

    const instructionForDisplay = arrivalInstructionDisplay || effectiveInstruction;
    const followingStep = routeSteps[currentStepIndex + 1] || null;
    const followingManeuver = (followingStep?.nextManeuver || followingStep?.maneuver || '').trim().toUpperCase();
    const followingManeuverIsPreviewable = followingManeuver.length > 0 && !followingManeuver.includes('ARRIVE');

    let followingGapMeters = null;
    if (followingStep && followingManeuverIsPreviewable) {
      const currentStepProgress = Number(step?.polylineProgress);
      const followingStepProgress = Number(followingStep?.polylineProgress);
      if (Number.isFinite(currentStepProgress) && Number.isFinite(followingStepProgress)) {
        followingGapMeters = Math.max(0, followingStepProgress - currentStepProgress);
      }

      if (!Number.isFinite(followingGapMeters) && step?.end && followingStep?.end) {
        const stepGap = distanceBetweenMeters(step.end, followingStep.end);
        if (Number.isFinite(stepGap)) {
          followingGapMeters = stepGap;
        }
      }
    }

    const shouldShowSecondaryJunctionIndicator =
      followingManeuverIsPreviewable &&
      Number.isFinite(followingGapMeters) &&
      followingGapMeters > 0 &&
      followingGapMeters <= NEXT_JUNCTION_PREVIEW_MAX_GAP_METERS;

    let followingMeta = null;
    if (shouldShowSecondaryJunctionIndicator) {
      followingMeta = MANEUVER_ICON_MAP[followingManeuver];
      if (!followingMeta) {
        followingMeta = followingManeuver.includes('ROUNDABOUT')
          ? MANEUVER_ICON_MAP.ROUNDABOUT_ENTER
          : MANEUVER_ICON_MAP.STRAIGHT;
      }
    }

    return (
      <>
        <Pressable
          onLongPress={openDirectionsFullscreen}
          delayLongPress={450}
          style={({ pressed }) => [
            styles.junctionPanel,
            isLandscape && styles.junctionPanelLandscape,
            getJunctionPanelStyle(),
            showMiniMapFullscreen && { top: Math.max(insets.top + 8, 16) },
            pressed && styles.junctionPanelPressed,
          ]}
          accessibilityRole="button"
          accessibilityHint="Long press to expand directions"
        >
          <View style={[styles.junctionIconStack, isLandscape && styles.junctionIconStackLandscape]}>
            <NavigationManeuverIcon
              maneuver={nextManeuver}
              iconName={displayMeta.icon}
              step={step}
              size={isLandscape ? 62 : 80}
              color="rgba(245, 245, 240, 0.95)"
              style={[styles.junctionIcon, isLandscape && styles.junctionIconLandscape]}
            />
            {shouldShowSecondaryJunctionIndicator ? (
              <View style={[styles.junctionNextIconBadge, isLandscape && styles.junctionNextIconBadgeLandscape]}>
                <NavigationManeuverIcon
                  maneuver={followingManeuver}
                  iconName={followingMeta?.icon}
                  step={followingStep}
                  size={isLandscape ? 21 : 26}
                  color="rgba(245, 245, 240, 0.92)"
                />
              </View>
            ) : null}
          </View>
          <View style={[styles.junctionContent, isLandscape && styles.junctionContentLandscape]}>
            <View style={styles.junctionHeaderRow}>
              {shouldShowDistance ? (
                <Text
                  style={[styles.junctionDistance, isLandscape && styles.junctionDistanceLandscape]}
                  pointerEvents="none"
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.72}
                >
                  {distText}
                </Text>
              ) : (
                <View style={styles.junctionHeaderSpacer} />
              )}
              <View style={[styles.junctionHeaderActions, isLandscape && styles.junctionHeaderActionsLandscape]}>
                <View style={[styles.currentSpeedBadge, styles.currentSpeedBadgeCompact, isLandscape && styles.currentSpeedBadgeCompactLandscape, isSpeeding && styles.currentSpeedBadgeWarning]}>
                  <Text style={styles.currentSpeedBadgeValue}>{Number.isFinite(currentSpeedMph) ? Math.round(currentSpeedMph) : '--'}</Text>
                </View>
                <Pressable
                  onLongPress={() => setShowSpeedLimitDebug((prev) => !prev)}
                  delayLongPress={350}
                  style={[styles.speedLimitBadge, isLandscape && styles.speedLimitBadgeLandscape]}
                  accessibilityRole="button"
                  accessibilityLabel="Toggle speed limit debug"
                >
                  <Text style={styles.speedLimitBadgeValue}>{currentSpeedLimitMph != null ? currentSpeedLimitMph : '—'}</Text>
                </Pressable>
              </View>
            </View>
            <View style={[styles.junctionBodyShiftUp, isLandscape && styles.junctionBodyShiftUpLandscape]}>
            <Text
              style={[styles.junctionLabel, isLandscape && styles.junctionLabelLandscape]}
              numberOfLines={isLandscape ? 2 : 3}
            >
              {label}
            </Text>
            {!suppressInstruction &&
              instructionForDisplay &&
              instructionForDisplay !== label && (
                <Text
                  style={[styles.junctionInstruction, isLandscape && styles.junctionInstructionLandscape]}
                  numberOfLines={isLandscape ? 2 : 3}
                >
                  {instructionForDisplay}
                </Text>
            )}
            {remainingPrimary && (
              <View style={styles.junctionRemainingRow}>
                {remainingPrimaryIcon ? (
                  <MaterialCommunityIcons
                    name={remainingPrimaryIcon}
                    size={15}
                    color="rgba(245, 245, 240, 0.95)"
                    style={styles.junctionRemainingIcon}
                  />
                ) : null}
                <Text
                  style={[styles.junctionRemaining, isLandscape && styles.junctionRemainingLandscape]}
                  numberOfLines={1}
                >
                  {remainingPrimary}
                </Text>
              </View>
            )}
            {remainingSecondary ? (
              <Text
                style={[styles.junctionRemainingSub, isLandscape && styles.junctionRemainingSubLandscape]}
                numberOfLines={1}
              >
                {remainingSecondary}
              </Text>
            ) : null}
            </View>
          </View>
        </Pressable>

        <Modal
          visible={showDirectionsFullscreen}
          animationType="fade"
          transparent={false}
          supportedOrientations={["portrait", "portrait-upside-down", "landscape", "landscape-left", "landscape-right"]}
          onRequestClose={closeDirectionsFullscreen}
        >
          <View style={styles.fullscreenDirectionsContainer}>
          <Pressable style={styles.fullscreenDirectionsContainer} onPress={closeDirectionsFullscreen}>
            <ScrollView
              contentContainerStyle={[
                styles.fullscreenDirectionsContent,
                {
                  paddingTop: fullscreenPaddingTop,
                  paddingBottom: fullscreenPaddingBottom,
                  paddingHorizontal: fullscreenPaddingHorizontal,
                },
              ]}
              showsVerticalScrollIndicator={false}
              alwaysBounceVertical={false}
            >
              <View style={[styles.fullscreenDirectionsTopRow, isLandscape && styles.fullscreenDirectionsTopRowLandscape, !navigationDisplay.maneuver && styles.fullscreenDirectionsTopRowCompact]}>
                {navigationDisplay.maneuver && <View style={styles.fullscreenDirectionsIconStack}>
                  <NavigationManeuverIcon
                    maneuver={nextManeuver}
                    iconName={displayMeta.icon}
                    step={step}
                    size={fullscreenIconSize}
                    color="#ffffff"
                    style={styles.fullscreenDirectionsIcon}
                  />
                  {shouldShowSecondaryJunctionIndicator ? (
                    <View style={[styles.fullscreenDirectionsNextIconBadge, isLandscape && styles.fullscreenDirectionsNextIconBadgeLandscape]}>
                      <NavigationManeuverIcon
                        maneuver={followingManeuver}
                        iconName={followingMeta?.icon}
                        step={followingStep}
                        size={isLandscape ? 30 : 36}
                        color="rgba(255,255,255,0.95)"
                      />
                    </View>
                  ) : null}
                </View>}

                <View style={[styles.fullscreenDirectionsActionColumn, !navigationDisplay.maneuver && styles.fullscreenDirectionsActionColumnCompact]}>
                  {hasUnvisitedWaypoint ? (
                    <TouchableOpacity
                      onPress={handleSkipNextWaypoint}
                      style={styles.fullscreenDirectionsActionButton}
                      accessibilityRole="button"
                      accessibilityLabel="Skip next waypoint and reroute"
                    >
                      <MaterialCommunityIcons
                        name="map-marker-remove-outline"
                        size={38}
                        color="#FFD85C"
                      />
                    </TouchableOpacity>
                  ) : null}
                  <TouchableOpacity
                    onPress={handleTtsToggle}
                    style={styles.fullscreenDirectionsActionButton}
                    accessibilityRole="button"
                    accessibilityLabel={isTtsEnabled ? "Mute navigation voice" : "Unmute navigation voice"}
                  >
                    <MaterialCommunityIcons
                      name={isTtsEnabled ? "volume-high" : "volume-mute"}
                      size={40}
                      color={isTtsEnabled ? "#FFD85C" : "rgba(245, 245, 240, 0.65)"}
                    />
                  </TouchableOpacity>
                </View>
              </View>
              {navigationDisplay.maneuver && shouldShowDistance ? (
                <Text style={[styles.fullscreenDirectionsDistance, isLandscape && styles.fullscreenDirectionsDistanceLandscape]}>{distText}</Text>
              ) : null}
              {navigationDisplay.instruction && <Text style={[styles.fullscreenDirectionsLabel, isLandscape && styles.fullscreenDirectionsLabelLandscape]}>{label}</Text>}
              {navigationDisplay.instruction && !suppressInstruction &&
                instructionForDisplay &&
                instructionForDisplay !== label && (
                  <Text style={[styles.fullscreenDirectionsInstruction, isLandscape && styles.fullscreenDirectionsInstructionLandscape]}>{instructionForDisplay}</Text>
              )}
              {navigationDisplay.speed && <View style={styles.junctionStatsRow}>
                <View style={[styles.currentSpeedBadge, styles.currentSpeedBadgeFullscreen, isSpeeding && styles.currentSpeedBadgeWarningFullscreen]}>
                  <Text style={[styles.currentSpeedBadgeValue, styles.currentSpeedBadgeValueFullscreen]} numberOfLines={1} adjustsFontSizeToFit>{Number.isFinite(currentSpeedMph) ? Math.round(currentSpeedMph) : '--'}</Text>
                </View>
                <Pressable
                  onLongPress={() => setShowSpeedLimitDebug((prev) => !prev)}
                  delayLongPress={350}
                  style={[styles.speedLimitBadge, styles.speedLimitBadgeFullscreen]}
                  accessibilityRole="button"
                  accessibilityLabel="Toggle speed limit debug"
                >
                  <Text style={[styles.speedLimitBadgeValue, styles.speedLimitBadgeValueFullscreen]} numberOfLines={1} adjustsFontSizeToFit>{currentSpeedLimitMph != null ? currentSpeedLimitMph : '—'}</Text>
                </Pressable>
              </View>}
              {navigationDisplay.trip && remainingPrimary && (
                <View style={[styles.fullscreenDirectionsRemainingRow, isLandscape && styles.fullscreenDirectionsRemainingRowLandscape]}>
                  {remainingPrimaryIcon ? (
                    <MaterialCommunityIcons
                      name={remainingPrimaryIcon}
                      size={18}
                      color="rgba(255,255,255,0.95)"
                      style={styles.fullscreenDirectionsRemainingIcon}
                    />
                  ) : null}
                  <Text style={[styles.fullscreenDirectionsRemaining, isLandscape && styles.fullscreenDirectionsRemainingLandscape]}>{remainingPrimary}</Text>
                </View>
              )}
              {navigationDisplay.trip && remainingSecondary ? (
                <Text style={[styles.fullscreenDirectionsRemainingSub, isLandscape && styles.fullscreenDirectionsRemainingSubLandscape]}>{remainingSecondary}</Text>
              ) : null}
              <Text style={[styles.fullscreenDirectionsHint, isLandscape && styles.fullscreenDirectionsHintLandscape]}>Tap anywhere to exit fullscreen</Text>
            </ScrollView>
          </Pressable>
          <View style={[styles.navigationOptionsOverlay, { top: insets.top + 8 }]}>
            <TouchableOpacity
              style={[styles.navigationOptionsButton, !canEditNavigationOptions && styles.navigationOptionsButtonDisabled]}
              onPress={() => {
                if (showNavigationOptions) {
                  setShowNavigationOptions(false);
                } else if (AppState.currentState === 'active' && isNavigationStationary(stationarySampleRef.current, Date.now())) {
                  setShowNavigationOptions(true);
                }
              }}
              disabled={!canEditNavigationOptions && !showNavigationOptions}
              accessibilityRole="button"
              accessibilityLabel={showNavigationOptions ? "Close navigation settings" : "Navigation settings"}
              accessibilityHint={canEditNavigationOptions ? "" : "Available when stationary"}
              accessibilityState={{ disabled: !canEditNavigationOptions && !showNavigationOptions, expanded: showNavigationOptions }}
            >
              <MaterialCommunityIcons name={showNavigationOptions ? "close" : "cog-outline"} size={26} color="#fff" />
            </TouchableOpacity>
            {showNavigationOptions && (
              <ScrollView style={[styles.navigationOptionsPanel, { maxHeight: Math.max(80, dimensions.height - insets.top - insets.bottom - 80) }]}>
                <Text style={styles.navigationOptionsTitle}>Navigation panel</Text>
                {!canEditNavigationOptions && <Text style={styles.navigationOptionsNotice}>Stop to change these settings.</Text>}
                <NavigationDisplayOptions
                  preferences={navigationDisplay}
                  onChange={updateNavigationDisplay}
                  disabled={!canEditNavigationOptions}
                  textColor="#fff"
                  accentColor="#d4aa32"
                />
              </ScrollView>
            )}
          </View>
          </View>
        </Modal>
      </>
    );
  };

  return (
    <View style={styles.container}>
      {userLocation ? (
        useTomTomMap ? (
          <TomTomEmbeddedMap
            key="coffee-rider-tomtom-map"
            style={StyleSheet.absoluteFill}
            centerLatitude={mapRegion?.latitude ?? userLocation.latitude}
            centerLongitude={mapRegion?.longitude ?? userLocation.longitude}
            cameraTarget={tomTomCameraTarget}
            followZoom={tomTomFollowZoom}
            places={tomTomMapPlaces}
            routeCoordinates={hidePolylines ? [] : routeCoords}
            traveledRouteCoordinates={hidePolylines || !followUser ? [] : tomTomTravelledCoordinates}
            routeColor={getRouteStyle(userTravelMode, theme, isNavigationMode).mainColor}
            fitRoute={!isNavigationMode && !selectedPlace}
            fitRequestId={routeFitRequestId}
            followNavigation={followUser && !hasArrivedAtDestination}
            routeEditingEnabled={!followUser && !activeRide && !selectedPlace && !hidePolylines && !isGeneratingRoute && routeCoords.length > 1}
            onRouteDrag={(event) => {
              const { startLatitude, startLongitude, endLatitude, endLongitude } = event.nativeEvent || {};
              applyRouteDrag(
                { latitude: startLatitude, longitude: startLongitude },
                { latitude: endLatitude, longitude: endLongitude },
              );
            }}
            onPlacePress={(event) => {
              const placeId = event.nativeEvent?.placeId;
              if (placeId) setSelectedPlaceId(placeId);
            }}
            onPlaceLongPress={(event) => {
              const placeId = event.nativeEvent?.placeId;
              console.log("[TomTomMap] Place long press", { placeId, canCreateRoutes: capabilities.canCreateRoutes });
              const place = [...crMarkers, ...searchMarkers].find(marker => String(marker.id) === placeId);
              if (place) {
                setPendingMarker(place);
                setShowMarkerMenu(true);
                return;
              }
              const { latitude, longitude } = event.nativeEvent || {};
              if (Number.isFinite(latitude) && Number.isFinite(longitude)) {
                handleMapLongPressAt(latitude, longitude);
              }
            }}
            onMapLongPress={(event) => {
              const { latitude, longitude } = event.nativeEvent || {};
              console.log("[TomTomMap] Map long press", { latitude, longitude, canCreateRoutes: capabilities.canCreateRoutes });
              if (Number.isFinite(latitude) && Number.isFinite(longitude)) {
                handleMapLongPressAt(latitude, longitude);
              }
            }}
            onCameraChange={(event) => handleRegionChangeComplete(event.nativeEvent)}
          />
        ) : (
        <RouteDragSurface
          style={StyleSheet.absoluteFill}
          routeCoordinates={routeCoords}
          routeEditingEnabled={!followUser && !activeRide && !selectedPlace && !hidePolylines && !isGeneratingRoute && routeCoords.length > 1}
          onRouteDrag={(event) => {
            const { startLatitude, startLongitude, endLatitude, endLongitude } = event.nativeEvent || {};
            applyRouteDrag(
              { latitude: startLatitude, longitude: startLongitude },
              { latitude: endLatitude, longitude: endLongitude },
            );
          }}
        >
        <MapView
          ref={mapRef}
          key={mapKey}
          style={StyleSheet.absoluteFill}
          customMapStyle={null}
          showsUserLocation={followUser}
          pitchEnabled
          showsMyLocationButton={false}
          minZoomLevel={Platform.OS === "ios" ? 1 : 0}
          maxZoomLevel={Platform.OS === "ios" ? 28 : 18}
          onRegionChangeComplete={handleRegionChangeComplete}
          onPress={() => {
            // Don't clear selectedPlace if a marker was just pressed
            if (markerPressedRef.current) {
              return;
            }
            
            if (showFilters) {
              setShowFilters(false);
              return;
            }
            if (!routeCoords.length) {
              setSelectedPlaceId(null);
              clearTempIfSafe();
            }
          }}
          onLongPress={(event) => {
            const { latitude, longitude } = event.nativeEvent.coordinate;
            handleMapLongPressAt(latitude, longitude);
          }}

          initialRegion={{
            latitude: userLocation.latitude,
            longitude: userLocation.longitude,
            latitudeDelta: 0.15,
            longitudeDelta: 0.15,
          }}      
          onMapReady={() => {
            mapReadyRef.current = true;
            setIsMapReady(true);
            attemptRouteFit();
          }}
        >
          {!followUser && userLocation && (
            <Marker
              coordinate={{
                latitude: userLocation.latitude,
                longitude: userLocation.longitude,
              }}
              anchor={{ x: 0.5, y: 0.5 }}
              zIndex={2000}
              tracksViewChanges={false}
            >
              <View
                style={{
                  width: 18,
                  height: 18,
                  borderRadius: 9,
                  backgroundColor: "#2F80ED",
                  alignItems: "center",
                  justifyContent: "center",
                  borderWidth: 2,
                  borderColor: "rgba(255, 255, 255, 0.95)",
                }}
              />
            </Marker>
          )}
          {activeQuery ? searchMarkers.map(renderMarker) : crMarkers.map(renderMarker)}
          {manualStartPoint && (
            <Marker
              coordinate={manualStartPoint}
              anchor={{ x: 0.5, y: 1 }}
              zIndex={950}
            >
              <SvgPin
                icon="flag-checkered"
                fill={theme.colors.accentMid}
                circle={theme.colors.primaryMid}
                stroke={theme.colors.primaryDark}
              />
            </Marker>
          )}

          {routeDestination && (
            <Marker
              coordinate={{
                latitude: routeDestination.latitude,
                longitude: routeDestination.longitude,
              }}
              anchor={{ x: 0.5, y: 1 }}
              zIndex={950}
            >
              <SvgPin
                icon={isHomeDestination ? "home" : "flag-checkered"}
                fill={theme.colors.primary}
                circle={theme.colors.accentMid}
                stroke={theme.colors.danger}
              />
            </Marker>
          )}

          {/* Waypoint markers - show all waypoints in the route */}
          {waypoints.length > 0 && (
            (() => {
              const waypointPinSize = 32;
              const waypointCircleColor = "#2F80ED";
              return waypoints.map((wp, index) => {
                const waypointCoord = normalizeCoord(wp);
                if (!waypointCoord) return null;
                return (
                  <Marker
                    key={`wp-${index}`}
                    coordinate={waypointCoord}
                    anchor={{ x: 0.5, y: 1 }}
                    zIndex={950}
                    tracksViewChanges={Platform.OS === "android"}
                  >
                    <View
                      style={[styles.waypointPinWrap, { width: waypointPinSize, height: waypointPinSize }]}
                      collapsable={false}
                    >
                      <SvgPin
                        size={waypointPinSize}
                        fill="#ffffff"
                        circle={waypointCircleColor}
                        stroke="#ffffff"
                        icon="map-marker"
                        iconColor="transparent"
                      />
                      <Text
                        style={[
                          styles.waypointIndex,
                          { top: waypointPinSize * 0.18, fontSize: 11 },
                        ]}
                      >
                        {index + 1}
                      </Text>
                    </View>
                  </Marker>
                );
              });
            })()
          )}

            {/* Base route - outline layer for pedestrians and cyclists */}
              {(() => {
                const shouldRender = shouldRenderOutline(userTravelMode);
                if (shouldRender && routeCoords.length > 0) {
                  console.log('[POLYLINE MOUNT] base-outline- 0');
                }
                return (
                  <Polyline
                    key="base-outline"
                    coordinates={routeCoords}
                    strokeWidth={shouldRender ? (hidePolylines ? 0 : getRouteStyle(userTravelMode, theme, isNavigationMode).outlineWidth) : 0}
                    strokeColor={getRouteStyle(userTravelMode, theme, isNavigationMode).outlineColor}
                    zIndex={899}
                  />
                );
              })()}
              {/* Base route */}
              {(() => {
                const shouldRender = true;  // Always render, vary strokeWidth
                if (routeCoords.length > 0) {
                  console.log('[POLYLINE MOUNT] base- 0');
                }
                return (
                  <Polyline
                    key="base-route"
                    coordinates={routeCoords}
                    strokeWidth={hidePolylines ? 0 : (routeCoords.length > 0 ? getRouteStyle(userTravelMode, theme, isNavigationMode).mainWidth : 0)}
                    strokeColor={getRouteStyle(userTravelMode, theme, isNavigationMode).mainColor}
                    zIndex={900}
                  />
                );
              })()}

            {/* Traveled route (during Follow Me) - outline layer */}
              {(() => {
                const shouldRender = true;  // Always render, vary strokeWidth
                if (followUser && persistentTravelledPath.length > 1) {
                  console.log('[POLYLINE MOUNT] traveled-outline- 0');
                }
                return (
                  <Polyline
                    key="traveled-outline"
                    coordinates={persistentTravelledPath}
                    strokeWidth={hidePolylines ? 0 : (followUser && persistentTravelledPath.length > 1 ? (isNavigationMode && followUser ? 9 : 7) : 0)}
                    strokeColor={theme.colors.accentDark}
                    zIndex={1000}
                  />
                );
              })()}
              {/* Traveled route (during Follow Me) - always accentMid */}
              {(() => {
                const shouldRender = true;  // Always render, vary strokeWidth
                if (followUser && persistentTravelledPath.length > 1) {
                  console.log('[POLYLINE MOUNT] traveled- 0');
                }
                return (
                  <Polyline
                    key="traveled-route"
                    coordinates={persistentTravelledPath}
                    strokeWidth={hidePolylines ? 0 : (followUser && persistentTravelledPath.length > 1 ? (isNavigationMode && followUser ? 7 : 5) : 0)}
                    strokeColor={theme.colors.accentMid}
                    zIndex={1001}
                  />
                );
              })()}

            {/* Remaining route - outline layer for pedestrians and cyclists */}
              <Polyline
                key="active-outline"
                coordinates={routeCoords}
                strokeWidth={hidePolylines ? 0 : (shouldRenderOutline(userTravelMode) && routeCoords.length > 0 ? (isNavigationMode && followUser ? 9 : (isNavigationMode ? 7 : 5)) : 0)}
                strokeColor={getRouteStyle(userTravelMode, theme, isNavigationMode).outlineColor}
                zIndex={999}
              />
              {/* Remaining route */}
              <Polyline
                key="active-route"
                coordinates={routeCoords}
                strokeWidth={hidePolylines ? 0 : (routeCoords.length > 0 ? (isNavigationMode && followUser ? 7 : (isNavigationMode ? 5 : 3)) : 0)}
                strokeColor={getRouteStyle(userTravelMode, theme, isNavigationMode).mainColor}
                zIndex={1000}
              />

        </MapView>
        </RouteDragSurface>
        )
      ) : (
        <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: theme.colors.primaryDark }}>
          <MaterialCommunityIcons name="map-marker-radius" size={48} color={theme.colors.primaryLight} />
          <Text style={{ color: theme.colors.text, marginTop: 12, fontSize: 16 }}>Getting location...</Text>
          <View style={{ marginTop: 16, flexDirection: 'row', gap: 8 }}>
            <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: theme.colors.primaryLight, opacity: 0.3 }} />
            <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: theme.colors.primaryLight, opacity: 0.6 }} />
            <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: theme.colors.primaryLight, opacity: 1 }} />
          </View>
          {locationWaitExceeded ? (
            <View style={{ marginTop: 16, width: '82%' }}>
              <Text style={{ color: theme.colors.textLight, textAlign: 'center', marginBottom: 12 }}>
                GPS is taking longer than expected. Retry now, or load the map without GPS and continue.
              </Text>
              <Pressable
                onPress={retryLocationBootstrap}
                style={{
                  borderWidth: 1,
                  borderColor: theme.colors.accentMid,
                  borderRadius: 10,
                  paddingVertical: 10,
                  marginBottom: 10,
                  alignItems: 'center',
                }}
              >
                <Text style={{ color: theme.colors.accentMid, fontWeight: '600' }}>Retry GPS</Text>
              </Pressable>
              <Pressable
                onPress={() => setUserLocation(FALLBACK_MAP_CENTER)}
                style={{
                  backgroundColor: theme.colors.accentMid,
                  borderRadius: 10,
                  paddingVertical: 10,
                  alignItems: 'center',
                }}
              >
                <Text style={{ color: theme.colors.intext, fontWeight: '600' }}>Load Map Without GPS</Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      )}

      <View pointerEvents="box-none" style={[StyleSheet.absoluteFill, { top: mapHeaderHeight }]}>
      {/* Mini map showing group members when riding */}
      {(__DEV__ || isTesterBuild) && useTomTomMap && nativeRouteId && userTravelMode !== "bike" && userTravelMode !== "pedestrian" && !activeRide && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={simulateSdkNavigation && followUser && !hasArrivedAtDestination ? "Stop SDK simulation" : "Simulate SDK route"}
          onLongPress={() => {
            if (!simulateSdkNavigation || !followUser || hasArrivedAtDestination) return;
            simulateTomTomDetour()
              .then(() => console.log("[TomTomNavigation] Simulated detour started"))
              .catch(error => showPlatformToast(error.message, "LONG"));
          }}
          onPress={() => {
            if (simulateSdkNavigation && followUser && !hasArrivedAtDestination) {
              setFollowUser(false);
              setSimulateSdkNavigation(false);
            } else {
              setHasArrivedAtDestination(false);
              preferredFollowZoomRef.current = FOLLOW_ZOOM;
              setTomTomFollowZoom(FOLLOW_ZOOM);
              setSimulateSdkNavigation(true);
              setFollowUser(true);
            }
          }}
          style={{ position: "absolute", bottom: 244, left: 16, zIndex: 1200, elevation: 12, flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 6, backgroundColor: theme.colors.primaryDark }}
        >
          <MaterialCommunityIcons name={simulateSdkNavigation && followUser && !hasArrivedAtDestination ? "stop" : "play"} size={18} color={theme.colors.text} />
          <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: "700" }}>
            {simulateSdkNavigation && followUser && !hasArrivedAtDestination ? "Stop SDK simulation" : "Simulate SDK route"}
          </Text>
        </Pressable>
      )}

      {activeRide && riderLocations.length > 0 && (
        <MiniMapWithResponsivePosition
          riderLocations={riderLocations}
          userLocation={userLocation}
          routeCoords={routeCoords}
          routeDestination={routeDestination}
          waypoints={waypoints}
          colorScheme={colorScheme}
          onPressMiniMap={() => setShowMiniMapFullscreen(true)}
        />
      )}

      <Modal
        visible={showMiniMapFullscreen}
        transparent
        animationType="fade"
        supportedOrientations={["portrait", "portrait-upside-down", "landscape", "landscape-left", "landscape-right"]}
        onRequestClose={() => setShowMiniMapFullscreen(false)}
      >
        <View style={styles.miniMapModalOverlay}>
          <View style={styles.miniMapModalCard}>
            <View style={styles.miniMapModalMapWrap}>
              <MiniMap
                riderLocations={riderLocations}
                userLocation={userLocation}
                routeCoords={routeCoords}
                destination={routeDestination}
                waypoints={waypoints}
                showDestination
                showWaypoints
                colorScheme={colorScheme}
                isModal
              />
            </View>
            {renderDirectionsPanel()}
            <TouchableOpacity
              onPress={() => setShowMiniMapFullscreen(false)}
              style={styles.miniMapModalDismiss}
              accessibilityRole="button"
              accessibilityLabel="Collapse mini map"
            >
              <MaterialCommunityIcons name="chevron-down" size={28} color={theme.colors.text} />
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
      
      {showFilters && (
        <View style={styles.filterPanel}>
          <ScrollView
            style={styles.filterScroll}
            contentContainerStyle={styles.filterScrollContent}
            showsVerticalScrollIndicator={false}
          >
           
            {/* MEET-UPS */}
            <Text style={styles.filterSection}>Meet-ups</Text>
            <View style={styles.iconGrid}>
              {FILTER_MEETUPS.map((a) => {
                const active = a.filter === "suitability"
                  ? draftFilters.suitability.has(a.key)
                  : Boolean(draftFilters[a.filter]);

                return (
                  <TouchableOpacity
                    key={a.key}
                    style={[
                      styles.iconButton,
                      active && styles.iconButtonActive,
                    ]}
                    onPress={() =>
                      setDraftFilters((prev) => ({
                        ...prev,
                        ...(a.filter === "suitability"
                          ? { suitability: toggleFilter(prev.suitability, a.key) }
                          : { [a.filter]: !prev[a.filter] }),
                      })
                    )}
                  >
                  <MaterialCommunityIcons
                      name={a.icon || "check"}
                      size={22}
                      color={active ? theme.colors.accentMid : theme.colors.text}
                    />
                    <Text
                      style={[
                        styles.iconLabel,
                        active && styles.iconLabelActive,
                      ]}
                    >
                      {a.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
              <TouchableOpacity
                key="openNow"
                style={[styles.iconButton, draftFilters.openNow && styles.iconButtonActive]}
                onPress={() => setDraftFilters((prev) => ({ ...prev, openNow: !prev.openNow }))}
              >
                <MaterialCommunityIcons name="clock-check-outline" size={22} color={draftFilters.openNow ? theme.colors.accentMid : theme.colors.text} />
                <Text style={[styles.iconLabel, draftFilters.openNow && styles.iconLabelActive]}>Open Now</Text>
              </TouchableOpacity>

              {/* VISITED */}
              {user && (() => {
                const visitedMode = draftFilters.visited || 'any';
                const isShowVisited = visitedMode === 'show';
                const isHideVisited = visitedMode === 'hide';
                const visitedColor = isShowVisited
                  ? '#10b981'
                  : isHideVisited
                    ? '#ef4444'
                    : theme.colors.text;
                const visitedLabel = isShowVisited
                  ? 'Visited (Show)'
                  : isHideVisited
                    ? 'Visited (Hide)'
                    : 'Visited';

                return (
                  <TouchableOpacity
                    key="visited"
                    style={[
                      styles.iconButton,
                      (isShowVisited || isHideVisited) && styles.iconButtonActive,
                    ]}
                    onPress={() =>
                      setDraftFilters((prev) => ({
                        ...prev,
                        visited:
                          prev.visited === 'any'
                            ? 'show'
                            : prev.visited === 'show'
                              ? 'hide'
                              : 'any',
                      }))
                    }
                  >
                    <MaterialCommunityIcons
                      name={isHideVisited ? 'map-marker-remove' : 'map-marker-check'}
                      size={22}
                      color={visitedColor}
                    />
                    <Text
                      style={[
                        styles.iconLabel,
                        (isShowVisited || isHideVisited) && styles.iconLabelActive,
                        (isShowVisited || isHideVisited) && { color: visitedColor },
                      ]}
                    >
                      {visitedLabel}
                    </Text>
                  </TouchableOpacity>
                );
              })()}
            </View>
            

            {/* CATEGORIES */}
            <Text style={styles.filterSection}>Categories</Text>
            <View style={styles.iconGrid}>
              {FILTER_CATEGORIES.map((c) => {
                const active = draftFilters.categories.has(c.key);

                return (
                  <TouchableOpacity
                    key={c.key}
                    style={[
                      styles.iconButton,
                      active && styles.iconButtonActive,
                    ]}
                    onPress={() =>
                      setDraftFilters((prev) => ({
                        ...prev,
                        categories: toggleFilter(prev.categories, c.key),
                      }))
                    }
                  >
                    <SvgPin
                      icon={c.icon}
                      size={32}
                      fill={active ? theme.colors.accentMid : theme.colors.text}
                      circle={active ? theme.colors.accentMid : theme.colors.text}
                      stroke={active ? theme.colors.primaryDark : theme.colors.primaryDark}
                    />

                    <Text
                      style={[
                        styles.iconLabel,
                        active && styles.iconLabelActive,
                      ]}
                    >
                      {c.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            {/* AMENITIES */}
            <Text style={styles.filterSection}>Amenities</Text>
            <View style={styles.iconGrid}>
              {FILTER_AMENITIES.map((a) => {
                const active = draftFilters.amenities.has(a.key);

                return (
                  <TouchableOpacity
                    key={a.key}
                    style={[
                      styles.iconButton,
                      active && styles.iconButtonActive,
                    ]}
                    onPress={() =>
                      setDraftFilters((prev) => ({
                        ...prev,
                        amenities: toggleFilter(prev.amenities, a.key),
                      })
                    )}
                  >
                    <MaterialCommunityIcons
                      name={AMENITY_ICON_MAP[a.key] || "check"}
                      size={22}
                      color={active ? theme.colors.accentMid : theme.colors.text}
                    />
                    <Text
                      style={[
                        styles.iconLabel,
                        active && styles.iconLabelActive,
                      ]}
                    >
                      {a.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}

              {/* SPONSORS (ADMIN ONLY) */}
              {role === "admin" && (
                <TouchableOpacity
                  key="sponsor"
                  style={[
                    styles.iconButton,
                    draftFilters.sponsor && styles.iconButtonActive,
                  ]}
                  onPress={() =>
                    setDraftFilters((prev) => ({
                      ...prev,
                      sponsor: !prev.sponsor,
                    }))
                  }
                >
                  <MaterialCommunityIcons
                    name="star"
                    size={32}
                    color={draftFilters.sponsor ? theme.colors.accentMid : theme.colors.primaryLight}
                  />
                  <Text
                    style={[
                      styles.iconLabel,
                      draftFilters.sponsor && styles.iconLabelActive,
                    ]}
                  >
                    Sponsors
                  </Text>
                </TouchableOpacity>
              )}

            </View>
          </ScrollView>
          <TouchableOpacity
            style={styles.filterClear}
            onPress={() => {
              setDraftFilters(EMPTY_FILTERS);
              setAppliedFilters(EMPTY_FILTERS);
              setShowFilters(false);
            }}
          >
            <Text style={styles.filterClearText}>Clear filters</Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.filterDone}
            onPress={() => {
              setAppliedFilters(draftFilters);
              setShowFilters(false);
            }}
          >
            <Text style={styles.filterDoneText}>Done</Text>
          </TouchableOpacity>

        </View>
      )}
      
      {(isSearchingGoogle || (activeQuery && searchOrigin && !crPlacesLoaded)) && (
        <View style={[styles.routeGeneratingIndicator, { top: insets.top + 76 }]} pointerEvents="none" accessibilityRole="progressbar" accessibilityLabel={isSearchingGoogle ? "Searching Google" : "Searching Coffee Rider"}>
          <ActivityIndicator size="small" color="#ffd85c" />
          <Text style={styles.routeGeneratingText}>{isSearchingGoogle ? "Searching Google..." : "Searching Coffee Rider..."}</Text>
        </View>
      )}

      {searchNotice && (
        <View style={styles.noticeBox}>
          <Text style={styles.noticeTitle}>{searchNotice.title}</Text>
          <Text style={styles.noticeText}>{searchNotice.message}</Text>
        </View>
      )}

      {renderDirectionsPanel()}

      {followUser && !showDirectionsFullscreen && !showMiniMapFullscreen && (
        <>
          <View style={[styles.followActionClusterLeft, { bottom: followControlsBottom }]}>
            {hasUnvisitedWaypoint ? (
              <Pressable
                onPress={handleSkipNextWaypoint}
                style={({ pressed }) => [
                  styles.followActionButton,
                  styles.followSkipButton,
                  pressed && styles.compactActionButtonPressed,
                ]}
                accessibilityRole="button"
                accessibilityLabel="Skip next waypoint and reroute"
              >
                <MaterialCommunityIcons
                  name="map-marker-remove-outline"
                  size={28}
                  color="#FFD85C"
                />
              </Pressable>
            ) : null}
            <Pressable
              onPress={handleTtsToggle}
              style={({ pressed }) => [
                styles.followActionButton,
                styles.followMuteButton,
                pressed && styles.compactActionButtonPressed,
              ]}
              accessibilityRole="button"
              accessibilityLabel={isTtsEnabled ? "Mute navigation voice" : "Unmute navigation voice"}
            >
              <MaterialCommunityIcons
                name={isTtsEnabled ? "volume-high" : "volume-mute"}
                size={29}
                color={isTtsEnabled ? "#FFD85C" : "rgba(245, 245, 240, 0.6)"}
              />
            </Pressable>
          </View>

          <View
            style={[
              styles.followZoomClusterRight,
              {
                bottom: followControlsBottom,
                right: isLandscape ? 124 : 16,
              },
            ]}
          >
            <Pressable
              onPress={() => adjustFollowZoom(1)}
              style={({ pressed }) => [
                styles.followZoomButton,
                pressed && styles.compactActionButtonPressed,
              ]}
              accessibilityRole="button"
              accessibilityLabel="Zoom in while in Follow Me mode"
            >
              <Text style={styles.followZoomGlyph}>+</Text>
            </Pressable>
            <Pressable
              onPress={() => adjustFollowZoom(-1)}
              style={({ pressed }) => [
                styles.followZoomButton,
                pressed && styles.compactActionButtonPressed,
              ]}
              accessibilityRole="button"
              accessibilityLabel="Zoom out while in Follow Me mode"
            >
              <Text style={styles.followZoomGlyph}>-</Text>
            </Pressable>
          </View>
        </>
      )}

      {isGeneratingRoute && (
        <View style={[styles.routeGeneratingIndicator, { top: insets.top + 76 }]} pointerEvents="none" accessibilityRole="progressbar" accessibilityLabel="Generating route">
          <ActivityIndicator size="small" color="#ffd85c" />
          <Text style={styles.routeGeneratingText}>Generating route...</Text>
        </View>
      )}

      {postbox && (
        <View style={[
          styles.postbox,
          postbox.type === 'error' && styles.postboxError,
          postbox.type === 'warning' && styles.postboxWarning,
          postbox.type === 'success' && styles.postboxSuccess,
          postbox.type === 'info' && styles.postboxInfo,
        ]}>
          {postbox.title && <Text style={styles.postboxTitle}>{postbox.title}</Text>}
          <Text style={styles.postboxText}>{postbox.message}</Text>
        </View>
      )}

      {showSpeedLimitDebug && (
        <View style={styles.speedLimitDebugPanel} pointerEvents="none">
          <Text style={styles.speedLimitDebugTitle}>Speed limit debug</Text>
          <Text style={styles.speedLimitDebugRow}>
            raw {Number.isFinite(rawSpeedLimitMph) ? Math.round(rawSpeedLimitMph) : '--'} {speedUnitLabel} | shown {Number.isFinite(currentSpeedLimitMph) ? currentSpeedLimitMph : '--'}
          </Text>
          <Text style={styles.speedLimitDebugRow}>
            progress {Number.isFinite(speedLimitDebug?.routeProgressMeters) ? speedLimitDebug.routeProgressMeters : '--'} m | seg {Number.isFinite(speedLimitDebug?.segmentIndex) ? speedLimitDebug.segmentIndex : '--'}
          </Text>
          <Text style={styles.speedLimitDebugRow}>
            section {Number.isFinite(speedLimitDebug?.activeIndex) ? speedLimitDebug.activeIndex + 1 : '--'}/{Number.isFinite(speedLimitDebug?.totalSections) ? speedLimitDebug.totalSections : '--'} ({speedLimitDebug?.matchedBy || '--'})
          </Text>
          <Text style={styles.speedLimitDebugRow}>
            limit {Number.isFinite(rawSpeedLimitMph) ? Math.round(rawSpeedLimitMph) : '--'} {speedUnitLabel}
          </Text>
          <Text style={styles.speedLimitDebugRow}>
            range {Number.isFinite(speedLimitDebug?.section?.startProgressMeters) ? Math.round(speedLimitDebug.section.startProgressMeters) : '--'}-{Number.isFinite(speedLimitDebug?.section?.endProgressMeters) ? Math.round(speedLimitDebug.section.endProgressMeters) : '--'} m
          </Text>
          <Text style={styles.speedLimitDebugRow}>
            points {Number.isFinite(speedLimitDebug?.section?.startPointIndex) ? speedLimitDebug.section.startPointIndex : '--'}-{Number.isFinite(speedLimitDebug?.section?.endPointIndex) ? speedLimitDebug.section.endPointIndex : '--'}
          </Text>
        </View>
      )}

      {!followUser && !activeRide && (
        <WaypointsList
          waypoints={displayWaypoints}
          onClearAll={clearNavigationIntent}
          onWaypointRemoved={(removedTitle) => {
            setPostbox({
              type: 'error',
              title: 'Waypoint removed',
              message: `${removedTitle || 'Waypoint'} removed from route.`,
            });
          }}
          routeOrigin={manualStartPoint || userLocation}
          isLandscape={isLandscape}
          distanceUnit={distanceUnits}
          // Always pass routedTotalMeters from state, fallback to routeMeta if needed
          routedTotalMeters={
            typeof routeDistanceMeters === 'number' && routeDistanceMeters > 0
              ? routeDistanceMeters
              : (typeof routeMeta?.distanceMeters === 'number' && routeMeta.distanceMeters > 0
                  ? routeMeta.distanceMeters
                  : undefined)
          }
          // Pass route duration in seconds
          routedTotalDurationSeconds={
            typeof routeMeta?.durationSeconds === 'number' && routeMeta.durationSeconds > 0
              ? routeMeta.durationSeconds
              : undefined
          }
        />
      )}

      {hasRouteIntent && !selectedPlace && !followUser && !activeRide && routeCoords.length > 1 && (
        <View style={[styles.placeRouteActions, { bottom: insets.bottom + 64 }]}>
          <TouchableOpacity style={[styles.placeRouteAction, dimensions.width < 500 && styles.compactPlaceRouteAction]} onPress={clearNavigationIntent} accessibilityRole="button" accessibilityLabel="Clear route">
            <MaterialCommunityIcons name="close-circle-outline" size={20} color={theme.colors.text} />
            <Text style={[styles.placeRouteActionText, dimensions.width < 500 && styles.compactPlaceRouteActionText]} numberOfLines={2} adjustsFontSizeToFit>Clear</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.placeRouteAction, dimensions.width < 500 && styles.compactPlaceRouteAction, (!canSaveRoute || !placeRouteActionsReady) && styles.placeRouteActionDisabled]} onPress={() => setShowSaveRouteModal(true)} disabled={!canSaveRoute || !placeRouteActionsReady} accessibilityRole="button" accessibilityLabel="Save route" accessibilityState={{ disabled: !canSaveRoute || !placeRouteActionsReady }}>
            <MaterialCommunityIcons name="content-save-outline" size={20} color={theme.colors.text} />
            <Text style={[styles.placeRouteActionText, dimensions.width < 500 && styles.compactPlaceRouteActionText]} numberOfLines={2} adjustsFontSizeToFit>Save</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.placeRouteAction, dimensions.width < 500 && styles.compactPlaceRouteAction, (!user?.uid || !routeMeta || !capabilities.canSaveRoutes || !capabilities.canShareRoutes || isStartingActiveRide || !placeRouteActionsReady) && styles.placeRouteActionDisabled]} onPress={openRideInviteModal} disabled={!user?.uid || !routeMeta || !capabilities.canSaveRoutes || !capabilities.canShareRoutes || isStartingActiveRide || !placeRouteActionsReady} accessibilityRole="button" accessibilityLabel="Invite To Ride" accessibilityState={{ disabled: !user?.uid || !routeMeta || !capabilities.canSaveRoutes || !capabilities.canShareRoutes || isStartingActiveRide || !placeRouteActionsReady }}>
            <MaterialCommunityIcons name="account-multiple-plus" size={20} color={theme.colors.text} />
            <Text style={[styles.placeRouteActionText, dimensions.width < 500 && styles.compactPlaceRouteActionText]} numberOfLines={2} adjustsFontSizeToFit>Invite To Ride</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.placeRouteAction, dimensions.width < 500 && styles.compactPlaceRouteAction, (!capabilities.canNavigate || !placeRouteActionsReady) && styles.placeRouteActionDisabled]} onPress={toggleFollowMe} disabled={!capabilities.canNavigate || !placeRouteActionsReady} accessibilityRole="button" accessibilityLabel="Start Ride" accessibilityState={{ disabled: !capabilities.canNavigate || !placeRouteActionsReady }}>
            <MaterialCommunityIcons name="navigation" size={20} color={theme.colors.text} />
            <Text style={[styles.placeRouteActionText, dimensions.width < 500 && styles.compactPlaceRouteActionText]} numberOfLines={2} adjustsFontSizeToFit>Start Ride</Text>
          </TouchableOpacity>
        </View>
      )}

      {routeAlternatives.length > 1 && hasRouteIntent && !selectedPlace && !followUser && !activeRide && (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ gap: 8, paddingHorizontal: 16 }}
          style={{ position: "absolute", left: 0, right: 0, bottom: saveButtonBottom + 56, zIndex: 2400 }}
        >
          {routeAlternatives.map((alternative) => {
            const selected = alternative.roundTrip ? alternative.id === selectedRoundTripId : alternative.nativeRouteId === nativeRouteId;
            const minutes = Number.isFinite(Number(alternative.duration))
              ? `${Math.round(Number(alternative.duration) / 60)} min`
              : "ETA unavailable";
            const distance = Number.isFinite(Number(alternative.distance))
              ? formatDistanceForUnit(Number(alternative.distance), distanceUnits)
              : "Distance unavailable";
            return (
              <Pressable
                key={alternative.id || alternative.nativeRouteId}
                accessibilityRole="button"
                accessibilityState={{ selected, disabled: isSelectingAlternative || isGeneratingRoute }}
                accessibilityLabel={`${alternative.label}, ${distance}, ${minutes}${selected ? ', selected' : ''}`}
                disabled={isSelectingAlternative || isGeneratingRoute}
                onPress={() => selectTomTomAlternative(alternative)}
                style={{
                  minWidth: 132,
                  paddingHorizontal: 12,
                  paddingVertical: 9,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: selected ? theme.colors.accentMid : theme.colors.inputBorder,
                  backgroundColor: selected ? theme.colors.primaryDark : theme.colors.surface,
                  opacity: isSelectingAlternative || isGeneratingRoute ? 0.7 : 1,
                  elevation: 6,
                }}
              >
                <Text numberOfLines={1} style={{ color: theme.colors.text, fontSize: 12, fontWeight: "700" }}>
                  {alternative.label || "Alternative"}{selected ? " · Selected" : ""}
                </Text>
                <Text numberOfLines={1} style={{ color: theme.colors.textMuted, fontSize: 11, marginTop: 3 }}>
                  {distance} · {minutes}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      )}

      {!followUser && !activeRide && (
        <SearchBar
          value={searchInput}
          onChange={setSearchInput}
          onSubmit={(query) => {
            if (query !== activeQuery || mapRegion !== searchOrigin) setGooglePois([]);
            setActiveQuery(query);
            setSearchOrigin(mapRegion);
          }}
          onClear={clearSearch}
          onFilterPress={() => setShowFilters(prev => !prev)}
          filtersActive={filtersActive}
          onRouteTypePress={() => {
            if (!requireAdvancedRoutingAccess('change route optimization')) {
              return;
            }
            setShowRouteTypeSelector(true);
          }}
          routeTypeActive={hasRoute}
          isLandscape={isLandscape}
        />
      )}
      

      {selectedPlace && (
        <PlaceCard
          key={selectedPlace.id}
          place={selectedPlace}
          userLocation={userLocation}
          hasRoute={placeRouteActionsReady && isSameRoutePoint(selectedPlace, routeDestination || waypoints[waypoints.length - 1])}
          routeMeta={routeMeta}
          isLandscape={isLandscape}
          isVisited={visitedPlaceIds.has(selectedPlace?.id)}
          onMarkVisited={markVisited}
          showRideActions={!followUser && !activeRide}
          routeReady={placeRouteActionsReady}
          canAddStop={Boolean(capabilities.canCreateRoutes && normalizeCoord(selectedPlace) && !isSameRoutePoint(selectedPlace, routeDestination || waypoints[waypoints.length - 1]) && !waypoints.some(point => isSameRoutePoint(point, selectedPlace)))}
          canSaveRoute={Boolean(canSaveRoute)}
          onAddStop={addPlaceAsStop}
          onSaveRoute={() => setShowSaveRouteModal(true)}
          canInviteRide={Boolean(user?.uid && routeMeta && capabilities.canSaveRoutes && capabilities.canShareRoutes && !isStartingActiveRide)}
          canStartRide={capabilities.canNavigate === true}
          onInviteRide={openRideInviteModal}
          onStartRide={toggleFollowMe}
          onRoute={(placeArg) => {
            // If somehow a Google place slips through, promote it before routing so it behaves like CR
            if (placeArg?.source === "google") {
              const temp = promoteGoogleToTempCr(placeArg);
              if (temp) {
                setSelectedPlaceId(temp.id);
                handleRoute(temp);
              }
              return;
            }
            handleRoute(placeArg);
          }}
          onShowRouteOptions={(placeArg) => {
            if (!placeArg) {
              return;
            }

            const markerPlace = {
              latitude: placeArg.latitude ?? placeArg.lat,
              longitude: placeArg.longitude ?? placeArg.lng,
              title: placeArg.title || placeArg.name || "Selected Place",
              source: placeArg.source || "cr",
              id: placeArg.id,
            };

            if (!Number.isFinite(markerPlace.latitude) || !Number.isFinite(markerPlace.longitude)) {
              console.warn('[PlaceCard] Unable to open route options due to missing coordinates:', placeArg);
              return;
            }

            setPendingMarker(markerPlace);
            setShowMarkerMenu(true);
          }}
          onClearRoute={clearRoute}
          onClose={dismissPlaceCard}
          onKeepRoute={dismissPlaceCard}
          onNavigate={handleNavigate}
          onPlaceCreated={(newPlace) => {
            // Show feedback
            const placeName = newPlace.title || newPlace.name || "Place";
            setPostbox({
              title: "Place added",
              message: `${placeName} has been added to Coffee Rider`,
            });

            // Store the newly created place temporarily
            setNewlyCreatedPlace(newPlace);
            
            // Switch selection to the newly created place
            setSelectedPlaceId(newPlace.id);
          }}
          onAddWaypoint={(placeArg) => {
            if (!requireAdvancedRoutingAccess('add waypoints and multi-stop routes')) {
              return;
            }
            addFromPlace(placeArg);
          }}
        />
      )}

      {/* Marker long press menu - just routing options, no "Add new place" */}
      <Modal visible={showMarkerMenu} transparent animationType="fade" onDismiss={showPendingRoundTripOptions}>
        <View style={styles.pointMenuOverlay}>
          <View style={styles.pointMenu}>
            <Pressable
              onPress={() => {
                closeMarkerMenu();
                if (pendingMarker) {
                  handleRoute(pendingMarker, { showRouteActions: true });
                }
              }}
              style={({ pressed }) => [
                styles.pointMenuItem,
                pressed && { backgroundColor: theme.colors.primaryDark },
              ]}
            >
              <MaterialCommunityIcons
                name="flag-checkered"
                size={26}
                color={theme.colors.accentMid}
                style={{ marginRight: 12 }}
              />
              <Text style={styles.pointMenuText}>Add as destination</Text>
            </Pressable>

            <Pressable
              onPress={async () => {
                closeMarkerMenu();
                if (!requireAdvancedRoutingAccess('add waypoints and multi-stop routes')) {
                  return;
                }
                if (pendingMarker) {
                  setSelectedPlaceId(null);
                  addFromPlace(pendingMarker);
                }
              }}
              style={({ pressed }) => [
                styles.pointMenuItem,
                pressed && { backgroundColor: theme.colors.primaryDark },
              ]}
            >
              <MaterialCommunityIcons
                name="map-marker-plus"
                size={26}
                color={theme.colors.accentMid}
                style={{ marginRight: 12 }}
              />
              <Text style={styles.pointMenuText}>Add as waypoint</Text>
            </Pressable>

            <Pressable
              onPress={() => {
                closeMarkerMenu();
                if (pendingMarker) {
                  setSelectedPlaceId(null);
                  applyExplicitStartPoint({
                    latitude: pendingMarker.latitude,
                    longitude: pendingMarker.longitude,
                    title: pendingMarker.title || pendingMarker.name || 'Custom Location',
                  });
                }
              }}
              style={({ pressed }) => [
                styles.pointMenuItem,
                pressed && { backgroundColor: theme.colors.primaryDark },
              ]}
            >
              <MaterialCommunityIcons
                name="flag-triangle"
                size={26}
                color={theme.colors.accentMid}
                style={{ marginRight: 12 }}
              />
              <Text style={styles.pointMenuText}>Add as start point</Text>
            </Pressable>

            {userTravelMode === 'motorcycle' && !followUser && !activeRide && (
              <Pressable accessibilityRole="button" onPress={() => openRoundTripOptions(pendingMarker)} style={styles.pointMenuItem}>
                <MaterialCommunityIcons name="map-marker-path" size={26} color={theme.colors.accentMid} style={{ marginRight: 12 }} />
                <Text style={styles.pointMenuText}>Create round trip</Text>
              </Pressable>
            )}
            <Pressable
              onPress={closeMarkerMenu}
              style={({ pressed }) => [
                styles.pointMenuItem,
                pressed && { backgroundColor: theme.colors.primaryDark },
              ]}
            >
              <Text style={styles.pointMenuCancelText}>Cancel</Text>
            </Pressable>
          </View>
        </View>
      </Modal>

      <Modal visible={showAddPointMenu} transparent animationType="fade" onDismiss={showPendingRoundTripOptions}>
        <View style={styles.pointMenuOverlay}>
          <View style={styles.pointMenu}>
            <Pressable
              onPress={handleSetDestination}
              style={({ pressed }) => [
                styles.pointMenuItem,
                pressed && { backgroundColor: theme.colors.primaryDark },
              ]}
            >
              <MaterialCommunityIcons
                name="flag-checkered"
                size={26}
                color={theme.colors.accentMid}
                style={{ marginRight: 12 }}
              />
              <Text style={styles.pointMenuText}>Add as destination</Text>
            </Pressable>

            <Pressable
              onPress={handleAddWaypoint}
              style={({ pressed }) => [
                styles.pointMenuItem,
                pressed && { backgroundColor: theme.colors.primaryDark },
              ]}
            >
              <MaterialCommunityIcons
                name="map-marker-plus"
                size={26}
                color={theme.colors.accentMid}
                style={{ marginRight: 12 }}
              />
              <Text style={styles.pointMenuText}>Add as waypoint</Text>
            </Pressable>

            <Pressable
              onPress={handleSetStart}
              style={({ pressed }) => [
                styles.pointMenuItem,
                pressed && { backgroundColor: theme.colors.primaryDark },
              ]}
            >
              <MaterialCommunityIcons
                name="flag-triangle"
                size={26}
                color={theme.colors.accentMid}
                style={{ marginRight: 12 }}
              />
              <Text style={styles.pointMenuText}>Add as start point</Text>
            </Pressable>

            {userTravelMode === 'motorcycle' && !followUser && !activeRide && (
              <Pressable accessibilityRole="button" onPress={() => openRoundTripOptions(pendingMapPoint)} style={styles.pointMenuItem}>
                <MaterialCommunityIcons name="map-marker-path" size={26} color={theme.colors.accentMid} style={{ marginRight: 12 }} />
                <Text style={styles.pointMenuText}>Create round trip</Text>
              </Pressable>
            )}
            {!routeCoords.length && capabilities.canCreateCrPlaces && (
              <Pressable
                onPress={() => {
                  closeAddPointMenu();
                  const newPlace = {
                    id: `new-${Date.now()}`,
                    latitude: pendingMapPoint?.latitude,
                    longitude: pendingMapPoint?.longitude,
                    title: pendingMapPoint?.geocodeResult || "New Place",
                    _temp: true,
                    source: "cr",
                  };
                  setTempCrPlace(newPlace);
                  setSelectedPlaceId(newPlace.id);
                }}
                style={({ pressed }) => [
                  styles.pointMenuItem,
                  pressed && { backgroundColor: theme.colors.primaryDark },
                ]}
              >
                <MaterialCommunityIcons
                  name="plus-circle"
                  size={26}
                  color={theme.colors.accentMid}
                  style={{ marginRight: 12 }}
                />
                <Text style={styles.pointMenuText}>Add new place here</Text>
              </Pressable>
            )}
            <Pressable
              onPress={closeAddPointMenu}
              style={({ pressed }) => [
                styles.pointMenuItem,
                pressed && { backgroundColor: theme.colors.primaryDark },
              ]}
            >
              <Text style={styles.pointMenuCancelText}>Cancel</Text>
            </Pressable>
          </View>
        </View>
      </Modal>

      <Modal visible={showRefreshRouteMenu} transparent animationType="slide">
        <Pressable style={styles.refreshMenuOverlay} onPress={closeRefreshRouteMenu}>
          <View style={styles.refreshMenu}>
            <Pressable
              onPress={handleRefreshRouteToNextWaypoint}
              style={({ pressed }) => [
                styles.refreshMenuItem,
                pressed && { backgroundColor: theme.colors.primaryDark },
              ]}
            >
              <MaterialCommunityIcons
                name="refresh"
                size={28}
                color={theme.colors.accentMid}
                style={{ marginRight: 12 }}
              />
              <Text style={styles.refreshMenuText}>Refresh route from current location</Text>
            </Pressable>

            <Pressable
              onPress={handleSkipNextWaypoint}
              style={({ pressed }) => [
                styles.refreshMenuItem,
                pressed && { backgroundColor: theme.colors.primaryDark },
              ]}
            >
              <MaterialCommunityIcons
                name="map-marker-remove-outline"
                size={28}
                color={theme.colors.warning || "#FFD85C"}
                style={{ marginRight: 12 }}
              />
              <Text style={styles.refreshMenuText}>Skip next waypoint and reroute</Text>
            </Pressable>

            <Pressable
              onPress={closeRefreshRouteMenu}
              style={({ pressed }) => [
                styles.refreshMenuItem,
                styles.refreshMenuCancel,
                pressed && { backgroundColor: theme.colors.primaryDark },
              ]}
            >
              <Text style={styles.refreshMenuCancelText}>Cancel</Text>
            </Pressable>
          </View>
        </Pressable>
      </Modal>

      {/* Save Route Modal */}
      <Modal
        visible={showRideInviteModal}
        transparent
        animationType="slide"
        onRequestClose={() => { if (!sendingRideInvite) setShowRideInviteModal(false); }}
      >
        <View style={styles.saveRouteModalOverlay}>
          <View style={[styles.saveRouteModalContent, { maxHeight: "84%" }]}>
            <Text style={styles.saveRouteModalTitle}>Invite to ride</Text>
            <Text style={{ color: theme.colors.textMuted, marginBottom: 12 }}>
              Choose a group you share. Only its members can access this route and join live location sharing.
            </Text>
            <Text style={{ color: theme.colors.text, fontWeight: "600", marginBottom: 6 }}>Route Name</Text>
            <TextInput
              style={[styles.saveRouteInput, { marginBottom: 12 }]}
              placeholder="Route name"
              placeholderTextColor={theme.colors.primaryLight}
              value={rideInviteRouteName}
              onChangeText={setRideInviteRouteName}
              autoCapitalize="words"
              returnKeyType="done"
              editable={!sendingRideInvite}
            />
            <TextInput
              style={styles.saveRouteInput}
              placeholder={rideInviteGroupId ? "Filter group members" : "Search your groups"}
              placeholderTextColor={theme.colors.primaryLight}
              value={rideInviteSearch}
              onChangeText={setRideInviteSearch}
              autoCapitalize="none"
            />
            <ScrollView keyboardShouldPersistTaps="handled" style={{ flexShrink: 1, marginTop: 10 }}>
              {!rideInviteGroupId ? (
                rideInviteGroupsLoading ? (
                  <Text style={{ color: theme.colors.textMuted, paddingVertical: 12 }}>Loading your groups…</Text>
                ) : rideInviteGroups.filter(group => String(group.name || "").toLowerCase().includes(rideInviteSearch.trim().toLowerCase())).map(group => (
                  <TouchableOpacity
                    key={group.id}
                    onPress={() => { setRideInviteGroupId(group.id); setRideInviteSearch(""); setRideInviteRecipientId(null); }}
                    style={{ padding: 12, borderRadius: 7, backgroundColor: theme.colors.primaryDark, marginBottom: 7 }}
                  >
                    <Text style={{ color: theme.colors.text, fontWeight: "600" }}>{group.name || "Untitled group"}</Text>
                  </TouchableOpacity>
                ))
              ) : (
                <>
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
                    <Text style={{ color: theme.colors.text, fontWeight: "700", flex: 1 }}>
                      {rideInviteGroups.find(group => group.id === rideInviteGroupId)?.name || "Selected group"}
                    </Text>
                    <TouchableOpacity onPress={() => { setRideInviteGroupId(null); setRideInviteRecipientId(null); setRideInviteSearch(""); }}>
                      <Text style={{ color: theme.colors.tabBarInactive, fontWeight: "700" }}>Change</Text>
                    </TouchableOpacity>
                  </View>
                  <View style={{ flexDirection: "row", gap: 8, marginBottom: 10 }}>
                    {[{ id: "group", title: "Whole group" }, { id: "person", title: "One person" }].map(option => (
                      <TouchableOpacity
                        key={option.id}
                        onPress={() => { setRideInviteRecipientMode(option.id); setRideInviteRecipientId(null); }}
                        style={{ flex: 1, paddingVertical: 10, alignItems: "center", borderRadius: 7, backgroundColor: rideInviteRecipientMode === option.id ? theme.colors.accentMid : theme.colors.primaryDark }}
                      >
                        <Text style={{ color: rideInviteRecipientMode === option.id ? theme.colors.primaryDark : theme.colors.text, fontWeight: "700" }}>{option.title}</Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                  {rideInviteRecipientMode === "person" ? (
                    rideInviteMembersLoading ? (
                      <Text style={{ color: theme.colors.textMuted, paddingVertical: 12 }}>Loading group members…</Text>
                    ) : rideInviteMembers
                      .filter(member => member.uid !== user?.uid && member.status !== "left" && member.status !== "kicked")
                      .filter(member => `${member.displayName || ""} ${member.email || ""}`.toLowerCase().includes(rideInviteSearch.trim().toLowerCase()))
                      .map(member => (
                        <TouchableOpacity
                          key={member.uid}
                          onPress={() => setRideInviteRecipientId(member.uid)}
                          style={{ padding: 12, borderRadius: 7, borderWidth: 1, borderColor: rideInviteRecipientId === member.uid ? theme.colors.accentMid : theme.colors.inputBorder, backgroundColor: theme.colors.primaryDark, marginBottom: 7 }}
                        >
                          <Text style={{ color: theme.colors.text }}>{member.displayName || member.email || "Group member"}{rideInviteRecipientId === member.uid ? " · Selected" : ""}</Text>
                        </TouchableOpacity>
                      ))
                  ) : (
                    <Text style={{ color: theme.colors.textMuted, paddingVertical: 8 }}>
                      {rideInviteMembers.filter(member => member.uid !== user?.uid && member.status !== "left" && member.status !== "kicked").length} group members will be invited.
                    </Text>
                  )}
                </>
              )}
            </ScrollView>
            {rideInviteGroupId ? (
              <>
                <Text style={{ color: theme.colors.text, fontWeight: "600", marginTop: 12, marginBottom: 6 }}>Proposed start time</Text>
                <TextInput
                  style={styles.saveRouteInput}
                  placeholder="e.g. Today, 6:30 PM"
                  placeholderTextColor={theme.colors.primaryLight}
                  value={rideInviteStartTime}
                  onChangeText={setRideInviteStartTime}
                />
              </>
            ) : null}
            <View style={styles.saveRouteModalButtons}>
              <TouchableOpacity
                style={[styles.saveRouteModalButton, styles.saveRouteModalButtonSave, { opacity: sendingRideInvite || isStartingActiveRide ? 0.65 : 1 }]}
                onPress={handleSendRideInvitation}
                disabled={sendingRideInvite || isStartingActiveRide || !rideInviteGroupId || (rideInviteRecipientMode === "person" && !rideInviteRecipientId)}
              >
                <Text style={styles.saveRouteModalButtonText}>{sendingRideInvite || isStartingActiveRide ? "Starting…" : "Send Join Ride"}</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.saveRouteModalButton, styles.saveRouteModalButtonCancel]}
                onPress={() => setShowRideInviteModal(false)}
                disabled={sendingRideInvite}
              >
                <Text style={styles.saveRouteModalButtonTextCancel}>Cancel</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      <Modal
        visible={showSaveRouteModal}
        transparent
        animationType="slide"
        onRequestClose={() => {
          setShowSaveRouteModal(false);
          setSaveRouteName("");
        }}
      >
        <View style={styles.saveRouteModalOverlay}>
          <View style={styles.saveRouteModalContent}>
            <Text style={styles.saveRouteModalTitle}>Save Route</Text>
            
            <TextInput
              style={styles.saveRouteInput}
              placeholder={currentLoadedRouteId ? "Leave blank to update current route" : "Route name (optional)"}
              placeholderTextColor={theme.colors.primaryLight}
              value={saveRouteName}
              onChangeText={setSaveRouteName}
              returnKeyType="done"
            />

            <View style={styles.saveRouteModalButtons}>
              <TouchableOpacity
                style={[styles.saveRouteModalButton, styles.saveRouteModalButtonSave]}
                onPress={() => handleSaveRoute(saveRouteName || undefined)}
              >
                <Text style={styles.saveRouteModalButtonText}>Save</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={[styles.saveRouteModalButton, styles.saveRouteModalButtonCancel]}
                onPress={() => {
                  setShowSaveRouteModal(false);
                  setSaveRouteName("");
                }}
              >
                <Text style={styles.saveRouteModalButtonTextCancel}>Cancel</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* Save Ride Modal */}
      <Modal
        visible={showSaveRideModal}
        transparent
        animationType="slide"
        onRequestClose={() => {
          setShowSaveRideModal(false);
          setSaveRideName("");
          setPendingRidePolyline(null);
          setViewedRideId(null);
        }}
      >
        <View style={styles.saveRouteModalOverlay}>
          <View style={styles.saveRouteModalContent}>
            <Text style={styles.saveRouteModalTitle}>
              {viewedRideId ? "Save as Route" : "Save Ride"}
            </Text>
            
            <TextInput
              style={styles.saveRouteInput}
              placeholder={viewedRideId ? "Route name" : "Ride name (optional)"}
              placeholderTextColor={theme.colors.primaryLight}
              value={saveRideName}
              onChangeText={setSaveRideName}
              returnKeyType="done"
            />

            <View style={styles.saveRouteModalButtons}>
              <TouchableOpacity
                style={[styles.saveRouteModalButton, styles.saveRouteModalButtonSave, savingRide && { opacity: 0.6 }]}
                onPress={() => handleSaveRide(saveRideName || undefined)}
                disabled={savingRide}
              >
                <Text style={styles.saveRouteModalButtonText}>
                  {savingRide ? "Saving..." : (viewedRideId ? "Save as Route" : "Save")}
                </Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={[styles.saveRouteModalButton, styles.saveRouteModalButtonCancel]}
                onPress={() => {
                  setShowSaveRideModal(false);
                  setSaveRideName("");
                  setPendingRidePolyline(null);
                  setViewedRideId(null);
                }}
              >
                <Text style={styles.saveRouteModalButtonTextCancel}>Cancel</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* Route Type Selector Modal */}
      <MapRouteTypeSelector
        visible={showRouteTypeSelector}
        onClose={() => setShowRouteTypeSelector(false)}
      />
      <RoundTripOptions
        visible={Boolean(roundTripStart)}
        unit={distanceUnits}
        startTitle={roundTripStart?.title}
        loading={isPlanningRoundTrip}
        onClose={() => setRoundTripStart(null)}
        onCreate={confirmRoundTrip}
      />

      {/* First-load tip for free users */}
      {showMapTip && (
        <View pointerEvents="none" style={styles.mapTipToast}>
          <Text style={styles.mapTipText}>
            {mapTipMessage}
          </Text>
        </View>
      )}
      </View>
    </View>
  );
}
const styles = StyleSheet.create({
  container: {
    flex: 1,
  },


  junctionDistanceTouchable: {
    backgroundColor: 'rgba(255,0,0,0.2)',
    borderRadius: 8,
    padding: 12,
  },

  recenterButton: {
    position: "absolute",
    right: 16,
    bottom: 95,
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: "#1f2937",
    justifyContent: "center",
    alignItems: "center",
    elevation: 4,
  },

  miniMapContainer: {
    position: "absolute",
    bottom: 100,
    right: 16,
    width: 110,
    height: 200,
    borderRadius: 12,
    overflow: "hidden",
    backgroundColor: theme.colors.surface,
    borderWidth: 2,
    borderColor: theme.colors.primary,
    elevation: 8,
    shadowColor: "#000",
    shadowOpacity: 0.3,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 4 },
  },

  miniMapPressed: {
    opacity: 0.9,
  },

  miniMapModalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0)',
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 0,
  },

  miniMapModalCard: {
    width: '100%',
    height: '100%',
    backgroundColor: 'transparent',
    borderRadius: 0,
    overflow: 'hidden',
    borderWidth: 0,
  },

  miniMapModalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
    backgroundColor: theme.colors.primaryDark,
  },

  miniMapModalTitle: {
    color: theme.colors.text,
    fontSize: 16,
    fontWeight: '700',
  },

  miniMapModalCloseButton: {
    width: 36,
    height: 36,
    borderRadius: 18,
    justifyContent: 'center',
    alignItems: 'center',
  },

  miniMapModalMapWrap: {
    flex: 1,
    padding: 0,
  },

  miniMapModalDismiss: {
    position: 'absolute',
    bottom: 24,
    alignSelf: 'center',
    width: 46,
    height: 46,
    borderRadius: 23,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: 'rgba(20, 24, 35, 0.85)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.2)',
    zIndex: 2100,
    elevation: 10,
  },


  speedLimitDebugPanel: {
    position: "absolute",
    top: 110,
    left: 12,
    maxWidth: 300,
    padding: 10,
    borderRadius: 10,
    backgroundColor: "rgba(10, 15, 25, 0.85)",
    borderWidth: 1,
    borderColor: "rgba(255, 255, 255, 0.12)",
    zIndex: 3500,
  },
  speedLimitDebugTitle: {
    fontSize: 12,
    fontWeight: "700",
    color: "#e5e7eb",
    marginBottom: 4,
  },
  speedLimitDebugRow: {
    fontSize: 11,
    color: "#cbd5f5",
    marginBottom: 2,
  },
  noticeBox: {
    position: "absolute",
    top: 70,
    left: 16,
    right: 16,
    padding: 12,
    borderRadius: 10,
    backgroundColor: "#1f2937", // dark slate
    zIndex: 2000,
    elevation: 6,
  },

  noticeTitle: {
    fontSize: 14,
    fontWeight: "600",
    color: "#fbbf24", // amber
    marginBottom: 2,
  },

  noticeText: {
    fontSize: 13,
    color: "#e5e7eb",
  },
  routeGeneratingIndicator: {
    position: "absolute",
    alignSelf: "center",
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 10,
    maxWidth: "90%",
    backgroundColor: "#122a35",
    borderRadius: 6,
    elevation: 8,
    zIndex: 3001,
  },
  routeGeneratingText: {
    color: "#fff",
    fontSize: 14,
    fontWeight: "600",
  },
  postbox: {
    position: "absolute",
    bottom: 100,
    left: 16,
    right: 16,
    padding: 16,
    borderRadius: 12,
    backgroundColor: theme.colors.accentMid, // default blue
    zIndex: 10000,
    elevation: 10,
    shadowColor: "#000",
    shadowOpacity: 0.5,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 4 },
  },

  postboxText: {
    color: "#fff",
    fontSize: 16,
    fontWeight: "600",
    textAlign: "center",
  },

  postboxTitle: {
    color: "#fff",
    fontSize: 14,
    fontWeight: "700",
    marginBottom: 4,
  },

  postboxError: {
    backgroundColor: "#ef4444", // bright red
  },

  postboxWarning: {
    backgroundColor: "#f59e0b", // amber/orange
  },

  postboxSuccess: {
    backgroundColor: "#10b981", // bright green
  },

  postboxInfo: {
    backgroundColor: theme.colors.primaryMid || "#163B4F",
  },

  junctionPanel: {
    position: "absolute",
    top: 16,
    left: 16,
    right: 16,
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 9,
    paddingHorizontal: 16,
    borderRadius: 16,
    backgroundColor: "#2196F3",
    borderWidth: 3,
    borderColor: "rgba(245, 245, 240, 0.95)",
    zIndex: 2000,
    elevation: 8,
    gap: 10,
  },
  junctionPanelLandscape: {
    alignItems: "flex-start",
    paddingVertical: 8,
    gap: 10,
  },
  junctionPanelPressed: {
    opacity: 0.92,
  },
  junctionIconStack: {
    minWidth: 70,
    alignItems: "center",
    justifyContent: "center",
    gap: 2,
    marginRight: 4,
    marginTop: -10,
  },
  junctionIconStackLandscape: {
    minWidth: 56,
  },
  junctionIcon: {
    marginRight: 0,
  },
  junctionIconLandscape: {
    marginTop: 4,
  },
  junctionNextIconBadge: {
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 3,
    backgroundColor: "rgba(0, 0, 0, 0.18)",
    borderWidth: 1,
    borderColor: "rgba(245, 245, 240, 0.28)",
  },
  junctionNextIconBadgeLandscape: {
    paddingHorizontal: 5,
    paddingVertical: 2,
  },
  junctionContent: {
    justifyContent: "center",
    flex: 1,
    flexShrink: 1,
    paddingRight: 4,
  },
  junctionContentLandscape: {
    minWidth: 0,
    paddingRight: 0,
  },
  junctionDistance: {
    fontSize: 50,
    fontWeight: "700",
    color: "rgba(245, 245, 240, 0.95)",
    lineHeight: 56,
    marginTop: -1,
  },
  junctionDistanceLandscape: {
    fontSize: 36,
    lineHeight: 42,
  },
  junctionRemaining: {
    fontSize: 15,
    fontWeight: "800",
    color: "rgba(245, 245, 240, 0.8)",
    marginTop: 3,
  },
  junctionRemainingRow: {
    flexDirection: "row",
    alignItems: "center",
    marginTop: 3,
  },
  junctionRemainingIcon: {
    marginRight: 6,
  },
  junctionRemainingLandscape: {
    fontSize: 13,
    lineHeight: 16,
    marginTop: 2,
  },
  junctionRemainingSub: {
    fontSize: 14,
    fontWeight: "700",
    color: "rgba(245, 245, 240, 0.84)",
    marginTop: 0,
  },
  junctionRemainingSubLandscape: {
    fontSize: 12,
    lineHeight: 14,
    marginTop: 0,
  },
  junctionStatsRow: {
    flexDirection: "row",
    gap: 12,
    marginTop: 16,
    justifyContent: "center",
    alignItems: "center",
    flexWrap: "nowrap",
  },
  junctionInlineStatsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    marginTop: 8,
    marginBottom: 2,
  },
  junctionBodyShiftUp: {
    marginTop: -2,
  },
  junctionBodyShiftUpLandscape: {
    marginTop: -1,
  },
  junctionMetaRail: {
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    alignSelf: "stretch",
  },
  junctionMetaRailLandscape: {
    gap: 6,
    alignSelf: "center",
  },
  currentSpeedBadge: {
    minWidth: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: "#111111",
    borderWidth: 3,
    borderColor: "#ffffff",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 10,
  },
  currentSpeedBadgeCompact: {
    minWidth: 52,
    height: 52,
    borderRadius: 26,
  },
  currentSpeedBadgeCompactLandscape: {
    minWidth: 46,
    height: 46,
    borderRadius: 23,
  },
  currentSpeedBadgeWarning: {
    borderColor: "#fca5a5",
    backgroundColor: "#7f1d1d",
  },
  currentSpeedBadgeFullscreen: {
    width: 96,
    height: 96,
    borderRadius: 48,
    backgroundColor: "#ffffff",
    borderColor: "#111111",
  },
  currentSpeedBadgeWarningFullscreen: {
    backgroundColor: "#fee2e2",
    borderColor: "#b91c1c",
  },
  currentSpeedBadgeValue: {
    fontSize: 24,
    fontWeight: "900",
    color: "#ffffff",
    lineHeight: 24,
    textAlign: "center",
  },
  currentSpeedBadgeValueFullscreen: {
    color: "#111111",
    fontSize: 38,
    lineHeight: 42,
  },
  currentSpeedBadgeUnit: {
    fontSize: 11,
    fontWeight: "700",
    color: "rgba(255,255,255,0.92)",
    marginTop: 2,
    textTransform: "lowercase",
  },
  currentSpeedBadgeUnitFullscreen: {
    color: "#111111",
  },
  speedLimitBadge: {
    minWidth: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: "#ffffff",
    borderWidth: 4,
    borderColor: "#dc2626",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 6,
  },
  speedLimitBadgeLandscape: {
    minWidth: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: 3,
  },
  speedLimitBadgeFullscreen: {
    width: 72,
    height: 72,
    borderRadius: 36,
  },
  speedLimitBadgeValue: {
    fontSize: 17,
    fontWeight: "900",
    color: "#111111",
    textAlign: "center",
  },
  speedLimitBadgeValueFullscreen: {
    fontSize: 28,
  },
  junctionLabel: {
    fontSize: 18,
    fontWeight: "600",
    color: "rgba(245, 245, 240, 0.95)",
    marginTop: 2,
    flexWrap: "wrap",
  },
  junctionLabelLandscape: {
    fontSize: 15,
    lineHeight: 19,
    marginTop: 2,
  },
  junctionInstruction: {
    fontSize: 12,
    fontWeight: "400",
    color: "rgba(245, 245, 240, 0.80)",
    marginTop: 2,
    flexWrap: "wrap",
  },
  junctionInstructionLandscape: {
    fontSize: 11,
    lineHeight: 14,
    marginTop: 2,
  },
  junctionHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    width: "100%",
    paddingRight: 52,
  },
  junctionHeaderSpacer: {
    flex: 1,
  },
  junctionHeaderActions: {
    position: "absolute",
    right: 0,
    top: 20,
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
    marginTop: 0,
    zIndex: 8,
    elevation: 8,
  },
  junctionHeaderActionsLandscape: {
    top: 10,
  },
  followActionClusterLeft: {
    position: "absolute",
    left: 16,
    zIndex: 2100,
    elevation: 10,
    gap: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  followZoomClusterRight: {
    position: "absolute",
    right: 16,
    zIndex: 2100,
    elevation: 10,
    gap: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  followActionButton: {
    width: 52,
    height: 52,
    borderRadius: 26,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#2196F3",
    borderWidth: 1,
    overflow: "hidden",
  },
  followSkipButton: {
    borderColor: "rgba(255, 216, 92, 0.45)",
  },
  followMuteButton: {
    borderColor: "rgba(255, 255, 255, 0.25)",
  },
  followZoomButton: {
    width: 52,
    height: 52,
    borderRadius: 26,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#2196F3",
    borderWidth: 1,
    borderColor: "rgba(245, 245, 240, 0.95)",
  },
  followZoomGlyph: {
    color: "#FFD85C",
    fontSize: 24,
    fontWeight: "900",
    lineHeight: 24,
  },
  ttsToggleButton: {
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  skipWaypointButtonCompact: {
    width: 50,
    height: 50,
    borderRadius: 25,
    alignItems: "center",
    justifyContent: "center",
    alignSelf: "center",
    padding: 0,
    margin: 0,
    backgroundColor: "rgba(0, 0, 0, 0.18)",
    borderWidth: 1,
    borderColor: "rgba(255, 216, 92, 0.45)",
    overflow: "hidden",
  },
  ttsToggleButtonCompact: {
    width: 50,
    height: 50,
    borderRadius: 25,
    alignItems: "center",
    justifyContent: "center",
    alignSelf: "center",
    padding: 0,
    margin: 0,
    backgroundColor: "rgba(0, 0, 0, 0.18)",
    borderWidth: 1,
    borderColor: "rgba(255, 255, 255, 0.2)",
    overflow: "hidden",
  },
  compactActionButtonPressed: {
    opacity: 0.82,
  },
  compactActionIconShell: {
    width: "100%",
    height: "100%",
    alignItems: "center",
    justifyContent: "center",
  },
  fullscreenDirectionsContainer: {
    flex: 1,
    backgroundColor: "#000000",
  },
  navigationOptionsOverlay: {
    position: "absolute",
    right: 16,
    alignItems: "flex-end",
    maxWidth: "90%",
  },
  navigationOptionsButton: {
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#242424",
    borderWidth: 1,
    borderColor: "#777",
  },
  navigationOptionsButtonDisabled: {
    opacity: 0.45,
  },
  navigationOptionsPanel: {
    width: 290,
    maxWidth: "100%",
    marginTop: 8,
    paddingHorizontal: 16,
    paddingVertical: 12,
    backgroundColor: "#242424",
    borderRadius: 8,
  },
  navigationOptionsTitle: {
    color: "#fff",
    fontSize: 16,
    fontWeight: "700",
  },
  navigationOptionsNotice: {
    color: "#ffd85c",
    marginTop: 6,
    fontSize: 12,
  },
  fullscreenDirectionsContent: {
    flexGrow: 1,
    minHeight: "100%",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 24,
  },
  fullscreenDirectionsContentLandscape: {
    justifyContent: "flex-start",
  },
  fullscreenDirectionsTopRow: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 22,
  },
  fullscreenDirectionsTopRowLandscape: {
    gap: 16,
  },
  fullscreenDirectionsTopRowCompact: {
    justifyContent: "flex-end",
  },
  fullscreenDirectionsIconStack: {
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
  },
  fullscreenDirectionsIcon: {
    marginBottom: 0,
  },
  fullscreenDirectionsNextIconBadge: {
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
    backgroundColor: "rgba(255, 255, 255, 0.12)",
    borderWidth: 1,
    borderColor: "rgba(255, 255, 255, 0.34)",
  },
  fullscreenDirectionsNextIconBadgeLandscape: {
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  fullscreenDirectionsActionColumn: {
    alignItems: "center",
    justifyContent: "center",
    gap: 12,
    marginTop: 16,
  },
  fullscreenDirectionsActionColumnCompact: {
    flexDirection: "row",
    marginTop: 0,
  },
  fullscreenDirectionsActionButton: {
    width: 72,
    height: 72,
    borderRadius: 36,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(0, 0, 0, 0.24)",
    borderWidth: 1,
    borderColor: "rgba(255, 255, 255, 0.26)",
  },
  fullscreenDirectionsDistance: {
    fontSize: 72,
    fontWeight: "800",
    color: "#ffffff",
  },
  fullscreenDirectionsDistanceLandscape: {
    fontSize: 56,
    lineHeight: 64,
  },
  fullscreenDirectionsLabel: {
    fontSize: 40,
    fontWeight: "700",
    color: "#ffffff",
    textAlign: "center",
    marginTop: 16,
  },
  fullscreenDirectionsLabelLandscape: {
    fontSize: 32,
    marginTop: 12,
  },
  fullscreenDirectionsInstruction: {
    fontSize: 24,
    fontWeight: "500",
    color: "rgba(255,255,255,0.85)",
    textAlign: "center",
    marginTop: 12,
  },
  fullscreenDirectionsInstructionLandscape: {
    fontSize: 20,
    marginTop: 8,
  },
  fullscreenDirectionsRemaining: {
    fontSize: 20,
    fontWeight: "700",
    color: "rgba(255,255,255,0.82)",
    textAlign: "center",
  },
  fullscreenDirectionsRemainingLandscape: {
    fontSize: 18,
  },
  fullscreenDirectionsRemainingSub: {
    fontSize: 18,
    fontWeight: "600",
    color: "rgba(255,255,255,0.78)",
    marginTop: 8,
    textAlign: "center",
  },
  fullscreenDirectionsRemainingRow: {
    marginTop: 32,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
  },
  fullscreenDirectionsRemainingRowLandscape: {
    marginTop: 20,
  },
  fullscreenDirectionsRemainingIcon: {
    marginRight: 8,
  },
  fullscreenDirectionsRemainingSubLandscape: {
    fontSize: 16,
    marginTop: 6,
  },
  fullscreenDirectionsHint: {
    fontSize: 16,
    color: "rgba(255,255,255,0.55)",
    marginTop: 48,
    textAlign: "center",
  },
  fullscreenDirectionsHintLandscape: {
    marginTop: 28,
  },
  junctionTitle: {
    fontSize: 14,
    fontWeight: "600",
    color: "#fbbf24",
  },
  junctionText: {
    fontSize: 12,
    color: "#e5e7eb",
  },

  offlineBanner: {
    position: "absolute",
    bottom: 70,
    left: 16,
    right: 16,
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderRadius: 10,
    backgroundColor: theme.colors.primaryMid || "#1a2332",
    borderLeftWidth: 4,
    borderLeftColor: theme.colors.danger || "#ef4444",
    zIndex: 1500,
    elevation: 4,
  },

  offlineBannerText: {
    fontSize: 13,
    fontWeight: "600",
    color: theme.colors.textMuted || "#e5e7eb",
    flex: 1,
  },
  
  filterPanel: {
    position: "absolute",
    top: 68,
    right: 12,
    bottom: 100,
    width: 220,
    padding: 12,
    borderRadius: 16,
    zIndex: 3000,
    elevation: 8,
    backgroundColor: `${theme.colors.primaryDark}A6`,
  },

  filterSection: {
    marginTop: 12,
    marginBottom: 6,
    fontSize: 13,
    fontWeight: "500",
    color: theme.colors.accentMid,
  },

  filterRow: {
    paddingVertical: 10,
  },

  filterLabel: {
    fontSize: 14,
    color: theme.colors.primaryLight,
  },

  filterLabelActive: {
    color: theme.colors.accentMid,
    fontWeight: "600",
  },

  filterClear: {
    marginTop: 10,
    padding: 10,
    borderRadius: 8,
    backgroundColor: theme.colors.accentDark,
    alignItems: "center",
  },

  filterClearText: {
    color: theme.colors.primaryDark,
  },

  filterDone: {
    marginTop: 10,
    padding: 10,
    borderRadius: 8,
    backgroundColor: theme.colors.primaryDark,
    alignItems: "center",
  },

  filterDoneText: {
    color: theme.colors.accentDark,
    fontWeight: "600",
  },

  iconGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "space-between",
  },

  iconButton: {
    width: "48%",
    alignItems: "center",
    paddingVertical: 4,
    marginBottom: 4,
    borderRadius: 12,
    backgroundColor: theme.colors.surfaceMuted,
  },

  iconButtonActive: {
    backgroundColor: theme.colors.surfaceHighlight,
  },

  iconLabel: {
    marginTop: 4,
    fontSize: 11,
    color: theme.colors.text,
    textAlign: "center",
  },

  iconLabelActive: {
    color: theme.colors.accentMid,
    fontWeight: "700",
  },

  navigateButton: {
    position: "absolute",
    right: 16,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderRadius: 24,
    backgroundColor: theme.colors.primary,
    elevation: 6,
    zIndex: 2500,
  },

  navigateButtonText: {
    marginLeft: 8,
    fontSize: 14,
    fontWeight: "600",
    color: theme.colors.text,
  },

  placeRouteActions: {
    position: "absolute",
    left: 10,
    right: 10,
    flexDirection: "row",
    gap: 8,
    zIndex: 2500,
  },

  placeRouteAction: {
    flex: 1,
    minHeight: 48,
    paddingHorizontal: 10,
    paddingVertical: 12,
    borderRadius: 24,
    backgroundColor: theme.colors.primaryLight,
    borderWidth: 1,
    borderColor: theme.colors.tabBarInactive,
    flexDirection: "row",
    gap: 6,
    alignItems: "center",
    justifyContent: "center",
    elevation: 6,
  },

  placeRouteActionDisabled: {
    opacity: 0.5,
  },

  compactPlaceRouteAction: {
    minHeight: 64,
    paddingHorizontal: 4,
    paddingVertical: 6,
    flexDirection: "column",
    gap: 2,
  },

  placeRouteActionText: {
    fontSize: 14,
    fontWeight: "700",
    color: theme.colors.text,
    textAlign: "center",
    flexShrink: 1,
  },

  compactPlaceRouteActionText: {
    fontSize: 12,
    lineHeight: 14,
  },

  waypointPinWrap: {
    alignItems: "center",
    justifyContent: "center",
  },

  waypointIndex: {
    position: "absolute",
    fontWeight: "700",
    color: "#ffffff",
    textAlign: "center",
    left: 0,
    right: 0,
  },

  pointMenuOverlay: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    backgroundColor: "transparent",
  },

  pointMenu: {
    width: "80%",
    backgroundColor: `${theme.colors.primaryDark}A6`,
    borderRadius: 14,
    padding: 14,
    elevation: 8,
  },

  pointMenuItem: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 18,
    paddingHorizontal: 16,
    borderRadius: 10,
  },

  pointMenuText: {
    color: theme.colors.text,
    fontSize: 18,
    fontWeight: "500",
    flex: 1,
  },

  pointMenuCancel: {
    paddingVertical: 14,
    marginTop: 8,
    borderTopWidth: 1,
    borderColor: theme.colors.primaryDark,
  },

  pointMenuCancelText: {
    color: theme.colors.text,
    fontSize: 15,
    textAlign: "center",
  },

  refreshMenuOverlay: {
    flex: 1,
    justifyContent: "flex-end",
    backgroundColor: "rgba(0,0,0,0.45)",
  },

  refreshMenu: {
    backgroundColor: theme.colors.primaryMid,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    paddingBottom: 34,
    paddingTop: 8,
    paddingHorizontal: 16,
    elevation: 8,
  },

  refreshMenuItem: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 20,
    paddingHorizontal: 16,
    borderRadius: 12,
    marginTop: 8,
  },

  refreshMenuText: {
    color: theme.colors.textMuted,
    fontSize: 18,
    fontWeight: "500",
    flex: 1,
  },

  refreshMenuCancel: {
    justifyContent: "center",
    marginTop: 4,
  },

  refreshMenuCancelText: {
    color: theme.colors.textMuted,
    fontSize: 15,
    textAlign: "center",
    opacity: 0.8,
  },

  saveRouteModalOverlay: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.5)",
    justifyContent: "center",
    alignItems: "center",
  },

  saveRouteModalContent: {
    backgroundColor: theme.colors.primaryDark,
    borderRadius: 20,
    padding: 24,
    paddingBottom: 32,
    width: "85%",
    maxWidth: 350,
  },

  saveRouteModalTitle: {
    fontSize: 18,
    fontWeight: "600",
    color: theme.colors.accentMid,
    marginBottom: 16,
  },

  saveRouteInput: {
    backgroundColor: theme.colors.primaryMid,
    borderRadius: 12,
    padding: 14,
    marginBottom: 20,
    fontSize: 16,
    color: theme.colors.accentMid,
    borderWidth: 1,
    borderColor: theme.colors.accentDark,
  },

  saveRouteModalButtons: {
    flexDirection: "row",
    gap: 12,
  },

  saveRouteModalButton: {
    flex: 1,
    paddingVertical: 14,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
  },

  saveRouteModalButtonSave: {
    backgroundColor: theme.colors.accentDark,
  },

  saveRouteModalButtonCancel: {
    backgroundColor: theme.colors.primaryMid,
    borderWidth: 1,
    borderColor: theme.colors.accentDark,
  },

  saveRouteModalButtonText: {
    fontSize: 16,
    fontWeight: "600",
    color: theme.colors.primaryDark,
  },

  saveRouteModalButtonTextCancel: {
    fontSize: 16,
    fontWeight: "600",
    color: theme.colors.accentMid,
  },

  // Rider location markers
  riderMarker: {
    alignItems: "center",
    justifyContent: "flex-end",
  },

  riderIconContainer: {
    position: "relative",
    width: 56,
    height: 56,
    alignItems: "center",
    justifyContent: "center",
  },

    riderAvatar: {
      width: 56,
      height: 56,
      borderRadius: 28,
      resizeMode: "cover",
    },

  riderStatusDot: {
    position: "absolute",
    width: 12,
    height: 12,
    borderRadius: 6,
    backgroundColor: theme.colors.success,
    borderWidth: 2,
    borderColor: theme.colors.background,
    bottom: 0,
    right: 0,
  },

  riderLabel: {
    backgroundColor: theme.colors.accentMid,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 16,
    marginTop: 8,
    maxWidth: 140,
    borderWidth: 2,
    borderColor: theme.colors.primaryDark,
    shadowColor: "#000",
    shadowOpacity: 0.3,
    shadowRadius: 3,
    shadowOffset: { width: 0, height: 2 },
    elevation: 5,
  },

  riderName: {
    color: theme.colors.primaryDark,
    fontSize: 12,
    fontWeight: "700",
    textAlign: "center",
  },

  mapTipToast: {
    position: "absolute",
    left: 16,
    right: 16,
    bottom: 110,
    backgroundColor: "rgba(15,23,42,0.92)",
    borderRadius: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
    shadowColor: "#000",
    shadowOpacity: 0.3,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 8,
  },

  mapTipText: {
    color: "#f8fafc",
    fontSize: 13,
    lineHeight: 20,
    textAlign: "center",
  },
});

