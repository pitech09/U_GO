import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useWindowDimensions } from 'react-native';
import Colors from '@/constants/colors';

type DriverTab = 'home' | 'requests' | 'scheduled' | 'active' | 'history';

const tabs: Array<{
  key: DriverTab;
  label: string;
  icon: keyof typeof Ionicons.glyphMap;
  route: '/driver' | '/driver-offers' | '/driver-scheduled' | '/driver-active' | '/driver-history';
}> = [
  { key: 'home', label: 'Home', icon: 'map-outline', route: '/driver' },
  { key: 'requests', label: 'New Requests', icon: 'notifications-outline', route: '/driver-offers' },
  { key: 'scheduled', label: 'Scheduled', icon: 'calendar-outline', route: '/driver-scheduled' },
  { key: 'active', label: 'Active Trips', icon: 'car-outline', route: '/driver-active' },
  { key: 'history', label: 'History', icon: 'time-outline', route: '/driver-history' },
];

// Minimum touch target size in line with accessibility guidelines.
const TOUCH_TARGET = 48;

// Smaller screens cannot fit five icon+label tabs side by side without
// wrapping or overlapping, so the bar scrolls horizontally. Labels always
// stay on a single line and are never truncated.
export default function DriverTabBar({ active }: { active: DriverTab }) {
  const { width } = useWindowDimensions();
  const isCompact = width < 375;

  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.bar}
      style={{ backgroundColor: Colors.surface }}
    >
      {tabs.map(tab => {
        const selected = tab.key === active;
        return (
          <Pressable
            key={tab.key}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            accessibilityLabel={tab.label}
            style={[styles.tab, selected && styles.selectedTab]}
            hitSlop={10}
            onPress={() => router.replace(tab.route)}
          >
            <View style={styles.iconWrap}>
              <Ionicons
                name={tab.icon}
                size={isCompact ? 19 : 20}
                color={selected ? Colors.secondary : Colors.textLight}
              />
            </View>
            <Text
              style={[
                styles.label,
                isCompact && styles.compactLabel,
                selected && styles.selectedLabel,
              ]}
              numberOfLines={1}
            >
              {tab.label}
            </Text>
          </Pressable>
        );
      })}
      {/* Extra trailing space so the last tab can scroll to the centre of the screen. */}
      <View style={{ width: width / 2 }} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    alignItems: 'center',
    backgroundColor: Colors.surface,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: Colors.border,
    shadowColor: '#000',
    shadowOpacity: 0.1,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
    elevation: 3,
  },
  tab: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: 9,
    paddingVertical: 9,
    minHeight: TOUCH_TARGET,
    minWidth: TOUCH_TARGET,
    borderRadius: 11,
    backgroundColor: 'transparent',
  },
  selectedTab: {
    backgroundColor: Colors.primary,
  },
  iconWrap: {
    // Guarantees a square touch area around the icon even on dense screens.
    width: 26,
    height: 26,
    alignItems: 'center',
    justifyContent: 'center',
  },
  label: {
    fontSize: 11,
    fontFamily: 'Inter_600SemiBold',
    color: Colors.textLight,
    maxWidth: '100%',
  },
  compactLabel: {
    fontSize: 10,
  },
  selectedLabel: {
    color: Colors.secondary,
  },
});
