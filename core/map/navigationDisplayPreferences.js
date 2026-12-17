import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useState } from 'react';

export const NAVIGATION_DISPLAY_DEFAULTS = {
  speed: true,
  maneuver: true,
  instruction: true,
  trip: true,
};

const STORAGE_KEY = '@coffee_rider_navigation_display_preferences';
const listeners = new Set();
let preferences = { ...NAVIGATION_DISPLAY_DEFAULTS };
let pendingChanges = {};
let writeQueue = Promise.resolve();

function notify() {
  listeners.forEach(listener => listener(preferences));
}

const loaded = AsyncStorage.getItem(STORAGE_KEY).then(raw => {
  const saved = raw ? JSON.parse(raw) : {};
  const valid = Object.fromEntries(
    Object.keys(NAVIGATION_DISPLAY_DEFAULTS)
      .filter(key => typeof saved?.[key] === 'boolean')
      .map(key => [key, saved[key]])
  );
  preferences = { ...NAVIGATION_DISPLAY_DEFAULTS, ...valid, ...pendingChanges };
  pendingChanges = {};
  notify();
}).catch(error => {
  console.warn('[Navigation preferences] Failed to load:', error?.message);
});

export function setNavigationDisplayPreference(key, value) {
  if (!(key in NAVIGATION_DISPLAY_DEFAULTS) || typeof value !== 'boolean') return;
  pendingChanges = { ...pendingChanges, [key]: value };
  preferences = { ...preferences, [key]: value };
  notify();
  writeQueue = writeQueue.then(() => loaded).then(() => AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(preferences))).catch(error => {
    console.warn('[Navigation preferences] Failed to save:', error?.message);
  });
}

export function useNavigationDisplayPreferences() {
  const [value, setValue] = useState(preferences);
  useEffect(() => {
    listeners.add(setValue);
    setValue(preferences);
    return () => listeners.delete(setValue);
  }, []);
  return [value, setNavigationDisplayPreference];
}