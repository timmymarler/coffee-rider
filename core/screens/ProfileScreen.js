// core/screens/ProfileScreen.js

import { db } from "@/config/firebase";
import { CRButton } from "@components-ui/CRButton";
import { CRCard } from "@components-ui/CRCard";
import { CRInfoBadge } from "@components-ui/CRInfoBadge";
import { CRInput } from "@components-ui/CRInput";
import { CRLabel } from "@components-ui/CRLabel";
import { CRScreen } from "@components-ui/CRScreen";
import { AuthContext } from "@context/AuthContext";
import NavigationDisplayOptions from "@core/components/NavigationDisplayOptions";
import { RoutingPreferencesContext } from "@context/RoutingPreferencesContext";
import { SubscriptionContext } from "@context/SubscriptionContext";
import { useThemeControls } from "@context/ThemeContext";
import { deleteUser } from "@core/auth/deleteUser";
import { RIDER_AMENITIES } from "@core/config/amenities/rider";
import { RIDER_CATEGORIES } from "@core/config/categories/rider";
import {
    IOS_SUBSCRIPTIONS_DISABLED_MESSAGE,
    IOS_SUBSCRIPTIONS_TEMP_DISABLED,
} from "@core/config/launchFlags";
import { RIDER_SUITABILITY } from "@core/config/suitability/rider";
import { useNavigationDisplayPreferences } from "@core/map/navigationDisplayPreferences";
import { cancelSubscription } from "@core/payments/stripeService";
import { clearDebugLogs, exportDebugLogsAsText, getDebugLogs } from "@core/utils/debugLog";
import { renewSponsorship } from "@core/utils/sponsorshipUtils";
import { uploadImage } from "@core/utils/uploadImage";
import MaterialCommunityIcons from "@expo/vector-icons/MaterialCommunityIcons";
import { updateDisplayNameReservation } from "@firebaseLocal/users";
import AsyncStorage from "@react-native-async-storage/async-storage";
import theme from "@themes";
import * as ImagePicker from "expo-image-picker";
import { useRouter } from "expo-router";
import { doc, getDoc, onSnapshot, updateDoc } from "firebase/firestore";
import { useContext, useEffect, useState } from "react";
import { ActivityIndicator, Alert, Clipboard, Image, Linking, Platform, ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import LoginScreen from "../auth/login";
import RegisterScreen from "../auth/register";

const PRIVACY_POLICY_URL = "https://coffee-rider.co.uk/privacy-policy";
const TERMS_OF_SERVICE_URL = "https://coffee-rider.co.uk/terms-of-service";


export default function ProfileScreen() {

  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { user, profile, loading, logout, refreshProfile, isGuest, exitGuestMode } = useContext(AuthContext);
  const { theme: userTheme, setTheme: setUserTheme } = useContext(RoutingPreferencesContext);
  const { subscription, isSubscribed, isInTrial } = useContext(SubscriptionContext);
  const [showRegisterScreen, setShowRegisterScreen] = useState(false);
  const { theme: dynamicTheme } = useThemeControls();
  // Use dynamic theme for all rendering (colors, spacing) while keeping static import for StyleSheet
  const theme = dynamicTheme;

  // -----------------------------------
  // Initial Values
  // -----------------------------------
  const avatarUri =
    profile?.photoURL ||
    user?.photoURL ||
    "https://www.gravatar.com/avatar/00000000000000000000000000000000?d=mp&f=y";

  const [displayName, setDisplayName] = useState(profile?.displayName || user?.displayName || "");
  const [contactEmail, setContactEmail] = useState(profile?.contactEmail || user?.email || "");
  const [excludeFromUserSearch, setExcludeFromUserSearch] = useState(Boolean(profile?.excludeFromUserSearch));
  const [bio, setBio] = useState(profile?.bio || "");
  const [bike, setBike] = useState(profile?.bike || "");
  const [homeLocation, setHomeLocation] = useState(profile?.homeLocation || "");
  const [homeAddress, setHomeAddress] = useState(profile?.homeAddress || "");
  const [unitsPreference, setUnitsPreference] = useState(profile?.unitsPreference || "imperial");
  const [navigationDisplay, setNavigationDisplay] = useNavigationDisplayPreferences();
  const [preferencesExpanded, setPreferencesExpanded] = useState(false);
  const [navigationOptionsExpanded, setNavigationOptionsExpanded] = useState(false);
  const [debugLogs, setDebugLogs] = useState([]);
  const [showDebugPanel, setShowDebugPanel] = useState(false);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [savedTick, setSavedTick] = useState(false);
  const [imageRefreshKey, setImageRefreshKey] = useState(0);  // Force image reload
  const [sponsorshipStatus, setSponsorshipStatus] = useState(null);
  const [renewingSponsorship, setRenewingSponsorship] = useState(false);
  const [placeId, setPlaceId] = useState(profile?.linkedPlaceId || "");
  const [placeName, setPlaceName] = useState("");
  const [placeCategory, setPlaceCategory] = useState("cafe");
  const [placeAddress, setPlaceAddress] = useState("");
  const [placeAmenities, setPlaceAmenities] = useState([]);
  const [placeSuitability, setPlaceSuitability] = useState([]);
  const UNITS_PREFERENCE_KEY = "@coffee_rider_units_preference";

  // Delete account
  const [deleteConfirmVisible, setDeleteConfirmVisible] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // Unsubscribe
  const [unsubscribeConfirmVisible, setUnsubscribeConfirmVisible] = useState(false);
  const [unsubscribing, setUnsubscribing] = useState(false);

  // Track changes for Save button
  const [initialValues, setInitialValues] = useState({});
  
  // Update when profile changes
  useEffect(() => {
    setDisplayName(profile?.displayName || user?.displayName || "");
    setContactEmail(profile?.contactEmail || user?.email || "");
    setExcludeFromUserSearch(Boolean(profile?.excludeFromUserSearch));
    setUnitsPreference(profile?.unitsPreference || "imperial");

    if (profile?.routingTheme && profile.routingTheme !== userTheme) {
      setUserTheme(profile.routingTheme);
    }
    
    // Load different fields based on role
    if (profile?.role === "place-owner") {
      setPlaceId(profile?.linkedPlaceId || "");
    } else {
      setBio(profile?.bio || "");
      setBike(profile?.bike || "");
      setHomeLocation(profile?.homeLocation || "");
      setHomeAddress(profile?.homeAddress || "");
    }
  }, [profile]);

  useEffect(() => {
    AsyncStorage.setItem(UNITS_PREFERENCE_KEY, unitsPreference).catch(() => {});
  }, [unitsPreference]);

  // Initialize initialValues when profile first loads (only once per profile change)
  useEffect(() => {
    if (!profile) return;
    
    if (profile.role === "place-owner") {
      // Will be set by the place listener below
      return;
    }
    
    // For riders, set initial values based on loaded profile
    setInitialValues({
      displayName: profile.displayName || "",
      contactEmail: profile.contactEmail || "",
      excludeFromUserSearch: Boolean(profile.excludeFromUserSearch),
      unitsPreference: profile.unitsPreference || "imperial",
      routingTheme: profile.routingTheme || userTheme,
      bio: profile.bio || "",
      bike: profile.bike || "",
      homeLocation: profile.homeLocation || "",
      homeAddress: profile.homeAddress || "",
    });
  }, [profile?.uid]); // Only re-initialize when a different user loads

  // Load place data from places collection for place owners
  useEffect(() => {
    if (role !== "place-owner" || !profile?.linkedPlaceId) {
      return;
    }

    // Real-time listener for place data updates
    const placeRef = doc(db, "places", profile.linkedPlaceId);
    const unsubscribe = onSnapshot(placeRef, (placeSnap) => {
      if (placeSnap.exists()) {
        const data = placeSnap.data();
        console.log("[ProfileScreen] 📍 Place updated:", {
          placeId: profile.linkedPlaceId,
          name: data.name,
          category: data.category,
          amenities: data.amenities,
          suitability: data.suitability,
        });
        setPlaceName(data.name || "");
        setPlaceCategory(data.category || "cafe");
        setPlaceAddress(data.address || "");
        // Handle amenities - can be array or empty
        setPlaceAmenities(Array.isArray(data.amenities) ? data.amenities : []);
        // Handle suitability - can be array or empty
        setPlaceSuitability(Array.isArray(data.suitability) ? data.suitability : []);

        // Set initial values for change tracking
        setInitialValues({
          displayName: displayName,
          contactEmail: profile?.contactEmail || user?.email || "",
          excludeFromUserSearch: Boolean(profile?.excludeFromUserSearch),
          unitsPreference: profile?.unitsPreference || "imperial",
          routingTheme: profile?.routingTheme || userTheme,
          placeName: data.name || "",
          placeCategory: data.category || "cafe",
          placeAddress: data.address || "",
          placeAmenities: Array.isArray(data.amenities) ? data.amenities : [],
          placeSuitability: Array.isArray(data.suitability) ? data.suitability : [],
        });
      }
    }, (error) => {
      // Ignore permission errors when user is logging out
      if (error.code === 'permission-denied') {
        console.log("[ProfileScreen] Permission denied on place listener - user likely logging out");
      } else {
        console.error("[ProfileScreen] Error listening to place data:", error);
      }
    });

    return () => unsubscribe();
  }, [profile?.linkedPlaceId, role]);

  // Load debug logs on mount
  useEffect(() => {
    const loadLogs = async () => {
      const logs = await getDebugLogs();
      setDebugLogs(logs);
    };
    loadLogs();
  }, [showDebugPanel]);

  // Load sponsorship status for place owners from user document
  useEffect(() => {
    const loadSponsorshipStatus = async () => {
      if (role === "place-owner" && user?.uid && !isGuest) {
        try {
          const userRef = doc(db, "users", user.uid);
          const userSnap = await getDoc(userRef);
          if (userSnap.exists() && userSnap.data().sponsorship) {
            setSponsorshipStatus(userSnap.data().sponsorship);
          }
        } catch (error) {
          console.error("Error loading sponsorship:", error);
        }
      }
    };
    loadSponsorshipStatus();
  }, [profile, role, user?.uid, isGuest]);

  const email = user?.email || "";
  const role = profile?.role || "user";

  const formatSubscriptionDate = (value) => {
    if (!value) return 'Not set';
    const ms = value?.seconds ? value.seconds * 1000 : value;
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) {
      return 'Not set';
    }
    return date.toLocaleDateString('en-GB', { year: 'numeric', month: 'long', day: 'numeric' });
  };

  const formatPlanLabel = (plan) => {
    if (!plan) return 'Unknown';
    const normalized = plan.toLowerCase();
    if (normalized === 'daily') return 'Legacy';
    if (normalized === 'monthly') return 'Monthly';
    if (normalized === 'annual') return 'Annual';
    return plan.charAt(0).toUpperCase() + plan.slice(1);
  };

  const hasManageableSubscription = Boolean(
    subscription?.status && ['active', 'trial', 'past_due', 'pending'].includes(subscription.status)
  );
  const showSubscriptionButton =
    (role === "user" || role === "guest" || role === "pro" || hasManageableSubscription) &&
    !(Platform.OS === "ios" && IOS_SUBSCRIPTIONS_TEMP_DISABLED);
  const subscriptionButtonTitle = hasManageableSubscription || role === "pro"
    ? "Manage Subscription"
    : "Upgrade";
  const handleSubscriptionButtonPress = hasManageableSubscription || role === "pro"
    ? () => router.push("/subscriptions/manage")
    : handleUpgrade;

  // Create theme-aware styles inside component so they update when theme changes
  // MUST be defined before guest mode check to avoid "Cannot read property 'container' of undefined"
  const dynamicStyles = StyleSheet.create({
    container: {
      flex: 1,
      paddingHorizontal: theme.spacing.lg,
    },
    heading: {
      fontSize: 24,
      fontWeight: "bold",
      color: theme.colors.text,
      marginBottom: theme.spacing.sm,
      textAlign: "center",
    },
    subText: {
      fontSize: 14,
      color: theme.colors.textMuted,
      textAlign: "center",
    },
    loginButton: {
      backgroundColor: theme.colors.accentMid,
      paddingVertical: 12,
      paddingHorizontal: 24,
      borderRadius: 999,
      alignItems: "center",
      width: "100%",
      marginBottom: theme.spacing.md,
    },
    loginButtonText: {
      color: theme.colors.primaryDark,
      fontSize: 16,
      fontWeight: "600",
    },
    registerButton: {
      borderWidth: 2,
      borderColor: theme.colors.accentMid,
      paddingVertical: 12,
      paddingHorizontal: 24,
      borderRadius: 999,
      alignItems: "center",
      width: "100%",
    },
    registerButtonText: {
      color: theme.colors.accentMid,
      fontSize: 16,
      fontWeight: "600",
    },
  });

  if (!user) {
    return <LoginScreen />;
  }

  // Handle guest mode: show login/register options
  if (isGuest && !user) {
    // Show RegisterScreen directly if user clicked "Create Account"
    if (showRegisterScreen) {
      return <RegisterScreen onBack={() => setShowRegisterScreen(false)} />;
    }

    return (
      <CRScreen>
        <ScrollView contentContainerStyle={{ flexGrow: 1 }} showsVerticalScrollIndicator={false}>
          <View style={[dynamicStyles.container, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
            <View style={{ flex: 1, justifyContent: "center", alignItems: "center" }}>
              <Text style={dynamicStyles.heading}>Welcome to Coffee Rider</Text>
              <Text style={[dynamicStyles.subText, { marginBottom: theme.spacing.lg }]}>
                Sign in to save your favorite routes and manage your profile
              </Text>
              
              <TouchableOpacity
                style={dynamicStyles.loginButton}
                onPress={() => {
                  exitGuestMode();
                  // By exiting guest mode and having no user, the app will show LoginScreen
                }}
              >
                <Text style={dynamicStyles.loginButtonText}>Log In</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={[dynamicStyles.registerButton]}
                onPress={() => {
                  // Show RegisterScreen directly in guest mode
                  setShowRegisterScreen(true);
                }}
              >
                <Text style={[dynamicStyles.registerButtonText]}>Create Account</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={{ marginTop: theme.spacing.lg }}
                onPress={() => {
                  // Just close the profile view and return to browsing - don't exit guest mode
                  router.back();
                }}
              >
                <Text style={[styles.subText, { color: theme.colors.accentMid }]}>
                  Continue Browsing
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </ScrollView>
      </CRScreen>
    );
  }

  // -----------------------------------
  // Upload Avatar
  // -----------------------------------
  const handlePhotoUpload = async () => {
    if (!user) return;

    setUploading(true);
    try {
      const mediaTypeImages = ImagePicker.MediaType?.Images || ImagePicker.MediaTypeOptions.Images;
      const mediaTypes = ImagePicker.MediaType ? [mediaTypeImages] : mediaTypeImages;

      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes,
        allowsEditing: true,     // 🔥 enable crop UI
        quality: 0.8,
        base64: true,
      });

      if (result.canceled) {
        setUploading(false);
        return;
      }

      const asset = result.assets[0];
      if (!asset?.base64) {
        setUploading(false);
        return;
      }

      // 🔥 NEW: call Cloud Function
      const { url } = await uploadImage({
        type: "profile",
        imageBase64: asset.base64,
      });

      console.log('[ProfileScreen] URL from cloud function:', url);

      // Persist to Firestore
      // 🔥 cache-busting (preserve existing query, e.g., alt=media&token=...)
      // If no token present, add alt=media for public access
      let finalUrl = url;
      if (!url.includes('token=') && !url.includes('alt=media')) {
        const separator = url.includes('?') ? '&' : '?';
        finalUrl = `${url}${separator}alt=media`;
      }
      const separator = finalUrl.includes('?') ? '&' : '?';
      const cacheBustedUrl = `${finalUrl}${separator}v=${Date.now()}`;

      console.log('[ProfileScreen] Cache-busted URL to save:', cacheBustedUrl);

      await updateDoc(doc(db, "users", user.uid), {
        photoURL: cacheBustedUrl,
      });

      // Also update the active ride if user is currently riding
      try {
        const activeRideRef = doc(db, "activeRides", user.uid);
        const activeRideSnap = await getDoc(activeRideRef);
        if (activeRideSnap.exists()) {
          console.log('[ProfileScreen] Active ride exists, updating with new avatar:', cacheBustedUrl);
          await updateDoc(activeRideRef, {
            userAvatar: cacheBustedUrl,
          });
          console.log('[ProfileScreen] Active ride updated successfully');
        } else {
          console.log('[ProfileScreen] No active ride document for user:', user.uid);
        }
      } catch (err) {
        console.error('[ProfileScreen] Failed to update active ride:', err);
      }

      // Optional: update local UI state if you cache profile data
      await refreshProfile();
      // Force image reload by changing key
      setImageRefreshKey(prev => prev + 1);
    } catch (error) {
      console.error('[ProfileScreen] Avatar upload error:', error);
    } finally {
      setUploading(false);
    }
  };



  // -----------------------------------
  // Check if there are unsaved changes
  // -----------------------------------
  const hasChanges = () => {
    if (role === "place-owner") {
      return (
        displayName !== initialValues.displayName ||
        contactEmail !== initialValues.contactEmail ||
        excludeFromUserSearch !== initialValues.excludeFromUserSearch ||
        unitsPreference !== initialValues.unitsPreference ||
        userTheme !== initialValues.routingTheme ||
        placeName !== initialValues.placeName ||
        placeCategory !== initialValues.placeCategory ||
        placeAddress !== initialValues.placeAddress ||
        JSON.stringify(placeAmenities) !== JSON.stringify(initialValues.placeAmenities) ||
        JSON.stringify(placeSuitability) !== JSON.stringify(initialValues.placeSuitability)
      );
    } else {
      return (
        displayName !== initialValues.displayName ||
        contactEmail !== initialValues.contactEmail ||
        excludeFromUserSearch !== initialValues.excludeFromUserSearch ||
        unitsPreference !== initialValues.unitsPreference ||
        userTheme !== initialValues.routingTheme ||
        bio !== initialValues.bio ||
        bike !== initialValues.bike ||
        homeLocation !== initialValues.homeLocation ||
        homeAddress !== initialValues.homeAddress
      );
    }
  };

  // -----------------------------------
  // Save Profile Fields
  // -----------------------------------
  async function handleSaveProfile() {
    if (!user) return;

    setSaving(true);
    setSavedTick(false);

    try {
      const email = user?.email || "";
      const role = profile?.role || "user";
      const userRef = doc(db, "users", user.uid);
      const normalizedContactEmail = contactEmail.trim().toLowerCase();
      const nextDisplayName = displayName.trim();
      const previousDisplayName = profile?.displayName || "";

      if (nextDisplayName && nextDisplayName !== previousDisplayName) {
        await updateDisplayNameReservation(user.uid, nextDisplayName, previousDisplayName);
      }
      
      const updateData = {
        displayName: nextDisplayName,
        contactEmail: normalizedContactEmail || null,
        excludeFromUserSearch,
        unitsPreference,
        routingTheme: userTheme,
        updatedAt: Date.now(),
      };

      console.log("[ProfileScreen] Starting save - User:", user.uid, "Role:", role, "PlaceId:", placeId);

      // Save different fields based on role
      if (role === "place-owner" && placeId) {
        // Update place document in places collection
        const placeRef = doc(db, "places", placeId);
        const placeUpdateData = {
          name: placeName.trim(),
          category: placeCategory,
          address: placeAddress.trim(),
          amenities: placeAmenities, // Now stored as array
          suitability: placeSuitability, // Now stored as array
          updatedAt: Date.now(),
        };
        console.log("[ProfileScreen] Updating place document:", placeId);
        console.log("[ProfileScreen] Place data:", placeUpdateData);
        await updateDoc(placeRef, placeUpdateData);
        console.log("[ProfileScreen] ✓ Place document updated successfully");
      } else if (role !== "place-owner") {
        // Update rider profile fields
        updateData.bio = bio.trim();
        updateData.bike = bike.trim();
        updateData.homeLocation = homeLocation.trim();
        updateData.homeAddress = homeAddress.trim();
        console.log("[ProfileScreen] Updating as rider");
      } else {
        console.warn("[ProfileScreen] ⚠️  Place owner but no placeId:", { role, placeId });
      }

      // Save the user document whenever user-level profile fields change.
      const shouldUpdateUserDoc =
        role !== "place-owner" ||
        displayName !== initialValues.displayName ||
        normalizedContactEmail !== (initialValues.contactEmail || "") ||
        excludeFromUserSearch !== Boolean(initialValues.excludeFromUserSearch) ||
        unitsPreference !== initialValues.unitsPreference ||
        userTheme !== initialValues.routingTheme;

      if (shouldUpdateUserDoc) {
        console.log("[ProfileScreen] Updating user document");
        console.log("[ProfileScreen] User data:", updateData);
        await updateDoc(userRef, updateData);
        console.log("[ProfileScreen] ✓ User document updated successfully");
      } else {
        console.log("[ProfileScreen] Skipping user update (no user-level changes)");
      }

      // Update initial values to match current state
      setInitialValues({
        displayName: displayName,
        contactEmail: normalizedContactEmail,
        excludeFromUserSearch,
        unitsPreference,
        routingTheme: userTheme,
        ...(role === "place-owner" ? {
          placeName: placeName,
          placeCategory: placeCategory,
          placeAddress: placeAddress,
          placeAmenities: placeAmenities,
          placeSuitability: placeSuitability,
        } : {
          bio: bio,
          bike: bike,
          homeLocation: homeLocation,
          homeAddress: homeAddress,
        }),
      });

      await refreshProfile();
      setSaving(false);

      setSavedTick(true);
      setTimeout(() => setSavedTick(false), 2000);
      console.log("[ProfileScreen] ✓ Save complete");
    } catch (err) {
      console.error("[ProfileScreen] ✗ Save error:", err);
      Alert.alert("Save Error", err.message || "Failed to save profile");
      setSaving(false);
    }
  }

  async function handleUpgrade() {
    if (Platform.OS === "ios" && IOS_SUBSCRIPTIONS_TEMP_DISABLED) {
      Alert.alert("Soft launch access", IOS_SUBSCRIPTIONS_DISABLED_MESSAGE);
      return;
    }
    // Navigate to subscriptions screen to let user choose their plan
    router.push("/subscriptions");
  }

  async function handleRenewSponsorship() {
    if (!user?.uid) {
      Alert.alert("Error", "User not authenticated");
      return;
    }

    setRenewingSponsorship(true);
    
    try {
      // For now, simulate a 30-day renewal
      // In production, this would trigger a payment flow
      const result = await renewSponsorship(user.uid, 30, {
        transactionId: `renewal-${Date.now()}`,
      });

      if (result.success) {
        Alert.alert("Success", result.message);
        // Reload sponsorship status from user document
        const userRef = doc(db, "users", user.uid);
        const userSnap = await getDoc(userRef);
        if (userSnap.exists()) {
          setSponsorshipStatus(userSnap.data().sponsorship);
        }
      } else {
        Alert.alert("Error", result.message || "Failed to renew sponsorship");
      }
    } catch (error) {
      console.error("Renewal error:", error);
      Alert.alert("Error", "Failed to renew sponsorship");
    } finally {
      setRenewingSponsorship(false);
    }
  }

  async function handleUnsubscribe() {
    if (!user || !subscription) return;

    setUnsubscribing(true);
    try {
      const cancellationResult = await cancelSubscription({
        userId: user.uid,
        stripeSubscriptionId: subscription.stripeSubscriptionId || null, // Pass null for trials (no Stripe ID)
      });

      // Refresh profile and immediately close the UI
      await refreshProfile();

      const isScheduledCancellation =
        cancellationResult?.cancelAtPeriodEnd === true ||
        cancellationResult?.status === 'active';

      Alert.alert(
        "Unsubscribed",
        isScheduledCancellation
          ? `Your cancellation is scheduled. You will keep Pro access until ${formatSubscriptionDate(subscription?.renewalDate)}.`
          : "Your subscription has been cancelled."
      );
      setUnsubscribeConfirmVisible(false);
      setUnsubscribing(false);
    } catch (error) {
      console.error("[ProfileScreen] Unsubscribe error:", error);
      Alert.alert("Unsubscribe Failed", error.message || "Failed to cancel subscription");
      setUnsubscribing(false);
      setUnsubscribeConfirmVisible(false);
    }
  }

  async function handleDeleteAccount() {
    if (!user) return;

    setDeleting(true);
    try {
      const isAdmin = profile?.role === 'admin';
      await deleteUser(user.uid, user.uid, isAdmin);

      setDeleteConfirmVisible(false);
      setDeleting(false);
      Alert.alert(
        "Account deleted",
        "Your account has been deleted and sign-in access has been removed.",
        [
          {
            text: "OK",
            onPress: () => {
              logout();
            },
          },
        ],
        { cancelable: false }
      );
    } catch (error) {
      console.error("[ProfileScreen] Delete account error:", error);
      Alert.alert("Delete Failed", error.message || "Failed to delete account");
      setDeleting(false);
      setDeleteConfirmVisible(false);
    }
  }

  async function handleReportIssue() {
    const to = "support@coffee-rider.co.uk";
    const subject = encodeURIComponent("Coffee Rider Issue Report");
    const fallbackBody = encodeURIComponent("Please describe the issue or suggestion here.");
    const urls = [
      `mailto:${to}?subject=${subject}`,
      `googlegmail://co?to=${encodeURIComponent(to)}&subject=${subject}&body=${fallbackBody}`,
      `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(to)}&su=${subject}&body=${fallbackBody}`,
    ];

    try {
      for (const url of urls) {
        try {
          await Linking.openURL(url);
          return;
        } catch (err) {
          // Try the next URL.
          console.warn("[ProfileScreen] Unable to open URL:", url);
        }
      }

      Alert.alert("No Email App", "Please set up an email app to report an issue.");
    } catch (error) {
      // Expected on devices without mail handlers or restricted URL handling.
      Alert.alert("Unable to Open Email", "Please email support@coffee-rider.co.uk manually.");
    }
  }

  async function openExternalLink(url, label) {
    try {
      const canOpen = await Linking.canOpenURL(url);
      if (!canOpen) {
        Alert.alert("Unable to open link", `${label} link is currently unavailable.`);
        return;
      }
      await Linking.openURL(url);
    } catch (error) {
      console.error(`[ProfileScreen] Failed to open ${label} link:`, error);
      Alert.alert("Unable to open link", `${label} link is currently unavailable.`);
    }
  }

  // -----------------------------------
  // MAIN PROFILE LAYOUT
  // -----------------------------------

  return (
    <CRScreen
      scroll
      padded={false}
      contentContainerStyle={{ paddingBottom: insets.bottom + 32 }}
    >

      {/* ---------------- HEADER CARD ---------------- */}
      <View style={dynamicStyles.cardWrap}>
      <CRCard
        style={{
          flexDirection: "row",
          alignItems: "center",
        }}
      >
        {/* Avatar */}
        <TouchableOpacity onPress={handlePhotoUpload} disabled={uploading}>
          <Image
            key={`avatar-${avatarUri}-${imageRefreshKey}`}
            source={{ uri: avatarUri }}
            style={{
              width: 96,
              height: 96,
              borderRadius: 48,
              marginRight: theme.spacing.lg,
            }}
          />

          {uploading && (
            <View
              style={{
                position: "absolute",
                width: 96,
                height: 96,
                borderRadius: 48,
                backgroundColor: theme.colors.primaryDark,
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <ActivityIndicator color={theme.colors.primaryDark} />
            </View>
          )}
        </TouchableOpacity>

        {/* Name + Email + Role */}
        <View style={{ flex: 1 }}>
          <Text
            style={{
              color: theme.colors.accentMid,
              fontSize: theme.spacing.xl,
              fontWeight: "700",
            }}
          >
            {displayName || "Coffee Rider"}
          </Text>

          <Text
            style={{
              color: theme.colors.textMuted,
              marginTop: theme.spacing.xs,
            }}
          >
            {contactEmail || user?.email || "(No contact email)"}
          </Text>
          <View style={{ marginTop: theme.spacing.sm }}>
            <CRInfoBadge label={isSubscribed() ? (isInTrial() ? "Pro (Trial)" : "Pro") : role.charAt(0).toUpperCase() + role.slice(1)} />
            {showSubscriptionButton && (
              <CRButton
                title={subscriptionButtonTitle}
                variant="primary"
                onPress={handleSubscriptionButtonPress}
              >
              </CRButton>
            )}
          </View>

        </View>
      </CRCard>
      </View>

      {/* ---------------- PROFILE DETAILS CARD ---------------- */}
      <View style={styles.cardWrap}>
      <CRCard>

        <CRLabel>Display Name</CRLabel>
        <CRInput value={displayName} onChangeText={setDisplayName} />

        <CRLabel style={{ marginTop: theme.spacing.md }}>Contact Email</CRLabel>
        <CRInput 
          value={contactEmail} 
          onChangeText={setContactEmail}
          placeholder="your.email@example.com"
          autoCapitalize="none"
          keyboardType="email-address"
        />
        <Text style={{ fontSize: 12, color: theme.colors.textMuted, marginTop: 4 }}>
          Used for group invitations (Apple users will need to set this)
        </Text>

        <TouchableOpacity
          onPress={() => setExcludeFromUserSearch((prev) => !prev)}
          style={{
            flexDirection: "row",
            alignItems: "flex-start",
            gap: 10,
            marginTop: theme.spacing.md,
            paddingVertical: 6,
          }}
        >
          <MaterialCommunityIcons
            name={excludeFromUserSearch ? "checkbox-marked-outline" : "checkbox-blank-outline"}
            size={22}
            color={excludeFromUserSearch ? theme.colors.accentMid : theme.colors.textMuted}
          />
          <View style={{ flex: 1 }}>
            <Text style={{ color: theme.colors.text, fontWeight: "600" }}>
              Exclude from user search
            </Text>
            <Text style={{ fontSize: 12, color: theme.colors.textMuted, marginTop: 2 }}>
              Hides you from Group invite search by display name or email.
            </Text>
          </View>
        </TouchableOpacity>

        {role === "place-owner" ? (
          <>
            {/* Place Owner Fields */}
            <CRLabel style={{ marginTop: theme.spacing.md }}>Place Name</CRLabel>
            <CRInput value={placeName} onChangeText={setPlaceName} />

            <CRLabel style={{ marginTop: theme.spacing.md }}>Category</CRLabel>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={{ marginVertical: theme.spacing.sm }}
            >
              <View style={{ flexDirection: "row", gap: theme.spacing.sm, paddingRight: theme.spacing.lg }}>
                {RIDER_CATEGORIES.map((cat) => (
                  <TouchableOpacity
                    key={cat.key}
                    onPress={() => setPlaceCategory(cat.key)}
                    style={{
                      paddingHorizontal: theme.spacing.md,
                      paddingVertical: theme.spacing.sm,
                      borderRadius: theme.radius.md,
                      backgroundColor:
                        placeCategory === cat.key
                          ? theme.colors.accentMid
                          : theme.colors.inputBg,
                      borderWidth: placeCategory === cat.key ? 2 : 1,
                      borderColor:
                        placeCategory === cat.key
                          ? theme.colors.accentMid
                          : theme.colors.inputBorder,
                    }}
                  >
                    <Text
                      style={{
                        color:
                          placeCategory === cat.key
                            ? theme.colors.primaryDark
                            : theme.colors.text,
                        fontWeight: placeCategory === cat.key ? "600" : "500",
                      }}
                    >
                      {cat.label}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            </ScrollView>

            <CRLabel style={{ marginTop: theme.spacing.md }}>Address</CRLabel>
            <CRInput 
              value={placeAddress} 
              onChangeText={setPlaceAddress} 
              placeholder="123 Main St, City, Postcode"
            />

            <CRLabel style={{ marginTop: theme.spacing.md }}>Suitability</CRLabel>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: theme.spacing.sm, marginVertical: theme.spacing.sm }}>
              {RIDER_SUITABILITY.map((suit) => {
                const isSelected = placeSuitability.includes(suit.key);
                const iconMap = {
                  bikers: "motorbike",
                  scooters: "moped",
                  cyclists: "bicycle",
                };
                return (
                  <TouchableOpacity
                    key={suit.key}
                    onPress={() => {
                      setPlaceSuitability((prev) =>
                        isSelected
                          ? prev.filter((s) => s !== suit.key)
                          : [...prev, suit.key]
                      );
                    }}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      paddingHorizontal: theme.spacing.md,
                      paddingVertical: theme.spacing.sm,
                      borderRadius: theme.radius.md,
                      backgroundColor: isSelected
                        ? theme.colors.accentMid
                        : theme.colors.inputBg,
                      borderWidth: 1,
                      borderColor: isSelected
                        ? theme.colors.accentMid
                        : theme.colors.inputBorder,
                      gap: theme.spacing.xs,
                    }}
                  >
                    <MaterialCommunityIcons
                      name={iconMap[suit.key] || "check"}
                      size={18}
                      color={isSelected ? theme.colors.primaryDark : theme.colors.text}
                    />
                    <Text
                      style={{
                        color: isSelected
                          ? theme.colors.primaryDark
                          : theme.colors.text,
                        fontWeight: isSelected ? "600" : "500",
                        fontSize: 13,
                      }}
                    >
                      {suit.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            <CRLabel style={{ marginTop: theme.spacing.md }}>Amenities</CRLabel>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: theme.spacing.sm, marginVertical: theme.spacing.sm }}>
              {RIDER_AMENITIES.map((amenity) => {
                const isSelected = placeAmenities.includes(amenity.key);
                const iconMap = {
                  parking: "parking",
                  outdoor_seating: "table-picnic",
                  toilets: "toilet",
                  disabled_access: "wheelchair-accessibility",
                  pet_friendly: "dog-side",
                  ev_charger: "ev-plug-ccs2",
                };
                return (
                  <TouchableOpacity
                    key={amenity.key}
                    onPress={() => {
                      setPlaceAmenities((prev) =>
                        isSelected
                          ? prev.filter((a) => a !== amenity.key)
                          : [...prev, amenity.key]
                      );
                    }}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      paddingHorizontal: theme.spacing.md,
                      paddingVertical: theme.spacing.sm,
                      borderRadius: theme.radius.md,
                      backgroundColor: isSelected
                        ? theme.colors.accentMid
                        : theme.colors.inputBg,
                      borderWidth: 1,
                      borderColor: isSelected
                        ? theme.colors.accentMid
                        : theme.colors.inputBorder,
                      gap: theme.spacing.xs,
                    }}
                  >
                    <MaterialCommunityIcons
                      name={iconMap[amenity.key] || "check"}
                      size={18}
                      color={isSelected ? theme.colors.primaryDark : theme.colors.text}
                    />
                    <Text
                      style={{
                        color: isSelected
                          ? theme.colors.primaryDark
                          : theme.colors.text,
                        fontWeight: isSelected ? "600" : "500",
                        fontSize: 13,
                      }}
                    >
                      {amenity.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </>
        ) : (
          <>
            {/* Rider Fields */}
            <CRLabel style={{ marginTop: theme.spacing.md }}>Bike</CRLabel>
            <CRInput value={bike} onChangeText={setBike} />

            <CRLabel style={{ marginTop: theme.spacing.md }}>Home Area</CRLabel>
            <CRInput value={homeLocation} onChangeText={setHomeLocation} />

            <CRLabel style={{ marginTop: theme.spacing.md }}>Home Address</CRLabel>
            <CRInput 
              value={homeAddress} 
              onChangeText={setHomeAddress} 
              placeholder="123 Main St, City, Postcode"
            />

            <CRLabel style={{ marginTop: theme.spacing.md }}>Routing Type</CRLabel>
            <View style={{ flexDirection: "row", gap: theme.spacing.lg, marginVertical: theme.spacing.sm, paddingVertical: theme.spacing.md, paddingHorizontal: theme.spacing.md, backgroundColor: theme.colors.primaryDark, borderRadius: theme.radius.md }}>
              {[
                { id: "motorcycle", icon: "motorbike", theme: "rider" },
                { id: "car", icon: "car", theme: "driver" },
                { id: "bike", icon: "bike", theme: "cyclist" },
                { id: "pedestrian", icon: "walk", theme: "strider" },
              ].map((vehicle) => (
                <TouchableOpacity
                  key={vehicle.id}
                  onPress={() => setUserTheme(vehicle.theme)}
                >
                  <MaterialCommunityIcons
                    name={vehicle.icon}
                    size={24}
                    color={userTheme === vehicle.theme ? theme.colors.accentMid : '#635021'}
                  />
                </TouchableOpacity>
              ))}
            </View>

            <CRLabel style={{ marginTop: theme.spacing.md }}>Rider Bio</CRLabel>
            <CRInput value={bio} onChangeText={setBio} multiline />
          </>
        )}

        <TouchableOpacity
          onPress={() => setPreferencesExpanded(value => !value)}
          accessibilityRole="button"
          accessibilityLabel="Preferences"
          accessibilityState={{ expanded: preferencesExpanded }}
          style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: theme.spacing.lg, paddingVertical: 10 }}
        >
          <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: "700" }}>Preferences</Text>
          <MaterialCommunityIcons name={preferencesExpanded ? "chevron-up" : "chevron-down"} size={24} color={theme.colors.text} />
        </TouchableOpacity>
        {preferencesExpanded && (
          <View>
            <CRLabel>Distance units</CRLabel>
            <View style={{ flexDirection: "row", marginTop: 8, marginBottom: 12, borderWidth: 1, borderColor: theme.colors.primaryMid, borderRadius: 6, overflow: "hidden" }}>
              {[["imperial", "Imperial"], ["metric", "Metric"]].map(([value, label]) => (
                <TouchableOpacity
                  key={value}
                  onPress={() => setUnitsPreference(value)}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: unitsPreference === value }}
                  style={{ flex: 1, alignItems: "center", paddingVertical: 10, backgroundColor: unitsPreference === value ? theme.colors.accentMid : theme.colors.primaryDark }}
                >
                  <Text style={{ color: unitsPreference === value ? theme.colors.primaryDark : theme.colors.text, fontWeight: "600" }}>{label}</Text>
                </TouchableOpacity>
              ))}
            </View>
            <TouchableOpacity
              onPress={() => setNavigationOptionsExpanded(value => !value)}
              accessibilityRole="button"
              accessibilityLabel="Navigation panel"
              accessibilityState={{ expanded: navigationOptionsExpanded }}
              style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: 10 }}
            >
              <Text style={{ color: theme.colors.text, fontWeight: "600" }}>Navigation panel</Text>
              <MaterialCommunityIcons name={navigationOptionsExpanded ? "chevron-up" : "chevron-down"} size={22} color={theme.colors.text} />
            </TouchableOpacity>
            {navigationOptionsExpanded && (
              <NavigationDisplayOptions preferences={navigationDisplay} onChange={setNavigationDisplay} textColor={theme.colors.text} accentColor={theme.colors.accentMid} />
            )}
          </View>
        )}

        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            marginTop: theme.spacing.lg,
          }}
        >
          {savedTick && (
            <Text
              style={{
                color: theme.colors.accentMid,
                fontSize: theme.spacing.md,
                marginRight: theme.spacing.md,
              }}
            >
              Saved ✓
            </Text>
          )}
        </View>
      </CRCard>
      </View>

      {/* Sponsorship Section for Place Owners */}
      {role === "place-owner" && (
        <View style={styles.cardWrap}>
          <CRCard>
            <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '600', marginBottom: theme.spacing.md }}>
              Sponsorship Status
            </Text>
            
            {sponsorshipStatus?.isActive ? (
              <>
                <Text style={{ color: theme.colors.success || theme.colors.primary, fontSize: 14, fontWeight: '500', marginBottom: 4 }}>
                  ✓ Active
                </Text>
                <Text style={{ color: theme.colors.textMuted, fontSize: 12, marginBottom: theme.spacing.md }}>
                  Valid until {
                    sponsorshipStatus.validTo 
                      ? new Date(
                          typeof sponsorshipStatus.validTo === 'object' && sponsorshipStatus.validTo.toMillis
                            ? sponsorshipStatus.validTo.toMillis()
                            : sponsorshipStatus.validTo
                        ).toLocaleDateString()
                      : 'N/A'
                  }
                </Text>
                {/* Show button with disabled state based on days remaining */}
                {sponsorshipStatus.validTo && (() => {
                  const validToMs = typeof sponsorshipStatus.validTo === 'object' && sponsorshipStatus.validTo.toMillis
                    ? sponsorshipStatus.validTo.toMillis()
                    : sponsorshipStatus.validTo;
                  const daysRemaining = (validToMs - Date.now()) / (24 * 60 * 60 * 1000);
                  const isExpiringSoon = daysRemaining < 30;
                  
                  return (
                    <CRButton
                      title={renewingSponsorship ? "Renewing…" : "Renew Sponsorship"}
                      variant="primary"
                      onPress={handleRenewSponsorship}
                      loading={renewingSponsorship}
                      disabled={renewingSponsorship || !isExpiringSoon}
                    />
                  );
                })()}
              </>
            ) : (
              <>
                <Text style={{ color: theme.colors.danger || theme.colors.accentDark, fontSize: 14, fontWeight: '500', marginBottom: 8 }}>
                  No active sponsorship
                </Text>
                <Text style={{ color: theme.colors.textMuted, fontSize: 12, marginBottom: theme.spacing.md }}>
                  Upgrade your place to increase visibility and access premium features.
                </Text>
                <CRButton
                  title="Upgrade Now"
                  variant="primary"
                  onPress={handleRenewSponsorship}
                  loading={renewingSponsorship}
                  disabled={renewingSponsorship}
                />
              </>
            )}
          </CRCard>
        </View>
      )}

      <View style={styles.cardWrap}>
      <CRCard>
        <View style={styles.actionRow}>
          <CRButton
            title={saving ? "Saving…" : "Save"}
            variant="accentMid"
            loading={saving}
            onPress={handleSaveProfile}
            disabled={saving || !hasChanges()}
            style={[styles.actionButtonGrow, { marginRight: theme.spacing.sm }]}
          />
          <CRButton
            title="Log Out"
            variant="danger"
            onPress={logout}
            style={styles.actionButtonGrow}
          />
        </View>
      </CRCard>
      </View>

      {role === "admin" && (
        <View style={styles.cardWrap}>
          <CRCard>
            <CRButton
              title="Admin Usage Dashboard"
              variant="accentMid"
              onPress={() => router.push("/admin-usage")}
              style={{ width: "100%" }}
            />
            <Text
              style={{
                color: theme.colors.textMuted,
                fontSize: 12,
                marginTop: theme.spacing.sm,
                textAlign: "center",
              }}
            >
              View daily app usage by event type.
            </Text>
          </CRCard>
        </View>
      )}

      {/* Report Issue */}
      <View style={styles.cardWrap}>
        <CRCard>
          <CRButton
            title="Report Issue"
            variant="accentMid"
            onPress={handleReportIssue}
            style={{ width: "100%" }}
          />
          <Text
            style={{
              color: theme.colors.textMuted,
              fontSize: 12,
              marginTop: theme.spacing.sm,
              textAlign: "center",
            }}
          >
            Opens an email to support@coffee-rider.co.uk
          </Text>
        </CRCard>
      </View>

      {/* Legal Links */}
      <View style={styles.cardWrap}>
        <CRCard>
          <CRButton
            title="Privacy Policy"
            variant="accentMid"
            onPress={() => openExternalLink(PRIVACY_POLICY_URL, "Privacy Policy")}
            style={{ width: "100%" }}
          />
          <View style={{ height: 10 }} />
          <CRButton
            title="Terms of Service"
            variant="accentMid"
            onPress={() => openExternalLink(TERMS_OF_SERVICE_URL, "Terms of Service")}
            style={{ width: "100%" }}
          />
        </CRCard>
      </View>

      {/* Unsubscribe Section - Show whenever user has an active/trial subscription record */}
      {subscription && subscription?.status && ['active', 'trial', 'past_due', 'pending'].includes(subscription.status) && (
      <View style={styles.cardWrap}>
      <CRCard>
        <View style={{ marginBottom: theme.spacing.md }}>
          <Text style={{
            color: theme.colors.textMuted,
            fontSize: 12,
            textTransform: 'uppercase',
            letterSpacing: 0.5,
          }}>
            Current Plan
          </Text>
          <Text style={{
            color: theme.colors.text,
            fontSize: 20,
            fontWeight: '700',
            marginTop: 4,
          }}>
            {formatPlanLabel(subscription?.plan)}
          </Text>
          <Text style={{
            color: theme.colors.text,
            marginTop: theme.spacing.xs,
          }}>
            Renews on {formatSubscriptionDate(subscription?.renewalDate)}
          </Text>
          {subscription?.cancelAtPeriodEnd && (
            <Text style={{
              color: theme.colors.accentMid,
              marginTop: theme.spacing.xs,
              fontSize: 12,
            }}>
              Access ends {formatSubscriptionDate(subscription?.cancellationEffectiveDate || subscription?.renewalDate)}
            </Text>
          )}
        </View>
        {subscription?.cancelAtPeriodEnd ? (
          <View style={{
            backgroundColor: theme.colors.accentLight,
            borderRadius: theme.radius?.md ?? 10,
            borderWidth: 1,
            borderColor: theme.colors.accentMid,
            padding: theme.spacing.md,
            marginTop: theme.spacing.sm,
          }}>
            <Text style={{
              color: theme.colors.primaryDark,
              fontSize: 14,
              fontWeight: '600',
              marginBottom: theme.spacing.xs,
            }}>
              You have unsubscribed
            </Text>
            <Text style={{
              color: theme.colors.primaryMid,
              fontSize: 12,
            }}>
              You still have access until {formatSubscriptionDate(subscription?.cancellationEffectiveDate || subscription?.renewalDate)}.
            </Text>
          </View>
        ) : (() => {
          return (
            <>
              <CRButton
                title="Unsubscribe"
                variant="accentMid"
                onPress={() => setUnsubscribeConfirmVisible(true)}
                style={{ width: '100%' }}
              />
              <Text style={{
                color: theme.colors.textMuted,
                fontSize: 12,
                marginTop: theme.spacing.sm,
                textAlign: 'center',
              }}>
                Cancel your Pro subscription
              </Text>
            </>
          );
        })()}
      </CRCard>
      </View>
      )}

      {/* Delete Account Section */}
      <View style={styles.cardWrap}>
      <CRCard>
        <CRButton
          title="Delete Account"
          variant="danger"
          onPress={() => setDeleteConfirmVisible(true)}
          style={{ width: '100%' }}
        />
        <Text style={{ 
          color: theme.colors.textMuted, 
          fontSize: 12, 
          marginTop: theme.spacing.sm,
          textAlign: 'center'
        }}>
          Permanently delete your account and remove sign-in access.
        </Text>
      </CRCard>
      </View>

      {/* Delete Account Confirmation Modal */}
      {deleteConfirmVisible && (
        <View style={{ 
          position: 'absolute', 
          top: 0, 
          left: 0, 
          right: 0, 
          bottom: 0,
          backgroundColor: 'rgba(0, 0, 0, 0.6)',
          justifyContent: 'center',
          alignItems: 'center',
          zIndex: 1000,
        }}>
          <View style={{
            backgroundColor: theme.colors.background,
            borderRadius: 12,
            paddingHorizontal: theme.spacing.lg,
            paddingVertical: theme.spacing.lg,
            marginHorizontal: 20,
            maxWidth: 400,
          }}>
            <Text style={{ 
              fontSize: 18, 
              fontWeight: '700', 
              color: theme.colors.text,
              marginBottom: theme.spacing.md,
              textAlign: 'center'
            }}>
              Delete Account?
            </Text>

            <Text style={{ 
              fontSize: 14, 
              color: theme.colors.textMuted,
              marginBottom: theme.spacing.md,
              lineHeight: 20,
            }}>
              This permanently deletes your account and removes sign-in access. This action cannot be undone.
            </Text>

            <View style={{ flexDirection: 'row', gap: 12 }}>
              <CRButton
                title={deleting ? "Deleting..." : "Delete"}
                variant="danger"
                loading={deleting}
                disabled={deleting}
                onPress={handleDeleteAccount}
                style={{ flex: 1 }}
              />
              <CRButton
                title="Cancel"
                variant="accentMid"
                disabled={deleting}
                onPress={() => setDeleteConfirmVisible(false)}
                style={{ flex: 1 }}
              />
            </View>
          </View>
        </View>
      )}

      {/* Unsubscribe Confirmation Modal */}
      {unsubscribeConfirmVisible && (
        <View style={{ 
          position: 'absolute', 
          top: 0, 
          left: 0, 
          right: 0, 
          bottom: 0,
          backgroundColor: 'rgba(0, 0, 0, 0.6)',
          justifyContent: 'center',
          alignItems: 'center',
          zIndex: 1000,
        }}>
          <View style={{
            backgroundColor: theme.colors.background,
            borderRadius: 12,
            paddingHorizontal: theme.spacing.lg,
            paddingVertical: theme.spacing.lg,
            marginHorizontal: 20,
            maxWidth: 400,
          }}>
            <Text style={{ 
              fontSize: 18, 
              fontWeight: '700', 
              color: theme.colors.text,
              marginBottom: theme.spacing.md,
              textAlign: 'center'
            }}>
              Cancel Subscription?
            </Text>

            <Text style={{ 
              fontSize: 14, 
              color: theme.colors.textMuted,
              marginBottom: theme.spacing.md,
              lineHeight: 20,
            }}>
              {`Your subscription will be cancelled. You'll retain access to Pro features until ${formatSubscriptionDate(subscription?.renewalDate)}.`}
            </Text>

            <View style={{ flexDirection: 'row', gap: 12 }}>
              <CRButton
                title={unsubscribing ? "Please wait…" : 'Cancel Subscription'}
                variant="danger"
                loading={unsubscribing}
                disabled={unsubscribing}
                onPress={handleUnsubscribe}
                style={{ flex: 1 }}
              />
              <CRButton
                title="Keep It"
                variant="primary"
                disabled={unsubscribing}
                onPress={() => setUnsubscribeConfirmVisible(false)}
                style={{ flex: 1 }}
              />
            </View>
          </View>
        </View>
      )}

      {/* Debug Logs Section */}
      <View style={styles.cardWrap}>
        <CRCard>
          <TouchableOpacity onPress={() => setShowDebugPanel(!showDebugPanel)} style={{ paddingVertical: 8 }}>
            <Text style={{ color: theme.colors.primary, fontSize: 14, fontWeight: '600' }}>
              Debug Logs ({debugLogs.length})
            </Text>
          </TouchableOpacity>
          
          {showDebugPanel && (
            <View style={{ marginTop: 12 }}>
              {debugLogs.length === 0 ? (
                <Text style={{ color: theme.colors.textMuted, fontSize: 12 }}>No debug logs yet</Text>
              ) : (
                <>
                  <ScrollView 
                    nestedScrollEnabled
                    style={{ 
                      maxHeight: 300, 
                      backgroundColor: theme.colors.primaryDark,
                      borderRadius: 6,
                      paddingHorizontal: 8,
                      paddingVertical: 6,
                      marginBottom: 12,
                    }}
                  >
                    {debugLogs.slice(-50).map((log, idx) => (
                      <Text 
                        key={idx} 
                        style={{ 
                          color: theme.colors.textMuted, 
                          fontSize: 10,
                          fontFamily: 'monospace',
                          marginBottom: 4,
                          lineHeight: 14,
                        }}
                      >
                        {new Date(log.timestamp).toLocaleTimeString()} [{log.tag}] {log.message}
                      </Text>
                    ))}
                  </ScrollView>

                  <View style={{ flexDirection: 'row', gap: 8, marginBottom: 8 }}>
                    <TouchableOpacity 
                      style={{ flex: 1, paddingVertical: 8, backgroundColor: theme.colors.primary, borderRadius: 4, alignItems: 'center' }}
                      onPress={async () => {
                        const text = await exportDebugLogsAsText();
                        Clipboard.setString(text);
                        Alert.alert('Copied', 'Logs copied to clipboard');
                      }}
                    >
                      <Text style={{ color: theme.colors.bg, fontSize: 12, fontWeight: '600' }}>Copy Logs</Text>
                    </TouchableOpacity>
                    
                    <TouchableOpacity 
                      style={{ flex: 1, paddingVertical: 8, backgroundColor: theme.colors.danger, borderRadius: 4, alignItems: 'center' }}
                      onPress={async () => {
                        await clearDebugLogs();
                        setDebugLogs([]);
                        Alert.alert('Cleared', 'Debug logs cleared');
                      }}
                    >
                      <Text style={{ color: 'white', fontSize: 12, fontWeight: '600' }}>Clear Logs</Text>
                    </TouchableOpacity>
                  </View>
                </>
              )}
            </View>
          )}
        </CRCard>
      </View>
    </CRScreen>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    paddingHorizontal: theme.spacing.lg,
  },
  heading: {
    fontSize: 24,
    fontWeight: "bold",
    color: theme.colors.text,
    marginBottom: theme.spacing.sm,
    textAlign: "center",
  },
  subText: {
    fontSize: 14,
    color: theme.colors.textMuted,
    textAlign: "center",
  },
  loginButton: {
    backgroundColor: theme.colors.accentMid,
    paddingVertical: 12,
    paddingHorizontal: 24,
    borderRadius: 999,
    alignItems: "center",
    width: "100%",
    marginBottom: theme.spacing.md,
  },
  loginButtonText: {
    color: theme.colors.primaryDark,
    fontSize: 16,
    fontWeight: "600",
  },
  registerButton: {
    borderWidth: 2,
    borderColor: theme.colors.accentMid,
    paddingVertical: 12,
    paddingHorizontal: 24,
    borderRadius: 999,
    alignItems: "center",
    width: "100%",
  },
  registerButtonText: {
    color: theme.colors.accentMid,
    fontSize: 16,
    fontWeight: "600",
  },
  cardWrap: {
    marginHorizontal: 16,
    marginBottom: theme.spacing.sm, 
 },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
  },

  actionButtonGrow: {
    flex: 1,
  },

})