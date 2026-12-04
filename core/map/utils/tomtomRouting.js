import polyline from "@mapbox/polyline";
import Constants from "expo-constants";
import { GOOGLE_DIRECTIONS_API_ENABLED } from "@core/config/launchFlags";

const isUTurnManeuver = (maneuver = "") => {
  if (!maneuver) return false;
  const upper = maneuver.toUpperCase();
  return (
    upper.includes("U_TURN") ||
    upper.includes("UTURN") ||
    upper.includes("TURN_LEFT_U") ||
    upper.includes("TURN_RIGHT_U")
  );
};

const getUTurnInstruction = (maneuver = "") => {
  const upper = maneuver.toUpperCase();
  if (upper.includes("RIGHT")) return "Make a U-turn right";
  if (upper.includes("LEFT")) return "Make a U-turn left";
  return "Make a U-turn";
};

const extractArrivalDetails = (instruction = {}) => {
  const rawText = (instruction.text || '').trim();
  const combined = `${instruction.maneuver || ''} ${rawText}`.toLowerCase();
  const sideMatch = combined.match(/(?:on|at|towards?|to)\s+the\s+(left|right)\b/);
  const inferredSide = sideMatch ? sideMatch[1] : null;
  const street =
    instruction.streetName ||
    instruction.road ||
    instruction.street ||
    instruction.address ||
    null;

  return {
    text: rawText || 'You have reached your destination',
    side: inferredSide,
    street,
  };
};

const extractStreetLabel = (instruction = {}) => {
  const rawCandidates = [
    instruction?.streetName,
    instruction?.street,
    instruction?.roadNumber,
    instruction?.road,
    instruction?.streetNumber,
  ];

  for (const candidate of rawCandidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }

  if (Array.isArray(instruction?.roadNumbers)) {
    const firstRoadNumber = instruction.roadNumbers.find(
      (value) => typeof value === 'string' && value.trim().length > 0
    );
    if (firstRoadNumber) {
      return firstRoadNumber.trim();
    }
  }

  return null;
};

const extractRoundaboutTurnAngle = (instruction = {}) => {
  const candidates = [
    instruction?.roundaboutTurnAngleInDecimalDegrees,
    instruction?.roundaboutTurnAngle,
    instruction?.exitAngle,
    instruction?.turnAngleInDecimalDegrees,
    instruction?.turnAngle,
  ];

  for (const value of candidates) {
    if (value == null || (typeof value === 'string' && !value.trim())) continue;
    const angle = Number(value);
    if (Number.isFinite(angle)) {
      return angle;
    }
  }

  return null;
};

const normalizeSectionType = (value = "") => String(value).replace(/[_\s-]/g, "").toLowerCase();

const extractSpeedLimitValueKmh = (section = {}) => {
  const candidates = [
    section?.speedLimitInKmh,
    section?.maxSpeedLimitInKmh,
    section?.postedSpeedLimitInKmh,
    section?.speedLimit,
  ];

  for (const value of candidates) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }

  return null;
};

const distanceBetweenMeters = (a, b) => {
  if (!a || !b) return 0;

  const lat1 = (a.latitude * Math.PI) / 180;
  const lat2 = (b.latitude * Math.PI) / 180;
  const dLat = ((b.latitude - a.latitude) * Math.PI) / 180;
  const dLng = ((b.longitude - a.longitude) * Math.PI) / 180;
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const hav = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  return 6371000 * 2 * Math.atan2(Math.sqrt(hav), Math.sqrt(1 - hav));
};

const buildPointProgressLookup = (points = []) => {
  if (!Array.isArray(points) || points.length === 0) return [];

  const progress = [0];
  let total = 0;

  for (let i = 1; i < points.length; i += 1) {
    total += distanceBetweenMeters(points[i - 1], points[i]);
    progress.push(total);
  }

  return progress;
};

const extractSpeedLimitSections = (route = {}, legs = [], routePoints = []) => {
  const progressLookup = buildPointProgressLookup(routePoints);
  const getProgressMeters = (pointIndex) => {
    if (!progressLookup.length || !Number.isFinite(pointIndex)) return null;
    const clampedIndex = Math.max(0, Math.min(pointIndex, progressLookup.length - 1));
    return progressLookup[clampedIndex];
  };

  const collectSections = (sections = [], pointOffset = 0) => {
    if (!Array.isArray(sections)) return [];

    return sections
      .filter((section) => normalizeSectionType(section?.sectionType) === "speedlimit")
      .map((section) => {
        const speedLimitKmh = extractSpeedLimitValueKmh(section);
        if (!speedLimitKmh) return null;

        const rawStart = Number(section?.startPointIndex);
        const rawEnd = Number(section?.endPointIndex);
        const startPointIndex = Number.isFinite(rawStart) ? rawStart + pointOffset : pointOffset;
        const endPointIndex = Number.isFinite(rawEnd) ? rawEnd + pointOffset : startPointIndex;

        return {
          startPointIndex,
          endPointIndex,
          startProgressMeters: getProgressMeters(startPointIndex),
          endProgressMeters: getProgressMeters(endPointIndex),
          speedLimitKmh,
        };
      })
      .filter(Boolean);
  };

  const routeSections = collectSections(route?.sections, 0);
  if (routeSections.length > 0) {
    return routeSections.sort((a, b) => a.startPointIndex - b.startPointIndex);
  }

  let pointOffset = 0;
  const legSections = [];

  legs.forEach((leg) => {
    legSections.push(...collectSections(leg?.sections, pointOffset));
    pointOffset += Array.isArray(leg?.points) ? leg.points.length : 0;
  });

  return legSections.sort((a, b) => a.startPointIndex - b.startPointIndex);
};

const MAJOR_ROAD_PATTERN = /\b[AM]\d+(\(M\))?\b|motorway|dual carriageway/i;

const sumLegs = (route, field) => (route?.legs || []).reduce((sum, leg) => sum + (leg?.[field]?.value || 0), 0);

// Metres travelled on A-roads, motorways and dual carriageways.
const majorRoadMeters = (route) => (route?.legs || []).reduce((sum, leg) => sum + (leg.steps || []).reduce(
  (stepSum, step) => stepSum + (MAJOR_ROAD_PATTERN.test(step.html_instructions || '') ? (step.distance?.value || 0) : 0),
  0,
), 0);

// Google lists its recommended route first; only leave it for a meaningfully better alternative.
const MIN_IMPROVEMENT_METERS = 200;

export function selectGoogleRouteIndex(routes = [], routeType = 'recommended') {
  if (routes.length < 2) return 0;
  const scoreFor = {
    fastest: route => sumLegs(route, 'duration'),
    shortest: route => sumLegs(route, 'distance'),
    quietest: route => majorRoadMeters(route),
  }[routeType];
  if (!scoreFor) return 0;
  const threshold = routeType === 'fastest' ? 0 : MIN_IMPROVEMENT_METERS;
  let best = 0;
  routes.forEach((route, index) => {
    if (scoreFor(route) < scoreFor(routes[best]) - threshold) best = index;
  });
  return best;
}

/**
 * Fetch route from Google Directions API (best for pedestrian and cycling routing)
 * @param {Object} origin - {latitude, longitude}
 * @param {Object} destination - {latitude, longitude}
 * @param {Array} waypoints - [{latitude, longitude}, ...] (optional)
 * @param {string} mode - 'walking' or 'bicycling' (default: 'walking')
 * @returns {Promise<Object>} Route data with polyline, distance, duration
 */
export async function fetchGoogleRoute(origin, destination, waypoints = [], mode = 'walking', { routeType = 'recommended', avoidFerries = false } = {}) {
  const googleMapsApiKey = Constants.expoConfig?.extra?.googleMapsApiKey;

  if (!googleMapsApiKey) {
    throw new Error("Google Maps API key not configured");
  }

  try {
    // Format: origin=lat,lng&destination=lat,lng&waypoints=lat,lng|lat,lng
    const originStr = `${origin.latitude},${origin.longitude}`;
    const destStr = `${destination.latitude},${destination.longitude}`;
    
    let waypointsStr = "";
    if (waypoints && waypoints.length > 0) {
      waypointsStr = `&waypoints=${waypoints
        .map((wp) => `${wp.latitude},${wp.longitude}`)
        .join("|")}`;
    }

    // For pedestrians, avoid highways to prioritize footpaths and local roads
    const avoids = [mode === 'walking' ? 'highways' : null, avoidFerries ? 'ferries' : null].filter(Boolean);
    const avoidParam = `${avoids.length ? `&avoid=${avoids.join('|')}` : ''}${mode === 'walking' ? '&region=GB' : ''}`;
    const url = `https://maps.googleapis.com/maps/api/directions/json?origin=${originStr}&destination=${destStr}${waypointsStr}&mode=${mode}${avoidParam}&alternatives=true&key=${googleMapsApiKey}`;

    const modeLabel = mode === 'walking' ? 'pedestrian' : 'cycling';
    console.log(`[googleRouting] Fetching ${modeLabel} route from Google`);

    const response = await fetch(url);

    if (!response.ok) {
      const errorText = await response.text();
      console.error('[googleRouting] API error:', {
        status: response.status,
        statusText: response.statusText,
        body: errorText,
      });
      throw new Error(`Google Directions API error: ${response.status}`);
    }

    const data = await response.json();

    if (data.status !== "OK" || !data.routes || data.routes.length === 0) {
      throw new Error(`Google Directions API: ${data.status}`);
    }

    const selectedRouteIndex = selectGoogleRouteIndex(data.routes, routeType);
    console.log(`[googleRouting] Selected route ${selectedRouteIndex} of ${data.routes.length} (${routeType})`);

    const route = data.routes[selectedRouteIndex];
    const legs = route.legs || [];

    console.log('[googleRouting] Got route with', legs.length, 'legs');

    // Decode Google's encoded polyline
    let allPoints = [];
    if (route.overview_polyline && route.overview_polyline.points) {
      try {
        const decoded = polyline.decode(route.overview_polyline.points);
        allPoints = decoded.map((p) => ({
          latitude: p[0],
          longitude: p[1],
        }));
      } catch (decodeError) {
        console.error('[googleRouting] Error decoding polyline:', decodeError);
        // Fallback: use leg points
        legs.forEach((leg) => {
          if (leg.steps) {
            leg.steps.forEach((step) => {
              if (step.polyline && step.polyline.points) {
                try {
                  const decoded = polyline.decode(step.polyline.points);
                  decoded.forEach((p) => {
                    allPoints.push({ latitude: p[0], longitude: p[1] });
                  });
                } catch (e) {
                  // Skip problematic polylines
                }
              }
            });
          }
        });
      }
    }

    // Fallback to leg start/end points if no polyline
    if (allPoints.length === 0) {
      allPoints = [origin];
      legs.forEach((leg) => {
        if (leg.end_location) {
          allPoints.push({
            latitude: leg.end_location.lat,
            longitude: leg.end_location.lng,
          });
        }
      });
    }

    // Convert Google steps to consistent step format
    const steps = [];
    legs.forEach((leg) => {
      if (leg.steps && Array.isArray(leg.steps)) {
        leg.steps.forEach((step, idx) => {
          steps.push({
            maneuver: step.maneuver || "STRAIGHT",
            instruction: step.html_instructions
              ?.replace(/<[^>]*>/g, "") // Strip HTML tags
              .replace(/&nbsp;/g, " ")
              .replace(/&amp;/g, "&")
              .replace(/&quot;/g, '"')
              .replace(/&#39;/g, "'") || "Continue",
            distance: step.distance?.value || 0,
            position: {
              latitude: step.start_location.lat,
              longitude: step.start_location.lng,
            },
            end: {
              latitude: step.end_location.lat,
              longitude: step.end_location.lng,
            },
          });
        });
      }
    });

    // Calculate total distance and duration
    let totalDistance = 0;
    let totalDuration = 0;
    legs.forEach((leg) => {
      if (leg.distance) totalDistance += leg.distance.value;
      if (leg.duration) totalDuration += leg.duration.value;
    });

    console.log('[googleRouting] Route summary:', {
      distance: totalDistance,
      duration: totalDuration,
      polylinePoints: allPoints.length,
      stepsCount: steps.length,
    });

    return {
      polyline: allPoints,
      distance: totalDistance, // in meters
      duration: totalDuration, // in seconds
      durationInTraffic: totalDuration, // Google walking doesn't have traffic
      legs: legs,
      guidance: steps, // Use steps as guidance for walking
      steps: steps,
      rawRoute: route,
    };
  } catch (error) {
    console.error("[googleRouting] Error fetching route:", error);
    throw error;
  }
}

/**
 * Fetch route from TomTom Routing API
 * @param {Object} origin - {latitude, longitude}
 * @param {Object} destination - {latitude, longitude}
 * @param {Array} waypoints - [{latitude, longitude}, ...] (optional)
 * @param {string} vehicleType - 'car', 'pedestrian', 'bike', 'motorcycle' (optional, default 'car')
 * @param {string} routeTypeId - Route type ID like 'scenic', 'adventure', 'fastest' (optional)
 * @param {Object} routeTypeMap - Map of route type IDs to {tomtomRouteType, hilliness, windingness} (optional)
 * @param {string} customHilliness - Override hilliness for custom routes (optional, 'low', 'normal', 'high')
 * @param {string} customWindingness - Override windingness for custom routes (optional, 'low', 'normal', 'high')
 * @param {boolean} avoidMotorways - If true, request motorway avoidance in TomTom
 * @returns {Promise<Object>} Route data with polyline, distance, duration
 */
export async function fetchTomTomRoute(origin, destination, waypoints = [], vehicleType = "car", routeTypeId = null, routeTypeMap = null, customHilliness = null, customWindingness = null, avoidMotorways = false, vehicleHeading = null, avoidOptions = null) {
  // Use Google Maps API for pedestrian routing (better depth of routing)
  if (GOOGLE_DIRECTIONS_API_ENABLED && vehicleType === "pedestrian") {
    console.log('[tomtomRouting] Delegating pedestrian routing to Google Maps API');
    return fetchGoogleRoute(origin, destination, waypoints, 'walking', { routeType: routeTypeId || 'quietest' });
  }
  
  // Use Google Maps for cycling routes (better at finding dedicated cycle paths)
  if (GOOGLE_DIRECTIONS_API_ENABLED && vehicleType === "bike") {
    console.log('[tomtomRouting] Using Google Maps for cycling route');
    return fetchGoogleRoute(origin, destination, waypoints, 'bicycling', { routeType: routeTypeId || 'recommended' });
  }

  // Map vehicle types to appropriate TomTom travelMode and avoid preferences
  // Note: avoid parameter accepts single values only. Valid values:
  // tollRoads, motorways, ferries, unpavedRoads, carpools, alreadyUsedRoads, borderCrossings, tunnels, carTrains, lowEmissionZones
  // Note: bike and pedestrian are handled by Google Maps API above
  const vehicleConfigMap = {
    car: {
      travelMode: "car",
      defaultRouteType: "fastest",
      defaultAvoid: "ferries",
    },
    motorcycle: {
      travelMode: "motorcycle",
      defaultRouteType: "thrilling",
      defaultAvoid: "motorways",
    },
    bike: {
      travelMode: "car",
      defaultRouteType: "shortest",
      defaultAvoid: "motorways",
    },
    pedestrian: {
      travelMode: "pedestrian",
      defaultRouteType: "shortest",
      defaultAvoid: "",
    },
    default: {
      travelMode: "car",
      defaultRouteType: "fastest",
      defaultAvoid: "",
    }
  };
  
  const vehicleConfig = vehicleConfigMap[vehicleType] || vehicleConfigMap.default;
  
  // Determine final route type, hilliness, and windingness parameters
  let tomtomRouteType = vehicleConfig.defaultRouteType;
  let hilliness = null;
  let windingness = null;
  
  if (routeTypeId && routeTypeMap && routeTypeMap[routeTypeId]) {
    const routeConfig = routeTypeMap[routeTypeId];
    tomtomRouteType = routeConfig.tomtomRouteType || tomtomRouteType;
    hilliness = routeConfig.hilliness || null;
    windingness = routeConfig.windingness || null;
  }
  
  // Curvy and legacy custom routes share the same preference controls.
  if (routeTypeId === "curvy" || routeTypeId === "custom") {
    hilliness = customHilliness || hilliness;
    windingness = customWindingness || windingness;
  }
  
const tomtomApiKey = Constants.expoConfig?.extra?.tomtomApiKey;
  if (!tomtomApiKey) {
    console.error('[tomtomRouting] Constants.expoConfig:', Constants.expoConfig);
    console.error('[tomtomRouting] Constants.expoConfig?.extra:', Constants.expoConfig?.extra);
    throw new Error("TomTom API key not configured. Check console logs for config details.");
  }

  if (!origin || !destination) {
    throw new Error("Origin and destination are required");
  }

  // Validate coordinates
  if (typeof origin.latitude !== 'number' || typeof origin.longitude !== 'number' ||
      typeof destination.latitude !== 'number' || typeof destination.longitude !== 'number') {
    console.error('[tomtomRouting] Invalid coordinate types:', {
      origin: { type: typeof origin.latitude, lat: origin.latitude, lng: origin.longitude },
      destination: { type: typeof destination.latitude, lat: destination.latitude, lng: destination.longitude }
    });
    throw new Error(`Invalid coordinates: origin or destination has non-numeric values`);
  }

  // Validate coordinate ranges
  const validateCoord = (name, coord) => {
    if (Math.abs(coord.latitude) > 90 || Math.abs(coord.longitude) > 180) {
      throw new Error(`${name} coordinates out of bounds: lat=${coord.latitude}, lng=${coord.longitude}`);
    }
  };
  
  validateCoord('Origin', origin);
  validateCoord('Destination', destination);
  waypoints?.forEach((wp, i) => {
    if (wp.latitude !== undefined && wp.longitude !== undefined) {
      validateCoord(`Waypoint ${i}`, wp);
    }
  });

  try {
    // Build waypoints string (TomTom format: lat,lng:lat,lng)
    // Note: In TomTom routing, waypoints must come BEFORE destination
    // Format: origin:waypoint1:waypoint2:...:destination
    let waypointsStr = "";
    if (waypoints && waypoints.length > 0) {
      waypointsStr = waypoints
        .map((wp) => `${wp.latitude},${wp.longitude}`)
        .join(":");
      waypointsStr = ":" + waypointsStr;
    }

    const originStr = `${origin.latitude},${origin.longitude}`;
    const destStr = `${destination.latitude},${destination.longitude}`;

    // TomTom Routing API endpoint - waypoints go BETWEEN origin and destination
    const url = `https://api.tomtom.com/routing/1/calculateRoute/${originStr}${waypointsStr}:${destStr}/json`;

    console.log('[tomtomRouting] Request URL:', url);
    console.log('[tomtomRouting] Vehicle config:', {
      vehicleType: vehicleType,
      routeTypeId: routeTypeId,
      travelMode: vehicleConfig.travelMode,
      routeType: tomtomRouteType,
      hilliness: hilliness || 'none',
      windingness: windingness || 'none',
      coordinates: {
        origin: { latitude: origin.latitude, longitude: origin.longitude },
        destination: { latitude: destination.latitude, longitude: destination.longitude },
        waypointsCount: waypoints?.length || 0
      }
    });

    const params = new URLSearchParams({
      key: tomtomApiKey,
      // Travel mode and route optimization based on vehicle type and route preference
      travelMode: vehicleConfig.travelMode,
      routeType: tomtomRouteType,
      computeTravelTimeFor: "all",
      traffic: "true",
      instructionsType: "coded",  // Get structured instruction codes (e.g., ROUNDABOUT_1, ROUNDABOUT_2)
      language: "en-GB",
    });
    params.append("sectionType", "speedLimit");
    
    // Add vehicle heading if provided (helps prevent backtracking during reroutes)
    // Heading is in degrees: 0=North, 90=East, 180=South, 270=West
    if (vehicleHeading !== null && typeof vehicleHeading === 'number' && vehicleHeading >= 0 && vehicleHeading < 360) {
      params.append("vehicleHeading", Math.round(vehicleHeading));
    }
    
    // Add hilliness and windingness parameters for thrilling routes
    if (hilliness && tomtomRouteType === "thrilling") {
      params.append("hilliness", hilliness);
    }
    if (windingness && tomtomRouteType === "thrilling") {
      params.append("windingness", windingness);
    }

    if (avoidMotorways) {
      params.append("avoid", "motorways");
    }
    if (avoidOptions?.alreadyUsedRoads) {
      params.append("avoid", "alreadyUsedRoads");
    }
    
    // Note: TomTom's /calculateRoute/ endpoint includes:
    // - travelMode: car, motorcycle, bike, pedestrian
    // - routeType: fastest, shortest, short, eco, thrilling
    // - hilliness: low, normal, high (for routeType=thrilling)
    // - windingness: low, normal, high (for routeType=thrilling, level of turns)

    const response = await fetch(`${url}?${params}`);

    console.log('[tomtomRouting] API Response received. Status:', response.status, 'ok:', response.ok);

    if (!response.ok) {
      const errorText = await response.text();
      console.error('[tomtomRouting] API error response:', {
        status: response.status,
        statusText: response.statusText,
        body: errorText,
        url: url
      });
      throw new Error(`TomTom API error: ${response.status} ${response.statusText}`);
    }

    const data = await response.json();

    if (!data.routes || data.routes.length === 0) {
      throw new Error("No route found");
    }

    const route = data.routes[0];
    const legs = route.legs || [];
    
    console.log('[tomtomRouting] Route legs structure:', {
      legsCount: legs.length,
      legDetails: legs.map((leg, i) => ({
        index: i,
        pointsCount: leg.points?.length || 0,
        hasSummary: !!leg.summary,
      })),
      routeSummary: route.summary ? {
        lengthInMeters: route.summary.lengthInMeters,
        travelTimeInSeconds: route.summary.travelTimeInSeconds,
      } : 'none',
    });
    
    // TomTom returns guidance in route.guidance.instructions array
    let instructions = [];
    if (route.guidance && route.guidance.instructions && Array.isArray(route.guidance.instructions)) {
      instructions = route.guidance.instructions;
    }

    console.log('[tomtomRouting] Route response structure:', {
      hasGuidance: !!route.guidance,
      guidanceType: typeof route.guidance,
      instructionsLength: instructions.length,
      legsLength: legs.length,
      legKeys: legs[0] ? Object.keys(legs[0]) : [],
      guidanceKeys: route.guidance ? Object.keys(route.guidance) : [],
    });
    
    // Log all instructions with full details
    console.log('[tomtomRouting] ALL INSTRUCTIONS FROM TOMTOM:');
    instructions.forEach((instr, idx) => {
      const roadName = instr.street || instr.text || 'unknown';
      const maneuverType = instr.maneuver || 'UNKNOWN';
      console.log(`  [${idx}] ${maneuverType.padEnd(20)} | ${roadName}`);
      console.log(`       Full:`, JSON.stringify(instr, null, 2));
      if (instr.maneuver && instr.maneuver.includes('ROUNDABOUT')) {
        console.log(`       --> ROUNDABOUT FOUND: maneuver=${instr.maneuver}, all keys:`, Object.keys(instr));
      }
      if (roadName.toLowerCase().includes('bromham')) {
        console.log(`       --> BROMHAM ROAD FOUND!`);
      }
    });

    // Convert TomTom instructions into steps format for navigation
    // Strategy: Each step contains the instruction for what comes AFTER it (the next maneuver)
    // This way we always display the correct "next instruction" without ambiguity
    const steps = instructions.length > 0 ? instructions.map((instr, idx) => {
      // The end point is the location of the next instruction (or current if last)
      const endPoint = idx < instructions.length - 1 ? instructions[idx + 1].point : instr.point;

      let maneuver = (instr.maneuver || "STRAIGHT").toUpperCase();
      let instruction = instr.text || "Continue";
      let extra = {};
      const isArrivalManeuver = maneuver.includes("ARRIVE");

      // IMPORTANT: Interpret instruction based on maneuver type, not just raw text
      // This fixes cases where road names don't change but the actual turn direction does
      // e.g., staying on "Panenham Rd" even though the main road changes name
      
      // Handle roundabout maneuvers and extract exit number
      if (isArrivalManeuver) {
        const arrivalDetails = extractArrivalDetails(instr);
        instruction = arrivalDetails.text;
        extra.arrivalDetails = arrivalDetails;
      } else if (maneuver.includes("ROUNDABOUT")) {
        let exitNumber = null;
        const roundaboutTurnAngle = extractRoundaboutTurnAngle(instr);
        
        if (typeof instr.roundaboutExitNumber === "number" && instr.roundaboutExitNumber > 0) {
          exitNumber = instr.roundaboutExitNumber;
          console.log('[tomtomRouting] Roundabout: Found roundaboutExitNumber field:', exitNumber);
        }
        
        if (!exitNumber && typeof instr.exitNumber === "number" && instr.exitNumber > 0) {
          exitNumber = instr.exitNumber;
          console.log('[tomtomRouting] Roundabout: Found exitNumber field:', exitNumber);
        }
        
        if (!exitNumber) {
          const roundaboutMatch = maneuver.match(/ROUNDABOUT[_-]?(\d+)/i);
          if (roundaboutMatch) {
            exitNumber = parseInt(roundaboutMatch[1], 10);
            console.log('[tomtomRouting] Roundabout: Extracted from maneuver code:', exitNumber);
          }
        }
        
        if (exitNumber && exitNumber > 0) {
          instruction = `Take exit ${exitNumber}`;
        } else if (maneuver.includes("STRAIGHT")) {
          instruction = "Go straight through roundabout";
        } else if (maneuver.includes("LEFT")) {
          instruction = "Exit left from roundabout";
        } else if (maneuver.includes("RIGHT")) {
          instruction = "Exit right from roundabout";
        } else {
          instruction = "Enter roundabout";
        }
        
        extra.roundaboutExitNumber = exitNumber;
        extra.roundaboutTurnAngle = roundaboutTurnAngle;
      } else if (isUTurnManeuver(maneuver)) {
        instruction = getUTurnInstruction(maneuver);
      } else if (maneuver.includes("TURN_LEFT")) {
        instruction = "Turn left";
      } else if (maneuver.includes("TURN_RIGHT")) {
        instruction = "Turn right";
      } else if (maneuver.includes("TURN_SLIGHT_LEFT")) {
        instruction = "Slight left";
      } else if (maneuver.includes("TURN_SLIGHT_RIGHT")) {
        instruction = "Slight right";
      } else if (maneuver === "STRAIGHT") {
        const nextInstr = instructions[idx + 1];
        if (nextInstr) {
          const nextManeuver = nextInstr.maneuver || "";
          if (nextManeuver.includes("ROUNDABOUT")) {
            instruction = "Approach roundabout";
          } else if (nextManeuver.includes("TURN")) {
            instruction = "Continue straight to next junction";
          } else {
            instruction = "Continue straight";
          }
        } else {
          instruction = "Continue straight";
        }
      }

      // Extract next instruction (what to do after this step)
      let nextInstruction = "Finish";
      let nextManeuver = "ARRIVE";
      let nextRoundaboutExitNumber = null;
      let nextRoundaboutTurnAngle = null;
      let nextStreetName = null;

      if (idx + 1 < instructions.length) {
        const nextInstr = instructions[idx + 1];
        nextStreetName = extractStreetLabel(nextInstr);
        nextManeuver = (nextInstr.maneuver || "STRAIGHT").toUpperCase();
        const isNextArrival = nextManeuver.includes("ARRIVE");
        
        // Apply the same instruction conversion logic to the next instruction
        // Don't just use raw text - interpret the maneuver properly
        if (isNextArrival) {
          const arrivalDetails = extractArrivalDetails(nextInstr);
          nextInstruction = arrivalDetails.text || "Arrive at your destination";
          extra.nextArrivalDetails = arrivalDetails;
        } else if (nextManeuver.includes("ROUNDABOUT")) {
          nextRoundaboutTurnAngle = extractRoundaboutTurnAngle(nextInstr);
          if (typeof nextInstr.roundaboutExitNumber === "number" && nextInstr.roundaboutExitNumber > 0) {
            nextRoundaboutExitNumber = nextInstr.roundaboutExitNumber;
            nextInstruction = `Take exit ${nextRoundaboutExitNumber}`;
          } else if (nextManeuver.includes("STRAIGHT")) {
            nextInstruction = "Go straight through roundabout";
          } else if (nextManeuver.includes("LEFT")) {
            nextInstruction = "Exit left from roundabout";
          } else if (nextManeuver.includes("RIGHT")) {
            nextInstruction = "Exit right from roundabout";
          } else {
            nextInstruction = "Enter roundabout";
          }
        } else if (isUTurnManeuver(nextManeuver)) {
          nextInstruction = getUTurnInstruction(nextManeuver);
        } else if (nextManeuver.includes("TURN_LEFT") || nextManeuver === "LEFT") {
          nextInstruction = "Turn left";
        } else if (nextManeuver.includes("TURN_RIGHT") || nextManeuver === "RIGHT") {
          nextInstruction = "Turn right";
        } else if (nextManeuver.includes("TURN_SLIGHT_LEFT")) {
          nextInstruction = "Slight left";
        } else if (nextManeuver.includes("TURN_SLIGHT_RIGHT")) {
          nextInstruction = "Slight right";
        } else if (nextManeuver === "STRAIGHT") {
          // Look ahead to see if we're approaching a junction
          const instr_after_next = instructions[idx + 2];
          if (instr_after_next) {
            const maneuver_after = instr_after_next.maneuver || "";
            if (maneuver_after.includes("ROUNDABOUT")) {
              nextInstruction = "Approach roundabout";
            } else if (maneuver_after.includes("TURN")) {
              nextInstruction = "Continue straight to next junction";
            } else {
              nextInstruction = "Continue straight";
            }
          } else {
            nextInstruction = "Continue straight";
          }
        } else {
          // Fallback: use the raw text or a default
          nextInstruction = nextInstr.text || "Continue";
        }
      }

      return {
        maneuver,
        instruction,
        distance: instr.distance || (idx < instructions.length - 1 ? 100 : 0),
        position: instr.point,
        end: endPoint,
        streetName: extractStreetLabel(instr),
        // KEY: Include the next instruction directly in the step
        nextInstruction,
        nextManeuver,
        nextStreetName,
        nextRoundaboutExitNumber,
        nextRoundaboutTurnAngle,
        ...extra,
      };
    }) : [];

    console.log('[tomtomRouting] Converted instructions to steps:', {
      instructionsCount: instructions.length,
      stepsCount: steps.length,
      firstInstruction: instructions[0] || 'no instructions',
      firstStep: steps[0] || 'no steps',
    });
    
    // Log ALL instructions - raw AND processed - for debugging
    instructions.forEach((instr, idx) => {
      const step = steps[idx];
      console.log(`[tomtomRouting] INSTRUCTION ${idx}:`, {
        rawText: instr.text,
        rawManeuver: instr.maneuver,
        rawRoundaboutExitNumber: instr.roundaboutExitNumber,
        processedInstruction: step?.instruction,
        processedManeuver: step?.maneuver,
        processedExitNumber: step?.roundaboutExitNumber,
        street: instr.street,
        distance: instr.distance,
      });
    });

    // Extract polyline points from legs
    let allPoints = [];
    legs.forEach((leg) => {
      if (leg.points) {
        allPoints = allPoints.concat(
          leg.points.map((p) => ({
            latitude: p.latitude,
            longitude: p.longitude,
          }))
        );
      }
    });

    console.log('[tomtomRouting] Extracted polyline:', {
      legsCount: legs.length,
      totalPoints: allPoints.length,
      firstPoint: allPoints[0] || null,
      lastPoint: allPoints[allPoints.length - 1] || null
    });

    // Fallback to summary points if detailed points not available
    if (allPoints.length === 0 && route.summary) {
      allPoints = [origin, destination];
    }

    const speedLimitSections = extractSpeedLimitSections(route, legs, allPoints);
    console.log('[tomtomRouting] Speed limit sections:', speedLimitSections.length);

    console.log('[tomtomRouting] Returning result with polyline points:', allPoints.length);

    return {
      polyline: allPoints, // Return as array of {latitude, longitude} objects
      distance: route.summary?.lengthInMeters || 0,
      duration: route.summary?.travelTimeInSeconds || 0,
      durationInTraffic: route.summary?.travelTimeInSecondsTraffic || route.summary?.travelTimeInSeconds || 0,
      legs: legs,
      guidance: instructions, // Array of TomTom instruction objects
      steps: steps, // Converted instructions into steps format for navigation
      speedLimits: speedLimitSections,
      rawRoute: route, // Store raw data for reference
    };
  } catch (error) {
    console.error("[tomtomRouting] Error fetching route:", error);
    throw error;
  }
}

/**
 * Fetch Matrix (distance/duration between multiple points)
 * Useful for checking distances to multiple places
 * @param {Object} origin - {latitude, longitude}
 * @param {Array} destinations - [{latitude, longitude}, ...]
 * @param {string} vehicleType - 'car', 'pedestrian', 'bike', 'motorcycle' (optional, default 'motorcycle')
 * @returns {Promise<Array>} Array of {distance, duration} for each destination
 */
export async function fetchTomTomMatrix(origin, destinations, vehicleType = "motorcycle") {
  const tomtomApiKey = Constants.expoConfig?.extra?.tomtomApiKey;

  if (!tomtomApiKey) {
    console.error('[fetchTomTomMatrix] Constants.expoConfig:', Constants.expoConfig);
    console.error('[fetchTomTomMatrix] Constants.expoConfig?.extra:', Constants.expoConfig?.extra);
    throw new Error("TomTom API key not configured. Check console logs for config details.");
  }

  if (!origin || !destinations || destinations.length === 0) {
    throw new Error("Origin and destinations are required");
  }

  try {
    const originStr = `${origin.latitude},${origin.longitude}`;
    const destStr = destinations
      .map((d) => `${d.latitude},${d.longitude}`)
      .join(":");

    const url = `https://api.tomtom.com/routing/1/matrix/json`;

    const payload = {
      origins: [{ point: { latitude: origin.latitude, longitude: origin.longitude } }],
      destinations: destinations.map((d) => ({
        point: { latitude: d.latitude, longitude: d.longitude },
      })),
      vehicleType: vehicleType,
    };

    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    // Add API key as header for matrix API
    const urlWithKey = `${url}?key=${tomtomApiKey}`;
    const responseWithKey = await fetch(urlWithKey, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    if (!responseWithKey.ok) {
      throw new Error(`TomTom Matrix API error: ${responseWithKey.status}`);
    }

    const data = await responseWithKey.json();

    if (!data.matrix) {
      throw new Error("Invalid matrix response");
    }

    return data.matrix;
  } catch (error) {
    console.error("[tomtomMatrix] Error fetching matrix:", error);
    throw error;
  }
}

/**
 * Get bike-friendly route (optimize for cyclists)
 * @param {Object} origin - {latitude, longitude}
 * @param {Object} destination - {latitude, longitude}
 * @returns {Promise<Object>} Route optimized for bikes
 */
export async function fetchBikeFriendlyRoute(origin, destination) {
  return fetchTomTomRoute(origin, destination, [], "bike");
}
