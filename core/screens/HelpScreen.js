import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useContext, useRef } from "react";
import { Dimensions, Linking, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";

import { AuthContext } from "@context/AuthContext";
import { useTheme } from "@context/ThemeContext";
import { getCapabilities } from "@core/roles/capabilities";
import { useLocalSearchParams } from "expo-router";
import SvgPin from "../map/components/SvgPin";


const { width: screenWidth } = Dimensions.get("window");

export default function HelpScreen() {
  const { section } = useLocalSearchParams?.() || {};
  const { role = "guest" } = useContext(AuthContext);
  const capabilities = getCapabilities(role);
  const scrollRef = useRef(null);
  const sharedSectionY = useRef(null);
  // Use dynamic theme from context
  const dynamicTheme = useTheme();
  const theme = dynamicTheme;
  
  const styles = StyleSheet.create({
    container: {
      alignItems: "center",
      paddingBottom: 140, // Further increased for extra space above Tab Bar
      backgroundColor: theme.colors.primaryLight,
    },

    header: {
      width: screenWidth * 0.9,
      paddingTop: 24,
    },

    title: {
      fontSize: 22,
      fontWeight: "700",
      color: theme.colors.accentMid,
      marginBottom: 6,
    },

    subTitle: {
      fontSize: 14,
      color: theme.colors.accentDark,
      marginBottom: 12,
    },

    role: {
      fontWeight: "600",
      color: theme.colors.accentMid,
    },

    text: {
      fontSize: 14,
      color: theme.colors.accentMid,
      lineHeight: 20,
    },

    section: {
      width: screenWidth * 0.9,
      marginTop: 28,
    },

    sectionTitle: {
      fontSize: 16,
      fontWeight: "600",
      color: theme.colors.accentMid,
      marginBottom: 10,
    },

    bullet: {
      fontSize: 14,
      color: theme.colors.accentDark,
      marginBottom: 6,
    },

    subText: {
      fontSize: 13,
      color: theme.colors.accentDark,
      marginBottom: 6,
    },

    controlRow: {
      flexDirection: "row",
      alignItems: "flex-start",
      marginBottom: 10,
    },

    controlIcon: {
      marginRight: 10,
      marginTop: 2,
    },

    controlText: {
      flex: 1,
      fontSize: 14,
      color: theme.colors.accentDark,
      lineHeight: 20,
    },

    controlLabel: {
      fontWeight: "600",
    },

    link: {
      marginTop: 8,
      fontSize: 14,
      color: theme.colors.accentMid,
      fontWeight: "600",
    },

    footer: {
      marginTop: 40,
    },

    footerText: {
      fontSize: 12,
      color: theme.colors.textMuted,
    },

    legendRow: {
      flexDirection: "row",
      alignItems: "center",
      marginBottom: 12,
    },

    legendText: {
      flex: 1,
      marginLeft: 12,
      fontSize: 14,
      color: theme.colors.accentDark,
      lineHeight: 20,
    },
    waypointPin: {
      width: 18,
      height: 18,
      borderRadius: 9,
      backgroundColor: "#2196F3",
      justifyContent: "center",
      alignItems: "center",
    },
  });
  const markerStyles = {
    destination: {
      fill: "#2196F3",
      circle: theme.colors.accentMid,
      stroke: theme.colors.danger,
    },
    searchCRExact: {
      fill: "#FFD700",
      circle: "#FFA500",
      stroke: theme.colors.danger,
    },
    searchCRPartial: {
      fill: theme.colors.accentMid,
      circle: theme.colors.accentLight,
      stroke: theme.colors.accentDark,
    },
    searchGoogleExact: {
      fill: theme.colors.primaryMid,
      circle: theme.colors.accentMid,
      stroke: theme.colors.danger,
    },
    searchGooglePartial: {
      fill: theme.colors.primaryMid,
      circle: theme.colors.primaryLight,
      stroke: theme.colors.accentDark,
    },
    sponsor: {
      fill: theme.colors.accentMid,
      circle: theme.colors.accentLight,
      stroke: "#A855F7",
    },
    cr: {
      fill: theme.colors.accentMid,
      circle: theme.colors.accentLight,
      stroke: theme.colors.accentDark,
    },
  };

  return (
    <ScrollView ref={scrollRef} contentContainerStyle={styles.container}>
      {/* -------------------------------------------------- */}
      {/* HEADER                                            */}
      {/* -------------------------------------------------- */}
      <View style={styles.header}>
        <Text style={styles.title}>
          Welcome to Coffee {theme.brandName?.name || "Rider"}
        </Text>

        <Text style={styles.text}>
          Coffee {theme.brandName?.name || "Rider"} helps riders, drivers and
          walkers discover great places to stop, meet and ride to — all shown
          directly on the map.
        </Text>

        <Text style={styles.subTitle}>
          You are currently using the app as a{" "}
          <Text style={styles.role}>{role}</Text> user.
        </Text>
      </View>

      {/* -------------------------------------------------- */}
      {/* MAP CONTROLS                                      */}
      {/* -------------------------------------------------- */}
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Map controls</Text>
        <View style={styles.controlRow}>
          <MaterialCommunityIcons
            name="crosshairs-gps"
            size={22}
            color="#2196F3"
            style={styles.controlIcon}
          />
          <Text style={styles.controlText}>
            <Text style={styles.controlLabel}>Re-centre</Text> — moves the map
            back to your current location and resets orientation to north-up.
          </Text>
        </View>
        <View style={styles.controlRow}>
          <MaterialCommunityIcons
            name="crosshairs-gps"
            size={22}
            color={theme.colors.danger}
            style={styles.controlIcon}
          />
          <Text style={styles.controlText}>
            <Text style={styles.controlLabel}>Stop Sharing (while on a ride)</Text> — when a group ride is active, this button turns red. Tapping it asks you to confirm ending the ride and immediately stops live location sharing.
          </Text>
        </View>
        <View style={styles.controlRow}>
          <MaterialCommunityIcons
            name="navigation"
            size={22}
            color="#2196F3"
            style={styles.controlIcon}
          />
          <Text style={styles.controlText}>
            <Text style={styles.controlLabel}>Follow Me</Text> — tapping this icon keeps the map
            centred on you as you move. Tap it again to stop following. With no planned route,
            Follow Me can record your journey for saving afterwards.
          </Text>
        </View>
        <View style={styles.controlRow}>
          <MaterialCommunityIcons
            name="navigation"
            size={22}
            color={theme.colors.danger}
            style={styles.controlIcon}
          />
          <Text style={styles.controlText}>
            <Text style={styles.controlLabel}>Follow Me (Long press)</Text> — long press the navigation icon for 2 quick actions: if Follow Me is off, it builds a route to your saved home and starts Follow Me; if Follow Me is already on, it opens your current route in your native maps app.
          </Text>
        </View>
        <View style={styles.controlRow}>
          <MaterialCommunityIcons
            name="image-filter-center-focus-strong"
            size={22}
            color="#2196F3"
            style={styles.controlIcon}
          />
          <Text style={styles.controlText}>
            <Text style={styles.controlLabel}>Mini map (group rides)</Text> — tap the mini map to open the fullscreen group overview modal, then tap X to close.
          </Text>
        </View>
        <View style={styles.controlRow}>
          <MaterialCommunityIcons
            name="fullscreen"
            size={22}
            color="#2196F3"
            style={styles.controlIcon}
          />
          <Text style={styles.controlText}>
            <Text style={styles.controlLabel}>Directions panel (long press)</Text> — while navigating, long press the turn instruction panel to open it fullscreen. Tap anywhere to close fullscreen.
          </Text>
        </View>
        <Text style={styles.sectionTitle}>Map actions</Text>
        <View style={styles.legendRow}>
          <SvgPin {...markerStyles.cr} size={24} />
          <Text style={styles.legendText}>
            <Text style={styles.controlLabel}>Place cards</Text> — Tap a marker to see its details,
            photos, suitability and amenities. Eligible users can add photos or mark a Coffee Rider place as visited.
            If no route is mapped, a route can be prepared automatically. Opening or closing another place card keeps your current route.
          </Text>
        </View>
        <View style={styles.legendRow}>
          <View style={styles.waypointPin}></View>
          <Text style={styles.legendText}>
            <Text style={styles.controlLabel}>Quick routing</Text> — Long press a marker or map location to add it as a destination, waypoint or start point. Motorcycle routes can also use Create round trip. The map menu may offer Add new place here when available.
          </Text>
        </View>
        <Text style={styles.subText}>
          <Text style={styles.controlLabel}>Route actions:</Text> When a place card is open, use Add Stop to add a different place to the current route. Save, Invite To Ride and Start Ride are available when your account and route permit them. Close the card to see Clear, Save, Invite To Ride and Start Ride on the map.
        </Text>
      </View>

      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Searching for places</Text>
        <Text style={styles.bullet}>
          Enter part of a name or address in the search bar. Coffee Rider matches words even when entered in a different order, such as Bunyan John. A single exact match opens its place card; multiple matches are shown on the map.
        </Text>
        <Text style={styles.bullet}>
          When offered, choose Search Google to look for more places. Google search is optional and available to Pro and admin accounts where the service is available. A loading indicator appears while the search runs.
        </Text>
        <Text style={styles.bullet}>
          A Google result linked to an existing Coffee Rider place opens the Coffee Rider listing. Nearby businesses that cannot be confidently matched remain separate.
        </Text>
        <Text style={styles.bullet}>
          Search results still respect your filters. If a place is missing, check the selected categories, amenities and visited filters, or clear the filters and search again.
        </Text>
      </View>

      {/* -------------------------------------------------- */}
      {/* MAP MARKERS                                        */}
      {/* -------------------------------------------------- */}
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Map markers</Text>

        <View style={styles.legendRow}>
          <SvgPin {...markerStyles.cr} size={34} />
          <Text style={styles.legendText}>
            Coffee Rider places — community listings shown when they match the current search and filters.
          </Text>
        </View>

        <Text style={styles.subText}>
          <Text style={styles.controlLabel}>Search results:</Text> Coffee Rider and Google places use different marker styles. Matching Coffee Rider listings take priority over linked Google results.
        </Text>

        <View style={styles.legendRow}>
          <SvgPin {...markerStyles.searchGooglePartial} size={34} />
          <Text style={styles.legendText}>
            <Text style={styles.controlLabel}>Google search results</Text> — Google Places found in your search.
          </Text>
        </View>
      </View>

      {/* -------------------------------------------------- */}
      {/* ROUTE OPTIMIZATION                                 */}
      {/* -------------------------------------------------- */}
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Route optimization</Text>

        <Text style={styles.subText}>
          Tap the route button on the search bar to choose a route type and road preferences. Options depend on your travel profile.
        </Text>

        <Text style={styles.bullet}>
          <Text style={styles.controlLabel}>Fastest</Text> — Prioritises travel time for rider and driver routes.
        </Text>

        <Text style={styles.bullet}>
          <Text style={styles.controlLabel}>Shortest</Text> — Prioritises distance where available.
        </Text>

        <Text style={styles.bullet}>
          <Text style={styles.controlLabel}>Curvy</Text> — Adjust Twisty and Undulating levels to choose windingness and hilliness for rider and driver routes.
        </Text>

        <Text style={styles.bullet}>
          <Text style={styles.controlLabel}>Quietest and Recommended</Text> — Available for walking or cycling profiles, alongside Shortest where supported.
        </Text>

        <Text style={styles.bullet}>
          <Text style={styles.controlLabel}>Avoid</Text> — Choose from the available options for motorways, toll roads, unpaved roads and ferries. Available choices depend on your travel mode.
        </Text>

        <Text style={[styles.subText, { marginTop: 12 }]}>
          <Text style={styles.controlLabel}>Waypoints:</Text> Add stops from a place card or by long pressing the map. Expand the waypoint list to reorder or remove stops. Changing stops recalculates the route.
        </Text>

        <Text style={[styles.subText, { marginTop: 12 }]}>
          <Text style={styles.controlLabel}>Route Information:</Text> When you create a route, the waypoints panel shows the total distance and estimated time remaining to your destination. During navigation (Follow Me active), the blue direction box at the top shows distance to the next turn and total remaining distance and time below the turn instruction.
        </Text>
      </View>

      {capabilities.canAccessSavedRoutes && (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Routes and rides</Text>
          <Text style={styles.bullet}>
            Use the Routes tab to view saved routes or switch to recorded rides. Sort and filter routes, then select one to display it on the map.
          </Text>
          <Text style={styles.bullet}>
            Use Save to keep a planned route. Depending on your access, you can share routes privately, with a group, or publicly.
          </Text>
        </View>
      )}

      {/* -------------------------------------------------- */}
      {/* Place Categories                                   */}
      {/* -------------------------------------------------- */}
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Place categories</Text>
          <Text style={styles.controlText}>
            <Text style={styles.controlLabel}>Place Icons</Text> — different icons will appear in the markers to identify the category of each place.
          </Text>
        <View style={styles.legendRow}>
          <MaterialCommunityIcons name="coffee" size={22} color="#2196F3" />
          <Text style={styles.legendText}>Cafés and coffee stops</Text>
        </View>

        <View style={styles.legendRow}>
          <MaterialCommunityIcons name="silverware-fork-knife" size={22} color="#2196F3" />
          <Text style={styles.legendText}>Restaurants and food venues</Text>
        </View>

        <View style={styles.legendRow}>
          <MaterialCommunityIcons name="beer" size={22} color="#2196F3" />
          <Text style={styles.legendText}>Pubs and bars</Text>
        </View>

        <View style={styles.legendRow}>
          <MaterialCommunityIcons name="motorbike" size={22} color="#2196F3" />
          <Text style={styles.legendText}>Bike/Scooter garages and service centres</Text>
        </View>

        <View style={styles.legendRow}>
          <MaterialCommunityIcons name="gas-station" size={22} color="#2196F3" />
          <Text style={styles.legendText}>Fuel stations</Text>
        </View>

        <View style={styles.legendRow}>
          <MaterialCommunityIcons name="parking" size={22} color="#2196F3" />
          <Text style={styles.legendText}>Parking areas</Text>
        </View>

        <View style={styles.legendRow}>
          <MaterialCommunityIcons name="forest" size={22} color="#2196F3" />
          <Text style={styles.legendText}>Scenic viewpoints and stops</Text>
        </View>
      </View>

      {/* -------------------------------------------------- */}
      {/* Place Amenities                                   */}
      {/* -------------------------------------------------- */}
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Place amenities</Text>
          <Text style={styles.controlText}>
            <Text style={styles.controlLabel}>Amenities Icons</Text> — different icons will appear in the markers 
            to identify the various different amenities that are available at the place you are viewing.
          </Text>
        <View style={styles.legendRow}>
          <MaterialCommunityIcons name="parking" size={22} color={theme.colors.accentMid} />
          <Text style={styles.legendText}>Has its own car park</Text>
        </View>

        <View style={styles.legendRow}>
          <MaterialCommunityIcons name="motorbike" size={22} color={theme.colors.accentMid} />
          <Text style={styles.legendText}>Parking suitable for bikes and scooters</Text>
        </View>

        <View style={styles.legendRow}>
          <MaterialCommunityIcons name="ev-station" size={22} color={theme.colors.accentMid} />
          <Text style={styles.legendText}>Has EV charging points</Text>
        </View>

        <View style={styles.legendRow}>
          <MaterialCommunityIcons name="toilet" size={22} color={theme.colors.accentMid} />
          <Text style={styles.legendText}>Has toilets on site</Text>
        </View>

        <View style={styles.legendRow}>
          <MaterialCommunityIcons name="dog-side" size={22} color={theme.colors.accentMid} />
          <Text style={styles.legendText}>Pet Friendly</Text>
        </View>

        <View style={styles.legendRow}>
          <MaterialCommunityIcons name="wheelchair" size={22} color={theme.colors.accentMid} />
          <Text style={styles.legendText}>Wheelchair accessible</Text>
        </View>

        <View style={styles.legendRow}>
          <MaterialCommunityIcons name="table-picnic" size={22} color={theme.colors.accentMid} />
          <Text style={styles.legendText}>Has outside seating</Text>
        </View>
      </View>

      {/* -------------------------------------------------- */}
      {/* FEATURE HINTS                                     */}
      {/* -------------------------------------------------- */}
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Feature notes</Text>

        {!capabilities.canCreateCrPlaces && (
          <Text style={styles.legendText}>
            • Adding places is available with eligible Pro or admin access.
          </Text>
        )}

        {!capabilities.canSaveRoutes && (
          <Text style={styles.legendText}>
            • Saving routes requires an eligible account.
          </Text>
        )}

        {capabilities.canCreateCrPlaces && (
          <Text style={styles.legendText}>
            • You can help grow Coffee Rider by adding new places.
          </Text>
        )}
      </View>

      {/* -------------------------------------------------- */}
      {/* GROUPS & SHARED ROUTES                             */}
      {/* -------------------------------------------------- */}
      {capabilities.canAccessGroups && (
        <View
          style={styles.section}
          onLayout={(e) => {
            sharedSectionY.current = e.nativeEvent.layout.y;
            if (section === "shared-location" && scrollRef.current && sharedSectionY.current != null) {
              scrollRef.current.scrollTo({ y: Math.max(sharedSectionY.current - 12, 0), animated: true });
            }
          }}
        >
          <Text style={styles.sectionTitle}>Groups & shared routes</Text>

          <Text style={styles.subText}>
            Groups let you organize rides with friends and share routes with your community.
          </Text>

          <Text style={styles.bullet}>
            <Text style={styles.controlLabel}>Create a Group</Text> — Use the Groups tab to create a group and search for people to invite.
          </Text>

          <Text style={styles.bullet}>
            <Text style={styles.controlLabel}>Manage Members</Text> — Add, remove, or manage members in your group. Group owners can accept or decline member requests.
          </Text>

          <Text style={styles.bullet}>
            <Text style={styles.controlLabel}>Share Routes</Text> — Save a route to your Saved Routes, then tap the Share button to choose visibility level and optionally share it with a specific group.
          </Text>

          <Text style={styles.subText}>
            <Text style={styles.controlLabel}>Route visibility levels:</Text>
          </Text>

          <Text style={styles.bullet}>
            <Text style={styles.controlLabel}>Private</Text> — Only you can see this route. Perfect for personal routes.
          </Text>

          <Text style={styles.bullet}>
            <Text style={styles.controlLabel}>Group</Text> — Share with members of a specific group. Group members can view and load this route.
          </Text>

          <Text style={styles.bullet}>
            <Text style={styles.controlLabel}>Public</Text> — Anyone in Coffee Rider can see this route. Great for suggesting popular routes.
          </Text>

          <Text style={styles.bullet}>
            <Text style={styles.controlLabel}>View Shared Routes</Text> — Select a group in the Groups tab to see all routes shared with that group. Tap any route to load it on the map.
          </Text>

          <Text style={[styles.subText, { marginTop: 16 }]}>
            <Text style={styles.controlLabel}>Real-time location sharing:</Text>
          </Text>

          <Text style={styles.subText}>
            Share your live ride location with other participants while you are on a group ride.
          </Text>

          <Text style={styles.bullet}>
            <Text style={styles.controlLabel}>Invite To Ride</Text> — From a planned route, use Invite To Ride to choose a group or group member. The invitation includes the route and proposed start time.
          </Text>

          <Text style={styles.bullet}>
            <Text style={styles.controlLabel}>Join a Ride</Text> — If a group ride is already active, open the shared route and tap Join Ride to appear to others. You can leave at any time.
          </Text>

          <Text style={styles.bullet}>
            <Text style={styles.controlLabel}>See Other Riders</Text> — During an active shared ride, the map can show other participants on that ride. Updates depend on location and network availability.
          </Text>

          <Text style={styles.bullet}>
            <Text style={styles.controlLabel}>End a Ride</Text> — Use End Ride & Stop Sharing to end your participation and stop sending your live location.
          </Text>

          <Text style={[styles.subText, { marginTop: 12 }]}>
            <Text style={styles.controlLabel}>Requirements:</Text> You must be signed in, a member of the selected group, and on a route shared to that group. Location access is required. On iOS, background location permission is needed for navigation updates while the screen is locked.
          </Text>

          <Text style={[styles.subText, { marginTop: 4 }]}>
            <Text style={styles.controlLabel}>Privacy:</Text> Ride location sharing applies to active group rides. Ending your ride stops the app sending your live ride location.
          </Text>

          <Text style={[styles.subText, { marginTop: 4 }]}>
            <Text style={styles.controlLabel}>Troubleshooting:</Text> If riders are not appearing: (1) confirm the ride is active, (2) ensure you are a group member, (3) check location permissions and GPS accuracy, (4) disable battery optimization for Coffee Rider on Android, and (5) verify network connectivity.
          </Text>

        </View>
      )}

      {/* -------------------------------------------------- */}
      {/* WHAT YOU CAN DO                                    */}
      {/* -------------------------------------------------- */}
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Guests - What you can do</Text>
          <>
            <Text style={styles.bullet}>• View Coffee Rider places on the map</Text>
            <Text style={styles.bullet}>• Search previously added Coffee Rider cafés and meeting spots</Text>
            <Text style={styles.bullet}>• View place details and ratings</Text>
          </>

        <Text style={styles.sectionTitle}>Standard Users - What you can do</Text>
          <>
            <Text style={styles.bullet}>• Everything a guest can do</Text>
            <Text style={styles.bullet}>• Plan routes and navigate, subject to the free route-planning limit</Text>
            <Text style={styles.bullet}>• Add ratings and comments</Text>
          </>

        <Text style={styles.sectionTitle}>Pro Users - What you can do</Text>
          <>
            <Text style={styles.bullet}>• Everything a Standard user can do</Text>
            <Text style={styles.bullet}>• Search Google for additional places where available</Text>
            <Text style={styles.bullet}>• Save and manage routes</Text>
            <Text style={styles.bullet}>• Share routes and rides with groups</Text>
            <Text style={styles.bullet}>• Add places and photos</Text>
          </>

        <Text style={styles.sectionTitle}>Admin Users - What you can do</Text>
          <>
            <Text style={styles.bullet}>• Full administrative access</Text>
            <Text style={styles.bullet}>• Manage places and users</Text>
            <Text style={styles.bullet}>• Moderate comments and ratings</Text>
          </>
      </View>

      {/* -------------------------------------------------- */}
      {/* LIMITS & FAIR USE                                 */}
      {/* -------------------------------------------------- */}
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Limits & fair use</Text>

        {role === "guest" && (
          <Text style={styles.subText}>
            • Guests can browse Coffee Rider places. Navigation requires an eligible signed-in account; Google search requires eligible Pro or admin access.
          </Text>
        )}

        {role !== "guest" && (
          <>
            <Text style={styles.subText}>
              • Available features depend on your account, subscription or trial, and region. Free route planning and Google searches have daily limits.
            </Text>
          </>
        )}
      </View>

      {/* -------------------------------------------------- */}
      {/* CALENDAR & EVENTS                                  */}
      {/* -------------------------------------------------- */}
      {capabilities.canCreateEvents && (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Calendar & events</Text>

          <Text style={styles.subText}>
            Create and organize events for your group rides and gatherings.
          </Text>

          <Text style={styles.bullet}>
            <Text style={styles.controlLabel}>Create an Event</Text> — Use the Calendar tab to create a new event. Add a title, date, time, location, and description. Events can be private, visible to your group, or public.
          </Text>

          <Text style={styles.bullet}>
            <Text style={styles.controlLabel}>Event Visibility</Text> — Choose who can see your event: Private (only you), Group (group members), or Public (all Coffee Rider users).
          </Text>

          <Text style={styles.bullet}>
            <Text style={styles.controlLabel}>Group Events</Text> — When creating an event, you can link it to one or more groups. All group members will see the event and can indicate interest or join.
          </Text>

          <Text style={styles.bullet}>
            <Text style={styles.controlLabel}>View Your Events</Text> — Check the Calendar tab to see upcoming events and group events you are invited to. Tap an event to see details and who is attending.
          </Text>

        </View>
      )}

      {/* -------------------------------------------------- */}
      {/* FEEDBACK / SUPPORT                                 */}
      {/* -------------------------------------------------- */}
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Feedback & support</Text>

        <Text style={styles.text}>
          Coffee Rider is in active beta. Bug reports and suggestions are always
          welcome.
        </Text>

        <Pressable
          onPress={() => Linking.openURL("mailto:support@coffee-rider.co.uk")}
        >
          <Text style={styles.link}>
            support@coffee-rider.co.uk
          </Text>
        </Pressable>
      </View>

      {/* -------------------------------------------------- */}
      {/* FOOTER                                            */}
      {/* -------------------------------------------------- */}
      <View style={styles.footer}>
        <Text style={styles.footerText}>
          Built by riders, for riders.
        </Text>
      </View>
    </ScrollView>
  );
}
