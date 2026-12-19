import theme from "@themes";
import { useState } from "react";
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";

const DISTANCES = [30, 50, 75, 100, 150, 200];
const DIRECTIONS = ["N", "E", "S", "W"];
const LEVELS = [{ id: "low", label: "Low" }, { id: "normal", label: "Medium" }, { id: "high", label: "High" }];

function Options({ title, options, value, onChange }) {
  return (
    <View style={styles.section}>
      <Text style={styles.label}>{title}</Text>
      <View style={styles.row}>
        {options.map((option) => {
          const selected = value === option.id;
          return (
            <Pressable key={option.id} accessibilityRole="radio" accessibilityState={{ selected }}
              onPress={() => onChange(option.id)} style={[styles.option, selected && styles.selected]}>
              <Text style={[styles.optionText, selected && styles.selectedText]}>{option.label}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export default function RoundTripOptions({ visible, unit, startTitle, loading, onClose, onCreate }) {
  const [distance, setDistance] = useState(50);
  const [direction, setDirection] = useState('N');
  const [windingness, setWindingness] = useState('normal');
  const [hilliness, setHilliness] = useState('normal');

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={() => { if (!loading) onClose(); }}>
      <View style={styles.overlay}>
        <View style={styles.sheet}>
          <Text style={styles.title}>Create Round Trip</Text>
          <Text style={styles.start} numberOfLines={2}>{startTitle}</Text>
          <ScrollView showsVerticalScrollIndicator={false}>
            <Options title={`Distance (${unit === 'metric' ? 'km' : 'miles'})`} options={DISTANCES.map(value => ({ id: value, label: String(value) }))} value={distance} onChange={setDistance} />
            <Options title="Direction" options={DIRECTIONS.map(value => ({ id: value, label: value }))} value={direction} onChange={setDirection} />
            <Options title="Twisty" options={LEVELS} value={windingness} onChange={setWindingness} />
            <Options title="Undulating" options={LEVELS} value={hilliness} onChange={setHilliness} />
          </ScrollView>
          <View style={styles.actions}>
            <Pressable accessibilityRole="button" disabled={loading} onPress={onClose} style={styles.cancel}>
              <Text style={styles.cancelText}>Cancel</Text>
            </Pressable>
            <Pressable accessibilityRole="button" disabled={loading} onPress={() => onCreate({ distance, direction, windingness, hilliness })} style={styles.create}>
              {loading ? (
                <View style={styles.loading} accessibilityRole="progressbar" accessibilityLabel="Generating route">
                  <ActivityIndicator color={theme.colors.primaryDark} />
                  <Text style={styles.createText} numberOfLines={1} adjustsFontSizeToFit>Generating route...</Text>
                </View>
              ) : <Text style={styles.createText}>Create routes</Text>}
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, justifyContent: "center", alignItems: "center", backgroundColor: "rgba(0,0,0,0.5)", padding: 16 },
  sheet: { width: "100%", maxWidth: 480, maxHeight: "90%", borderRadius: 8, padding: 20, backgroundColor: theme.colors.primaryDark },
  title: { color: theme.colors.text, fontSize: 20, fontWeight: "700", marginBottom: 8 },
  start: { color: theme.colors.textMuted, fontSize: 13 },
  section: { marginTop: 16 },
  label: { color: theme.colors.text, fontSize: 14, fontWeight: "600", marginBottom: 8 },
  row: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  option: { minWidth: 48, minHeight: 40, flexGrow: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 10, borderRadius: 6, backgroundColor: theme.colors.primaryMid },
  selected: { backgroundColor: theme.colors.accentMid },
  optionText: { color: theme.colors.text, fontWeight: "600" },
  selectedText: { color: theme.colors.primaryDark },
  actions: { flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: 10, marginTop: 20 },
  cancel: { paddingHorizontal: 14, paddingVertical: 12 },
  cancelText: { color: theme.colors.text },
  create: { minWidth: 130, minHeight: 44, flexShrink: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 16, borderRadius: 6, backgroundColor: theme.colors.accentMid },
  loading: { flexDirection: "row", alignItems: "center", gap: 8, maxWidth: "100%" },
  createText: { color: theme.colors.primaryDark, fontWeight: "700" },
});