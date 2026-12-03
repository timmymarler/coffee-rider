// app/_layout.js

import AuthProvider, { AuthContext } from "@context/AuthContext";
import { RoutingPreferencesProvider } from "@context/RoutingPreferencesContext";
import { SubscriptionProvider } from "@context/SubscriptionContext";
import { TabBarContext, TabBarProvider } from "@context/TabBarContext";
import { ThemeProvider } from "@context/ThemeContext";
import { destroyBleTransport, initBleTransport } from "@core/ble/bleTransport";
import { getBleDirectionsConfig } from "@core/ble/directionsTransmitter";
import AppHeader from "@core/components/layout/AppHeader";
import RideInvitePrompt from "@core/components/rides/RideInvitePrompt";
import SplashScreen from "@core/components/ui/SplashScreen";
import { VersionUpgradeModal } from "@core/components/ui/VersionUpgradeModal";
import { WaypointsProvider } from "@core/map/waypoints/WaypointsContext";
import { getAndResetSummary } from "@core/utils/devMetrics";
import { Ionicons, MaterialCommunityIcons } from "@expo/vector-icons";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { StripeProvider, useStripe } from "@stripe/stripe-react-native";
import theme from "@themes";
import Constants from "expo-constants";
import { Tabs, usePathname, useRouter } from "expo-router";
import TomTomPocScreen from "./tomtom-poc";
import { useContext, useEffect, useRef, useState } from "react";
import { Alert, Animated, Dimensions, Linking, TouchableOpacity, View } from "react-native";
import { GestureHandlerRootView, LongPressGestureHandler } from "react-native-gesture-handler";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  EMAIL_VERIFICATION_ENFORCED,
  MANDATORY_SUBSCRIPTION_REQUIRED,
} from "@core/config/launchFlags";


function FloatingTabBar({ state }) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const translateY = useRef(new Animated.Value(0)).current;
  const translateX = useRef(new Animated.Value(0)).current;
  const { hidden, mapActions, activeRide } = useContext(TabBarContext);
  const { capabilities, user } = useContext(AuthContext) || {};
  const pathname = usePathname();

  // Track orientation
  const [dimensions, setDimensions] = useState(Dimensions.get('window'));
  const isLandscape = dimensions.width > dimensions.height;

  useEffect(() => {
    const subscription = Dimensions.addEventListener('change', ({ window }) => {
      setDimensions(window);
    });
    return () => subscription?.remove();
  }, []);

  // Get endRide from map actions context - the map screen will provide it
  const endRide = useContext(TabBarContext).mapActions?.endRide;

  // Determine which tabs are accessible based on capabilities
  const { emailVerified } = useContext(AuthContext) || {};
  const canAccessMap = capabilities?.canAccessMap === true;
  const canAccessSavedRoutes = capabilities?.canAccessSavedRoutes === true;
  const canAccessGroups = capabilities?.canAccessGroups === true;
  const canAccessCalendar = capabilities?.canAccessCalendar === true && (!EMAIL_VERIFICATION_ENFORCED || emailVerified);
  const canAccessProfile = capabilities?.canAccessProfile === true;

  const isMapScreen =
    pathname === "/map" ||
    pathname.startsWith("/map/");

  useEffect(() => {
    Animated.timing(translateY, {
      toValue: hidden ? 100 : 0,
      duration: 220,
      useNativeDriver: true,
    }).start();
  }, [hidden]);

  const activeColor = isMapScreen ? theme.colors.accentMid : theme.colors.accentDark;
  const inactiveColor = isMapScreen ? theme.colors.text : theme.colors.tabBarInactive;

  const tabs = [
    { name: "map", icon: "map", disabled: !canAccessMap },
    { name: "saved-routes", icon: "git-branch", disabled: !canAccessSavedRoutes },
    { name: "groups", icon: "people", disabled: !canAccessGroups },
    { name: "calendar", icon: "calendar", disabled: !canAccessCalendar },
    { name: "profile", icon: "person", disabled: !canAccessProfile },
  ];

  return (
    <Animated.View
      style={{
        transform: isLandscape ? [{ translateX }] : [{ translateY }],
        position: "absolute",
        ...(isLandscape ? {
          // Landscape: vertical bar on right side
          top: 16,
          right: insets.right,
          bottom: 16,
          width: 60,
          flexDirection: "column",
        } : {
          // Portrait: horizontal bar at bottom
          left: 15,
          right: 15,
          bottom: insets.bottom,
          height: 56,
          flexDirection: "row",
        }),
        backgroundColor: isMapScreen ? `${theme.colors.primaryDark}A6` : theme.colors.primaryDark,
        borderRadius: isLandscape ? 20 : 28,
        justifyContent: "space-around",
        alignItems: "center",
        paddingHorizontal: isLandscape ? 8 : 18,
        paddingVertical: isLandscape ? 12 : 0,
        shadowColor: theme.colors.shadow,
        shadowOpacity: isMapScreen ? 0 : 0.12,
        shadowRadius: 8,
        shadowOffset: { width: 0, height: 3 },
        elevation: isMapScreen ? 0 : 6,
      }}
    >
      {tabs.map((tab, index) => {
        const isFocused = state.index === index;
        const isDisabled = tab.disabled === true;
        const isProfileTab = tab.name === "profile";
        const baseColor = isDisabled
          ? (isMapScreen ? theme.colors.tabBarInactive : theme.colors.primaryMid)
          : isFocused
            ? activeColor
            : inactiveColor;
        const color = isProfileTab && user && isFocused && !isMapScreen ? theme.colors.accentDark : baseColor;

        return (
          <TouchableOpacity
            key={tab.name}
            onPress={() => {
              if (isDisabled) return;
              router.push(tab.name);
            }}
            style={{
              flex: 1,
              alignItems: "center",
              justifyContent: "center",
              paddingVertical: isLandscape ? 0 : 6,
              paddingHorizontal: isLandscape ? 6 : 0,
              opacity: isDisabled && !isMapScreen ? 0.6 : 1,
            }}
          >
            <View
              style={{
                width: 40,
                height: 40,
                borderRadius: 20,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Ionicons
                name={isFocused ? tab.icon : `${tab.icon}-outline`}
                size={32}
                color={color}
              />
            </View>
          </TouchableOpacity>
        );
      })}

      {isMapScreen && (
        <>
          {/* separator */}
          <View
            style={{
              width: isLandscape ? 22 : 1,
              height: isLandscape ? 1 : 22,
              backgroundColor: theme.colors.primaryLight,
              opacity: 0.4,
              marginHorizontal: isLandscape ? 0 : 8,
              marginVertical: isLandscape ? 8 : 0,
            }}
          />

          {/* Re-centre / Stop Sharing */}
          <TouchableOpacity
            onPress={() => {
              if (activeRide && mapActions?.endRide) {
                Alert.alert(
                  "Stop Sharing Location?",
                  "This will end your active ride and stop sharing your location with other riders.",
                  [
                    { text: "Cancel", style: "cancel" },
                    {
                      text: "Stop Sharing",
                      style: "destructive",
                      onPress: mapActions.endRide,
                    },
                  ]
                );
              } else {
                mapActions?.recenter();
              }
            }}
            style={{ paddingHorizontal: 6 }}
          >
            <MaterialCommunityIcons
              name="crosshairs-gps"
              size={28}
              color={activeRide ? "#E86A64" : "#55C8FF"}
              style={{ textShadowColor: "rgba(0, 0, 0, 0.9)", textShadowOffset: { width: 0, height: 1 }, textShadowRadius: 2 }}
            />
          </TouchableOpacity>

          {/* Follow Me */}
          <LongPressGestureHandler
            onActivated={() => {
              // Long press: if already navigating, open current route in native maps.
              // Otherwise route to home and start Follow Me.
              if (mapActions?.isFollowing && mapActions.isFollowing()) {
                if (mapActions?.openInMaps) {
                  mapActions.openInMaps();
                }
              } else {
                if (mapActions?.routeToHome && mapActions?.toggleFollow) {
                  mapActions.routeToHome().then(() => {
                    setTimeout(() => {
                      mapActions.toggleFollow();
                    }, 300);
                  });
                }
              }
            }}
            minDurationMs={500}
          >
            <TouchableOpacity
              onPress={() => mapActions?.toggleFollow()}
              style={{ paddingHorizontal: 6 }}
            >
              <MaterialCommunityIcons
                name={"navigation-variant"}
                size={28}
                style={{ textShadowColor: "rgba(0, 0, 0, 0.9)", textShadowOffset: { width: 0, height: 1 }, textShadowRadius: 2 }}
                color={
                  mapActions?.isFollowing?.()
                    ? "#E86A64"
                    : "#55C8FF"
                }
              />
            </TouchableOpacity>
          </LongPressGestureHandler>
        </>
      )}

      {!isMapScreen && (
        <>
          {/* separator */}
          <View
            style={{
              width: isLandscape ? 22 : 1,
              height: isLandscape ? 1 : 22,
              backgroundColor: theme.colors.primaryLight,
              opacity: 0.4,
              marginHorizontal: isLandscape ? 0 : 8,
              marginVertical: isLandscape ? 8 : 0,
            }}
          />

          {/* Re-centre */}
          <TouchableOpacity
            style={{ paddingHorizontal: 6 }}
          >
            <MaterialCommunityIcons
              name="crosshairs-gps"
              size={28}
              color={theme.colors.primaryMid}
            />
          </TouchableOpacity>

          {/* Follow Me */}
          <TouchableOpacity
            style={{ paddingHorizontal: 6 }}
          >
            <MaterialCommunityIcons
              name={"navigation-variant"}
              size={28}
              color={theme.colors.primaryMid}
            />
          </TouchableOpacity>
        </>
      )}

    </Animated.View>
  );
}



function ThemeAwareLayoutContent() {
  const { user, profile, role, loading, emailVerified } = useContext(AuthContext);
  const pathname = usePathname();
  const showMapHeader = !loading && user && (!EMAIL_VERIFICATION_ENFORCED || emailVerified) &&
    (!MANDATORY_SUBSCRIPTION_REQUIRED || ['pro', 'admin', 'place-owner'].includes(role)) &&
    (pathname === '/map' || pathname.startsWith('/map/'));

  return (
    <ThemeProvider userProfile={profile} userId={user?.uid}>
      <SubscriptionProvider userId={user?.uid}>
        <RoutingPreferencesProvider brand="rider" profileRoutingTheme={profile?.routingTheme}>
          <TabBarProvider>
            <WaypointsProvider>
              <AppHeader overlay={Boolean(showMapHeader)} />
              <LayoutContent />
            </WaypointsProvider>
          </TabBarProvider>
        </RoutingPreferencesProvider>
      </SubscriptionProvider>
    </ThemeProvider>
  );
}

function LayoutContent() {
  const [showVersionModal, setShowVersionModal] = useState(false);
  const [versionModalDismissed, setVersionModalDismissed] = useState(false);
  const { user, profile, role, loading, versionStatus, emailVerified } = useContext(AuthContext);

  // Show version modal when status changes and update is available
  useEffect(() => {
    if (versionStatus && versionStatus.hasUpdate && !versionModalDismissed) {
      if (versionStatus.isRequired) {
        setShowVersionModal(true);
      } else if (!versionModalDismissed) {
        setShowVersionModal(true);
      }
    }
  }, [versionStatus, versionModalDismissed]);

  const handleDismissVersion = () => {
    setShowVersionModal(false);
    // Small delay to ensure modal fully closes before updating dismissed state
    setTimeout(() => {
      setVersionModalDismissed(true);
    }, 100);
  };

  const currentVersion = Constants.expoConfig?.version || "1.0.0";

  if (loading) {
    // Optionally, show a loading spinner here
    return null;
  }

  // Registration is required; persisted guest sessions return to sign-in.
  const showLoginScreen = !user || (EMAIL_VERIFICATION_ENFORCED && !emailVerified);
  const hasPrivilegedOrProAccess = ['pro', 'admin', 'place-owner'].includes(role);
  const requiresSubscription = Boolean(
    MANDATORY_SUBSCRIPTION_REQUIRED &&
    user &&
    !showLoginScreen &&
    !hasPrivilegedOrProAccess
  );

  const LoginScreen = require("@/core/auth/login").default;
  const SubscriptionScreen = require("@/core/screens/SubscriptionsScreen").default;
  const mainContent = showLoginScreen ? <LoginScreen /> : requiresSubscription ? (
    <SubscriptionScreen requiredToContinue />
  ) : (
    <Tabs
      screenOptions={{ headerShown: false }}
      tabBar={(props) => <FloatingTabBar {...props} />}
    >
      <Tabs.Screen name="map" />
      <Tabs.Screen name="saved-routes" />
      <Tabs.Screen name="groups" />
      <Tabs.Screen name="calendar" />
      <Tabs.Screen name="profile" />
      <Tabs.Screen name="tomtom-poc" options={{ href: null }} />
    </Tabs>
  );

  return (
    <>
      {mainContent}

      {user && !showLoginScreen && !requiresSubscription ? <RideInvitePrompt /> : null}

      {versionStatus && versionStatus.hasUpdate && (
        <VersionUpgradeModal
          visible={showVersionModal}
          isRequired={versionStatus.isRequired}
          currentVersion={currentVersion}
          newVersion={versionStatus.versionInfo?.latestVersion || "unknown"}
          releaseNotes={versionStatus.versionInfo?.releaseNotes}
          onDismiss={handleDismissVersion}
        />
      )}
    </>
  );
}

function StripeDeepLinkHandler() {
  const { handleURLCallback } = useStripe();
  const router = useRouter();

  useEffect(() => {
    const consumeStripeUrl = async (url) => {
      if (!url) return;
      try {
        const handled = await handleURLCallback(url);
        if (handled) {
          // Keep users on in-app screens after browser-based 3DS redirects.
          router.replace('/subscriptions');
        }
      } catch (error) {
        console.error('[Stripe] Failed to handle URL callback:', error);
      }
    };

    Linking.getInitialURL()
      .then(consumeStripeUrl)
      .catch((error) => console.error('[Stripe] Failed to get initial URL:', error));

    const subscription = Linking.addEventListener('url', ({ url }) => {
      consumeStripeUrl(url);
    });

    return () => {
      subscription.remove();
    };
  }, [handleURLCallback, router]);

  return null;
}

export default function Layout() {
  const [showSplash, setShowSplash] = useState(true);
  const [splashChecked, setSplashChecked] = useState(false);
  const stripeConfig = Constants.expoConfig?.extra?.stripe || {};
  const normalizeKey = (value) => (typeof value === 'string' ? value.trim() : '');
  const stripePublishableKey =
    normalizeKey(stripeConfig.publishableKeyLive) || normalizeKey(stripeConfig.publishableKey);
  const merchantIdentifier = stripeConfig.merchantIdentifier || "merchant.com.timmy.marler.coffeerider";

  // Check if splash has been shown for this version
  useEffect(() => {
    const checkSplashStatus = async () => {
      try {
        const currentVersion = Constants.expoConfig?.version || "1.0.0";
        const lastSplashVersion = await AsyncStorage.getItem("@lastSplashVersion");
        // Show splash if:
        // 1. First time launch (no version stored)
        // 2. Version has changed (major update)
        if (!lastSplashVersion || lastSplashVersion !== currentVersion) {
          setShowSplash(true);
          // Mark this version as shown
          await AsyncStorage.setItem("@lastSplashVersion", currentVersion);
        } else {
          setShowSplash(false);
        }
        setSplashChecked(true);
      } catch (error) {
        console.error("Error checking splash status:", error);
        setShowSplash(false);
        setSplashChecked(true);
      }
    };

    checkSplashStatus();
  }, []);

  // Log metrics summary when app goes to background or on unmount
  useEffect(() => {
    return () => {
      // Log on cleanup/app background
      getAndResetSummary();
    };
  }, []);

  // BLE directions transport — only active when feature flag is on
  useEffect(() => {
    if (getBleDirectionsConfig().enabled) {
      initBleTransport();
      return () => destroyBleTransport();
    }
  }, []);

  const handleSplashComplete = () => {
    setShowSplash(false);
  };

  if (__DEV__ && process.env.EXPO_PUBLIC_TOMTOM_POC_ONLY === "true") {
    return <TomTomPocScreen />;
  }

  // Don't render anything until we've checked splash status
  if (!splashChecked) {
    return null;
  }

  // Show splash screen if needed
  if (showSplash) {
    return <SplashScreen onComplete={handleSplashComplete} />;
  }

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <StripeProvider
        publishableKey={stripePublishableKey || "pk_test_PLACEHOLDER"}
        merchantIdentifier={merchantIdentifier}
        urlScheme={Constants.expoConfig?.scheme}
      >
        <StripeDeepLinkHandler />
        <AuthProvider>
          <ThemeAwareLayoutContent />
        </AuthProvider>
      </StripeProvider>
    </GestureHandlerRootView>
  );
}
