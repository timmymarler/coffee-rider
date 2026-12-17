import { Switch, Text, View } from 'react-native';

const OPTIONS = [
  ['speed', 'Speed and speed limit'],
  ['maneuver', 'Turn arrow and distance'],
  ['instruction', 'Written directions'],
  ['trip', 'Distance, time and ETA'],
];

export default function NavigationDisplayOptions({ preferences, onChange, disabled = false, textColor, accentColor }) {
  return OPTIONS.map(([key, label]) => (
    <View key={key} style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 48, gap: 12 }}>
      <Text style={{ color: textColor, flex: 1, fontSize: 14 }}>{label}</Text>
      <Switch
        value={preferences[key]}
        onValueChange={value => onChange(key, value)}
        disabled={disabled}
        accessibilityLabel={label}
        trackColor={{ true: accentColor }}
      />
    </View>
  ));
}