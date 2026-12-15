import Constants from 'expo-constants';
import { canUseGooglePlacesAccess } from "@core/google/googlePlacesAccess";
const GOOGLE_KEY = Constants.expoConfig?.extra?.googlePlacesApiKey;

export async function fetchGooglePhotoRefs(placeId, limit = 1, options = {}) {
  try {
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
        name: photo.name,
        authorAttributions: Array.isArray(photo.authorAttributions) ? photo.authorAttributions : [],
      }))
      .slice(0, limit);

  } catch (e) {
    console.log("PHOTO DETAILS FAIL", e);
    return [];
  }
}
