import Constants from 'expo-constants';
import { canUseGooglePlacesAccess } from "@core/google/googlePlacesAccess";
const GOOGLE_KEY = Constants.expoConfig?.extra?.googlePlacesApiKey;
const GOOGLE_PHOTO_REQUEST_INTERVAL_MS = 1000;
let lastGooglePhotoRequestAt = 0;
let googlePhotoRequestQueue = Promise.resolve();
let googlePhotoQuotaBlockedAt = null;
let googlePhotoQuotaBlockedDay = null;

function getPacificQuotaDay(timestamp) {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(timestamp));
  } catch {
    return null;
  }
}

export function isGooglePhotoDailyQuotaExceeded() {
  if (googlePhotoQuotaBlockedAt === null) return false;

  const now = Date.now();
  const currentDay = getPacificQuotaDay(now);
  if ((googlePhotoQuotaBlockedDay && currentDay && currentDay !== googlePhotoQuotaBlockedDay) ||
      ((!googlePhotoQuotaBlockedDay || !currentDay) && now - googlePhotoQuotaBlockedAt >= 24 * 60 * 60 * 1000)) {
    googlePhotoQuotaBlockedAt = null;
    googlePhotoQuotaBlockedDay = null;
    return false;
  }
  return true;
}

function enqueueGooglePhotoRequest(url) {
  const request = googlePhotoRequestQueue.then(async () => {
    if (isGooglePhotoDailyQuotaExceeded()) return null;
    const waitMs = Math.max(
      0,
      GOOGLE_PHOTO_REQUEST_INTERVAL_MS - (Date.now() - lastGooglePhotoRequestAt)
    );
    if (waitMs > 0) {
      await new Promise(resolve => setTimeout(resolve, waitMs));
    }
    if (isGooglePhotoDailyQuotaExceeded()) return null;
    lastGooglePhotoRequestAt = Date.now();
    return fetch(url);
  });
  googlePhotoRequestQueue = request.catch(() => {});
  return request;
}

export async function fetchGooglePhotoRefs(placeId, limit = 1, options = {}) {
  try {
    if (isGooglePhotoDailyQuotaExceeded()) return [];

    const allowed = await canUseGooglePlacesAccess({
      latitude: options?.latitude,
      longitude: options?.longitude,
      context: options?.context || "fetch_google_photo_refs",
      allowMissingCoordinates: true,
      requireServerCheck: false,
    });
    if (!allowed) return [];

    const res = await fetch(
      `https://places.googleapis.com/v1/places/${placeId}?fields=photos`,
      {
        headers: {
          "X-Goog-Api-Key": GOOGLE_KEY,
        },
      }
    );

    if (!res.ok) {
      console.warn("[Google photos] Place details request failed:", res.status);
      return [];
    }

    const json = await res.json();

    if (!Array.isArray(json?.photos)) return [];

    return json.photos
      .filter(photo => typeof photo?.name === "string" && photo.name.length > 0)
      .map(photo => ({
        name: photo.name.startsWith("places/")
          ? photo.name
          : photo.name.startsWith("photos/")
            ? `places/${placeId}/${photo.name}`
            : `places/${placeId}/photos/${photo.name}`,
        authorAttributions: Array.isArray(photo.authorAttributions) ? photo.authorAttributions : [],
      }))
      .slice(0, limit);

  } catch (e) {
    console.log("PHOTO DETAILS FAIL", e);
    return [];
  }
}

export async function resolveGooglePhotoUri(photoName, width = 400) {
  if (isGooglePhotoDailyQuotaExceeded()) {
    return { uri: null, error: "daily_quota_exceeded", detail: "Google's daily photo quota has been reached." };
  }

  if (typeof photoName !== "string" || !photoName.startsWith("places/")) {
    console.warn("[Google photos] Skipping invalid photo resource name");
    return { uri: null, error: "invalid_name" };
  }

  try {
    const mediaUrl = new URL(`https://places.googleapis.com/v1/${photoName}/media`);
    mediaUrl.searchParams.set("maxWidthPx", String(width));
    mediaUrl.searchParams.set("skipHttpRedirect", "true");
    mediaUrl.searchParams.set("key", GOOGLE_KEY || "");

    const res = await enqueueGooglePhotoRequest(mediaUrl.toString());
    if (!res) {
      return { uri: null, error: "daily_quota_exceeded", detail: "Google's daily photo quota has been reached." };
    }
    if (!res.ok) {
      console.warn("[Google photos] Media request failed:", res.status);
      const body = typeof res.json === "function" ? await res.json().catch(() => null) : null;
      const message = body?.error?.message || body?.error?.status;
      const dailyQuotaExceeded = res.status === 429 && typeof message === "string" && /per day|daily/i.test(message);
      if (dailyQuotaExceeded) {
        googlePhotoQuotaBlockedAt = Date.now();
        googlePhotoQuotaBlockedDay = getPacificQuotaDay(googlePhotoQuotaBlockedAt);
      }
      return {
        uri: null,
        error: dailyQuotaExceeded ? "daily_quota_exceeded" : `http_${res.status}`,
        detail: typeof message === "string" ? message.slice(0, 120) : null,
      };
    }

    const json = await res.json();
    if (typeof json?.photoUri !== "string") {
      console.warn("[Google photos] Media response did not contain photoUri");
      return { uri: null, error: "missing_uri" };
    }
    return { uri: json.photoUri, error: null };
  } catch (error) {
    console.warn("[Google photos] Media resolution failed:", error?.message || error);
    return { uri: null, error: "network_error" };
  }
}
