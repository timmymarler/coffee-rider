import { MaterialCommunityIcons } from "@expo/vector-icons";
import { TabBarContext } from "@context/TabBarContext";
import theme from "@themes";
import { usePathname, useRouter } from "expo-router";
import { useContext } from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

function getTitleFromPath(pathname) {
  if (pathname === "/map") return "Map";
  if (pathname === "/saved-routes") return "Saved Routes";
  if (pathname === "/groups") return "Groups";
  if (pathname === "/profile") return "Profile";
  if (pathname === "/help") return "Help";
  if (pathname === "/calendar") return "Calendar";
  if (pathname.includes("create-event")) return "Event";
  if (pathname === "/subscriptions") return "Subscriptions";
  return "Coffee Rider";
}

export default function AppHeader({ overlay = false }) {
  const insets = useSafeAreaInsets();
  const pathname = usePathname();
  const router = useRouter();
  const { setMapHeaderHeight } = useContext(TabBarContext);

  const title = getTitleFromPath(pathname);

  // Hide title for these screens to save space
  const hideTitle = ["Map", "Saved Routes", "Groups", "Calendar", "Profile", "Help", "Subscriptions", "Coffee Rider"].includes(title);

  return (
    <View
      onLayout={(event) => setMapHeaderHeight(event.nativeEvent.layout.height)}
      style={[styles.container, { paddingTop: insets.top }, overlay && styles.mapOverlay]}
    >
      <View style={styles.left}>
        <MaterialCommunityIcons
          name="coffee"
          size={24}
          color={overlay ? theme.colors.accentMid : theme.colors.accentDark}
        />
        <Text style={[styles.brand, overlay && styles.mapBrand]}>Coffee Rider</Text>
      </View>

      {!hideTitle && (
        <Text style={styles.title} numberOfLines={1}>
          {title}
        </Text>
      )}

      <TouchableOpacity
        style={styles.help}
        onPress={() => router.push("/help")}
      >
        <MaterialCommunityIcons
          name="help-circle-outline"
          size={22}
          color={overlay ? theme.colors.accentMid : theme.colors.accentDark}
        />
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    backgroundColor: theme.colors.primaryDark,
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
    paddingHorizontal: 16,
    paddingBottom: 10,
    flexDirection: "row",
    alignItems: "center",
  },
  mapOverlay: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    zIndex: 100,
    elevation: 10,
    backgroundColor: `${theme.colors.primaryDark}A6`,
    borderBottomWidth: 0,
  },

  left: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },

  brand: {
    fontSize: 20,
    fontWeight: "600",
    color: theme.colors.accentDark,
  },
  mapBrand: {
    color: theme.colors.accentMid,
  },

  title: {
    marginTop: 6,
    fontSize: 20,
    fontWeight: "600",
    color: theme.colors.accentMid,
  },

  help: {
    position: "absolute",
    right: 16,
    top: 0,
    bottom: 0,
    justifyContent: "center",
  },
});
