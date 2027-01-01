import React, { useState, useEffect, useRef } from 'react';
import {
  View, Text, Pressable, StyleSheet, Platform, Modal,
  ActivityIndicator, Dimensions, ScrollView, Linking, TextInput, LayoutAnimation,
} from 'react-native';
import { router } from 'expo-router';
import MapView, {
  Marker,
  Polyline,
  PROVIDER_DEFAULT,
  CartoTileLayer,
} from '@/components/MapView';
import * as Location from 'expo-location';
import { Ionicons, MaterialCommunityIcons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAuth } from '@/lib/auth-context';
import { apiRequest, authenticatedFetch, getApiUrl } from '@/lib/query-client';
import Colors from '@/constants/colors';
import Animated, { SlideInDown, FadeIn, FadeInUp, FadeInDown } from 'react-native-reanimated';
import * as Haptics from 'expo-haptics';
import type { Ride } from '@shared/schema';
import { startIncomingRideAlert, stopIncomingRideAlert } from '@/lib/sound-notifications';
import AppModal, { useAppModal } from '@/components/AppModal';
import DriverTabBar from '@/components/DriverTabBar';
import { connectRealtime } from '@/lib/realtime';

const { width } = Dimensions.get('window');
const LATITUDE_DELTA = 0.015;
const LONGITUDE_DELTA = LATITUDE_DELTA * (width / Dimensions.get('window').height);

// Waiting bottom sheet heights (collapsed / expanded).
const WAITING_SHEET_COLLAPSED_HEIGHT = 104;
const WAITING_SHEET_EXPANDED_HEIGHT = 340;

type DriverPhase = 'dashboard' | 'online' | 'ride_request' | 'navigating' | 'arrived' | 'in_ride';

export default function DriverScreen() {
  const insets = useSafeAreaInsets();
  const { user, logout, refreshUser } = useAuth();
  const mapRef = useRef<MapView>(null);
  const alertedRideIdsRef = useRef<Set<string>>(new Set());
  const previousAvailableRideIdsRef = useRef<Set<string>>(new Set());
  const activeRidesRef = useRef<Ride[]>([]);
  const activeRideRequestRef = useRef(false);
  const offersRequestRef = useRef(false);

  const [location, setLocation] = useState<{ lat: number; lng: number } | null>(null);
  const [permissionStatus, setPermissionStatus] = useState<string | null>(null);
  const [isOnline, setIsOnline] = useState(user?.isOnline || false);
  const [phase, setPhase] = useState<DriverPhase>('dashboard');
  const [pendingRides, setPendingRides] = useState<Ride[]>([]);
  const [scheduledRequests, setScheduledRequests] = useState<Ride[]>([]);
  const [activeRides, setActiveRides] = useState<Ride[]>([]);
  const [selectedRideId, setSelectedRideId] = useState<string | null>(null);
  const [earnings, setEarnings] = useState({ today: 0, total: user?.totalEarnings || 0, rides: user?.totalRides || 0 });
  const [rideHistory, setRideHistory] = useState<Ride[]>([]);
  const [loading, setLoading] = useState(false);
  const [togglingOnline, setTogglingOnline] = useState(false);
  const [vehicleEditOpen, setVehicleEditOpen] = useState(false);
  const [editSaving, setEditSaving] = useState(false);
  const [vehicleForm, setVehicleForm] = useState({
    make: '',
    model: '',
    year: '',
    color: '',
    plate: '',
    seatingCapacity: '',
  });
  const [waitingExpanded, setWaitingExpanded] = useState(false);
  const { showAlert, showActionSheet, modalProps } = useAppModal();

  const topInset = Platform.OS === 'web' ? 67 : insets.top;
  const bottomInset = Platform.OS === 'web' ? 34 : insets.bottom;

  useEffect(() => {
    requestLocation();
  }, []);

  // Restore the server-side availability state whenever the driver screen is
  // mounted again after visiting another driver tab.
  useEffect(() => {
    if (!user?.id || user.role !== 'driver') return;
    let cancelled = false;
    const restoreAvailability = async () => {
      try {
        const res = await apiRequest('GET', '/api/auth/me');
        const fresh = await res.json();
        if (cancelled || fresh?.id !== user.id) return;
        const online = fresh.isOnline === true;
        setIsOnline(online);
        setPhase(online ? 'online' : 'dashboard');
      } catch {
        // Keep the local state if the server is temporarily unavailable.
      }
    };
    void restoreAvailability();
    return () => { cancelled = true; };
  }, [user?.id]);

  useEffect(() => {
    return () => {
      stopIncomingRideAlert();
    };
  }, []);

  useEffect(() => {
    if (!user?.id) return;
    fetchRideHistory();
    checkActiveRide();
    refreshUser();
    if (isOnline) fetchScheduledRequests();

    const interval = setInterval(() => {
      checkActiveRide();
      fetchRideHistory();
      if (isOnline) {
        fetchPendingRides();
        fetchScheduledRequests();
      }
    }, 4000);

    return () => clearInterval(interval);
  }, [user?.id, isOnline]);

  useEffect(() => {
    if (!user?.id || user.role !== 'driver') return;
    let closed = false;
    let closeSocket: () => void = () => undefined;
    void connectRealtime(message => {
      if (!closed && message.type === 'ride_requested') void fetchPendingRides();
    }).then(close => { if (closed) close(); else closeSocket = close; });
    return () => { closed = true; closeSocket(); };
  }, [user?.id, user?.role, isOnline]);

  useEffect(() => {
    setEarnings({
      today: earnings.today,
      total: user?.totalEarnings || 0,
      rides: user?.totalRides || 0,
    });
  }, [user?.totalEarnings, user?.totalRides]);

  useEffect(() => {
    activeRidesRef.current = activeRides;
    if (activeRides.some((ride) => ride.rideType !== 'shared')) {
      stopIncomingRideAlert();
    }
  }, [activeRides]);

  useEffect(() => {
    if (location && user?.id) {
      updateServerLocation();
      const interval = setInterval(updateServerLocation, 8000);
      return () => clearInterval(interval);
    }
  }, [location, user?.id]);

  const requestLocation = async () => {
    if (Platform.OS === 'web') {
      try {
        navigator.geolocation.getCurrentPosition(
          (pos) => {
            setLocation({ lat: pos.coords.latitude, lng: pos.coords.longitude });
            setPermissionStatus('granted');
          },
          () => {
            // Keep web testing and Lesotho deployments inside the dispatch
            // area when browser geolocation is unavailable.
            setLocation({ lat: -28.8866, lng: 27.89915 });

            setPermissionStatus('granted');
          }
        );
      } catch {
        setLocation({ lat: -28.8866, lng: 27.89915 });
        setPermissionStatus('granted');
      }
      return;
    }

    const { status } = await Location.requestForegroundPermissionsAsync();
    setPermissionStatus(status);
    if (status !== 'granted') return;

    const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
    setLocation({ lat: loc.coords.latitude, lng: loc.coords.longitude });
  };

  const updateServerLocation = async () => {
    if (!user?.id || !location) return;
    try {
      await apiRequest('PUT', `/api/user/${user.id}/location`, location);
    } catch {}
  };

  const toggleOnline = async () => {
    if (!user?.id || togglingOnline) return;
    const newState = !isOnline;
    if (!newState && activeRidesRef.current.length > 0) {
      showAlert('Active trip', 'Complete your active trip before going offline.');
      return;
    }
    setTogglingOnline(true);
    try {
      if (newState && location) {
        await apiRequest('PUT', `/api/user/${user.id}/location`, location);
      }
      await apiRequest('PUT', `/api/user/${user.id}/online`, { isOnline: newState });
      setIsOnline(newState);
      if (newState) {
        setPhase('online');
        fetchPendingRides();
        fetchScheduledRequests();
      } else {
        setPhase('dashboard');
        alertedRideIdsRef.current.clear();
        previousAvailableRideIdsRef.current.clear();
        stopIncomingRideAlert();
      }
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    } catch (e: any) {
      showAlert('Error', 'Could not update status');
    } finally {
      setTogglingOnline(false);
    }
  };

  const saveVehicle = async () => {
    if (!user?.id) return;
    setEditSaving(true);
    try {
      const res = await apiRequest('PUT', `/api/user/${user.id}/vehicle`, {
        vehicleInfo: {
          make: vehicleForm.make.trim(), model: vehicleForm.model.trim(),
          year: vehicleForm.year.trim(), color: vehicleForm.color.trim(),
          plate: vehicleForm.plate.trim().toUpperCase(),
          seatingCapacity: Number(vehicleForm.seatingCapacity),
        },
      });
      const payload = await res.json();
      if (!res.ok) throw new Error(payload.message || 'Could not save vehicle details.');
      await refreshUser();
      setVehicleEditOpen(false);
      showAlert('Vehicle saved', 'Your vehicle details have been updated.');
    } catch (error: any) {
      showAlert('Vehicle update failed', error.message || 'Could not save vehicle details.');
    } finally {
      setEditSaving(false);
    }
  };

  const openVehicleEditor = () => {
    const vehicle = user?.vehicleInfo;
    setVehicleForm({
      make: vehicle?.make || '', model: vehicle?.model || '', year: vehicle?.year || '',
      color: vehicle?.color || '', plate: vehicle?.plate || '',
      seatingCapacity: vehicle?.seatingCapacity?.toString() || '',
    });
    setVehicleEditOpen(true);
  };

  const fetchPendingRides = async () => {
    if (!user?.id || offersRequestRef.current) return;
    offersRequestRef.current = true;
    try {
      const baseUrl = getApiUrl();
      // Read this driver's dispatched offers, rather than the global request
      // list. This is important for scheduled bookings and capacity filtering.
      const url = new URL(`/api/rides/driver/${user?.id}/offers`, baseUrl);
      const res = await authenticatedFetch(url.toString(), { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      const rides = Array.isArray(data) ? data : [];
      // Scheduled offers are visible in New Requests, but stay out of the
      // immediate home popup and its sound alert.
      const immediateRides = rides.filter((ride: Ride) => !ride.scheduledAt);
      setPendingRides(immediateRides);

      // Scheduled offers use the same delivery path as immediate offers. They
      // stay out of the immediate card but remain eligible for alerting.
      const availableIds = new Set(rides.map((ride: Ride) => ride.id));
      const hasNewRide = [...availableIds].some(
        rideId => !previousAvailableRideIdsRef.current.has(rideId)
      );

      alertedRideIdsRef.current = availableIds;
      previousAvailableRideIdsRef.current = availableIds;

      const hasActivePrivateRide = activeRidesRef.current.some(
        (ride) => ride.rideType !== 'shared'
      );

      // Drivers on a private ride must not be disturbed by new-request audio.
      // The dispatch service also excludes them, but this client-side guard
      // protects against stale requests already present in the polling result.
      if (hasActivePrivateRide) {
        stopIncomingRideAlert();
        return;
      }

      if (isOnline && hasNewRide) {
        console.info('[RideNotification]', JSON.stringify({
          stage: 'notification_handler',
          driverId: user.id,
          offerIds: [...availableIds],
          handledAt: Date.now(),
        }));
        startIncomingRideAlert();
      }

      if (availableIds.size === 0) {
        stopIncomingRideAlert();
      }
    } catch {
      // Preserve the last known offers during a temporary network failure.
    } finally {
      offersRequestRef.current = false;
    }
  };

  const fetchScheduledRequests = async () => {
    if (!user?.id) return;
    try {
      const url = new URL(`/api/rides/driver/${user.id}/scheduled`, getApiUrl());
      const res = await authenticatedFetch(url.toString(), { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      setScheduledRequests(
        (Array.isArray(data) ? data : []).filter((ride: Ride) => !ride.driverId)
      );
    } catch {}
  };

  const checkActiveRide = async () => {
    if (!user?.id) return;
    if (activeRideRequestRef.current) return;
    activeRideRequestRef.current = true;
    try {
      const baseUrl = getApiUrl();
      const url = new URL(`/api/rides/driver/${user.id}/active`, baseUrl);
      const res = await authenticatedFetch(url.toString(), { cache: 'no-store' });
      if (!res.ok) return;
      const data: Ride[] = await res.json();
      if (Array.isArray(data) && data.length > 0) {
        setActiveRides(data);
        const selected = data.find(ride => ride.id === selectedRideId) ?? data[0];
        setSelectedRideId(selected.id);
        if (selected.status === 'arriving' || selected.status === 'accepted') setPhase('navigating');
        else if (selected.status === 'arrived') setPhase('arrived');
        else if (selected.status === 'in_progress') setPhase('in_ride');
      } else {
        setActiveRides([]);
        setSelectedRideId(null);
      }
    } catch {
      // Keep the last known active ride during a temporary network failure.
    } finally {
      activeRideRequestRef.current = false;
    }
  };

  const fetchRideHistory = async () => {
    if (!user?.id) return;
    try {
      const res = await apiRequest('GET', `/api/rides/driver/${user.id}`);
      const data = await res.json();
      setRideHistory(data);
      const todayEarnings = data
        .filter((r: Ride) => {
          if (r.status !== 'completed' || !r.completedAt) return false;
          const d = new Date(r.completedAt);
          const now = new Date();
          return d.toDateString() === now.toDateString();
        })
        .reduce((sum: number, r: Ride) => sum + (r.fare?.driverEarnings || 0), 0);
      setEarnings(prev => ({ ...prev, today: todayEarnings }));
    } catch {}
  };

  const acceptRide = async (rideId: string) => {
    if (!user?.id) return;
    setLoading(true);
    try {
      alertedRideIdsRef.current.clear();
      previousAvailableRideIdsRef.current.clear();
      stopIncomingRideAlert();

      const res = await apiRequest('PUT', `/api/rides/${rideId}/accept`, { driverId: user.id });
      const ride = await res.json();

      // Scheduled bookings are reservations, not an active pickup. Keep the
      // driver on the availability screen so they can continue receiving
      // immediate requests until the scheduled pickup window begins.
      if (ride.scheduledAt && new Date(ride.scheduledAt).getTime() > Date.now()) {
        setActiveRides(prev => prev.filter(activeRide => activeRide.id !== ride.id));
        setSelectedRideId(null);
        setPhase(isOnline ? 'online' : 'dashboard');
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        await fetchRideHistory();
        return;
      }

      setActiveRides(prev => [...prev, ride]);
      setSelectedRideId(ride.id);
      setPhase('navigating');
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);

      if (!ride.scheduledAt || new Date(ride.scheduledAt).getTime() <= Date.now()) {
        await apiRequest('PUT', `/api/rides/${rideId}/status`, { status: 'arriving' });
      }
    } catch (e: any) {
      const msg = e.message || 'Could not accept ride';
      showAlert('Error', msg);
    } finally {
      setLoading(false);
    }
  };

  const rejectRide = async (rideId: string) => {
    if (!user?.id) return;
    try {
      const res = await apiRequest('PUT', `/api/rides/${rideId}/reject`, { driverId: user.id });
      if (res.ok) {
        setPendingRides(prev => prev.filter(ride => ride.id !== rideId));
        setScheduledRequests(prev => prev.filter(ride => ride.id !== rideId));
        alertedRideIdsRef.current.delete(rideId);
        previousAvailableRideIdsRef.current.delete(rideId);
        stopIncomingRideAlert();
      } else {
        const body = await res.json().catch(() => ({ message: 'Request is no longer available' }));
        showAlert('Reject failed', body.message || 'Request is no longer available');
      }
    } catch (e: any) {
      showAlert('Reject failed', e.message || 'Could not reject request');
    }
  };

  const updateRideStatus = async (status: string, rideId: string = activeRides.find(r => r.id === selectedRideId)?.id || '') => {
    setLoading(true);
    try {
      const res = await apiRequest('PUT', `/api/rides/${rideId}/status`, { status });
      const updated = await res.json();
      setActiveRides(prev => prev.map(r => r.id === rideId ? updated : r));

      if (status === 'arrived') setPhase('arrived');
      else if (status === 'in_progress') setPhase('in_ride');
      else if (status === 'completed') {
        setPhase(isOnline ? 'online' : 'dashboard');
        setActiveRides([]);
        setSelectedRideId(null);
        fetchRideHistory();
        refreshUser();
        if (updated.fare) {
          setEarnings(prev => ({
            today: prev.today + updated.fare.driverEarnings,
            total: prev.total + updated.fare.driverEarnings,
            rides: prev.rides + 1,
          }));
        }
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      }
    } catch (e: any) {
      const msg = e.message || 'Could not update status';
      showAlert('Error', msg);
    } finally {
      setLoading(false);
    }
  };

  const openOptimizedActiveTripsRoute = () => {
    if (activeRides.length === 0) return;

    const stops = optimizeActiveTripStops(activeRides, location);
    const destination = stops[stops.length - 1];
    if (!destination) return;

    const params = new URLSearchParams({
      api: '1',
      destination: `${destination.lat},${destination.lng}`,
      travelmode: 'driving',
      dir_action: 'navigate',
    });

    if (location) {
      params.set('origin', `${location.lat},${location.lng}`);
    }

    const waypoints = stops.slice(0, -1);
    if (waypoints.length > 0) {
      params.set('waypoints', waypoints.map(stop => `${stop.lat},${stop.lng}`).join('|'));
    }

    Linking.openURL(`https://www.google.com/maps/dir/?${params.toString()}`);
  };

  if (permissionStatus === null) {
    return (
      <View style={[styles.loadingContainer, { backgroundColor: Colors.backgroundDark }]}>
        <ActivityIndicator size="large" color={Colors.primary} />
        <Text style={styles.loadingText}>Getting your location...</Text>
      </View>
    );
  }

  if (permissionStatus !== 'granted' && Platform.OS !== 'web') {
    return (
      <View style={[styles.loadingContainer, { backgroundColor: Colors.backgroundDark }]}>
        <Ionicons name="location-outline" size={48} color={Colors.textLight} />
        <Text style={styles.loadingText}>Location access is required to drive</Text>
        <Pressable style={styles.permBtn} onPress={requestLocation}>
          <Text style={styles.permBtnText}>Grant Permission</Text>
        </Pressable>
      </View>
    );
  }

  if (phase === 'dashboard' && !isOnline) {
    const hasRating = rideHistory.some(ride => Boolean(ride.review?.rating));
    const kycStatus = user?.kyc?.status ?? 'not_submitted';
    const kycLabel = kycStatus === 'not_submitted' ? 'Not submitted' : kycStatus === 'pending' ? 'Pending review' : kycStatus === 'approved' ? 'Approved' : 'Rejected';
    return (
      <View style={[styles.dashContainer, { paddingTop: topInset }]}>
        <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ paddingBottom: bottomInset + 24 }}>
          <View style={styles.dashHeader}>
            <View>
              <Text style={styles.dashGreeting}>Welcome back,</Text>
              <Text style={styles.dashName}>{user?.fullName || 'Driver'}</Text>
            </View>
            <View style={styles.headerActions}>
              <Pressable
                style={styles.switchModeBtn}
                onPress={() => router.replace('/rider')}
              >
                <Ionicons name="person" size={16} color="#007AFF" />
                <Text style={styles.switchModeText}>Ride</Text>
              </Pressable>
              <Pressable
                style={styles.profileBtn}
                onPress={() => {
                  const actions: { label: string; icon: string; iconColor?: string; onPress: () => void; destructive?: boolean }[] = [];
                  if (user?.role === 'admin') {
                    actions.push({ label: 'Admin Panel', icon: 'settings', iconColor: Colors.accent, onPress: () => router.replace('/admin') });
                  }
                  actions.push({ label: 'Switch to Rider', icon: 'person', onPress: () => router.replace('/rider') });
                  actions.push({ label: 'Log Out', icon: 'log-out-outline', destructive: true, onPress: () => { logout(); router.replace('/'); } });
                  showActionSheet('Account', actions);
                }}
              >
                <Ionicons name="person-circle-outline" size={32} color={Colors.textLight} />
              </Pressable>
            </View>
          </View>

          <DriverTabBar active="home" />

          <View style={styles.earningsCard}>
            <Text style={styles.earningsLabel}>Today&apos;s Earnings</Text>
            <Text style={styles.earningsAmount}>M{earnings.today.toFixed(2)}</Text>
            <View style={styles.earningsRow}>
              <View style={styles.earningsStat}>
                <Text style={styles.earningsStatValue}>M{earnings.total.toFixed(2)}</Text>
                <Text style={styles.earningsStatLabel}>Total Earnings</Text>
              </View>
              <View style={styles.earningsDivider} />
              <View style={styles.earningsStat}>
                <Text style={styles.earningsStatValue}>{earnings.rides}</Text>
                <Text style={styles.earningsStatLabel}>Completed Rides</Text>
              </View>
              <View style={styles.earningsDivider} />
              <View style={styles.earningsStat}>
                <Text style={styles.earningsStatValue}>{hasRating && user?.rating != null ? user.rating.toFixed(1) : 'Not rated'}</Text>
                <Text style={styles.earningsStatLabel}>Rating</Text>
              </View>
            </View>
          </View>

          <Pressable
            style={({ pressed }) => [styles.goOnlineBtn, pressed && styles.btnPressed]}
            onPress={toggleOnline}
            disabled={togglingOnline}
          >
            {togglingOnline ? <ActivityIndicator color={Colors.secondary} /> : <Ionicons name="power" size={24} color={Colors.secondary} />}
            <Text style={styles.goOnlineBtnText}>{togglingOnline ? 'Updating...' : 'Go Online'}</Text>
          </Pressable>

          {user?.vehicleInfo && (
            <Pressable style={styles.vehicleCard} onPress={openVehicleEditor} accessibilityRole="button">
              <Ionicons name="car" size={24} color={Colors.primary} />
              <View style={styles.vehicleInfo}>
                <Text style={styles.vehicleTitle}>
                  {user.vehicleInfo.year} {user.vehicleInfo.make} {user.vehicleInfo.model}
                </Text>
                <Text style={styles.vehicleSub}>
                  {user.vehicleInfo.color} | {user.vehicleInfo.plate}
                </Text>
                <Text style={styles.vehicleMeta}>Seats: {user.vehicleInfo.seatingCapacity ?? 'Not specified'} · Tap to edit</Text>
              </View>
              <Ionicons name="chevron-forward" size={20} color={Colors.textLight} />
            </Pressable>
          )}

          <Pressable style={styles.verificationButton} onPress={() => router.push('/driver-verification' as never)}>
            <View style={[styles.verificationIcon, { backgroundColor: kycStatus === 'approved' ? 'rgba(34,197,94,0.16)' : kycStatus === 'rejected' ? 'rgba(239,68,68,0.16)' : 'rgba(244,163,64,0.16)' }]}>
              <Ionicons name={kycStatus === 'approved' ? 'checkmark-circle' : kycStatus === 'rejected' ? 'alert-circle' : 'shield-checkmark-outline'} size={20} color={kycStatus === 'approved' ? Colors.success : kycStatus === 'rejected' ? Colors.error : Colors.warning} />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={styles.verificationTitle}>Vehicle & KYC verification</Text>
              <Text style={styles.verificationSub}>{kycLabel}{kycStatus === 'rejected' && user?.kyc?.rejectionReason ? ` · ${user.kyc.rejectionReason}` : ''}</Text>
            </View>
            <Ionicons name="chevron-forward" size={20} color={Colors.textLight} />
          </Pressable>

          {earnings.rides === 0 && (
            <View style={styles.emptyState}>
              <Ionicons name="sparkles-outline" size={24} color={Colors.primary} />
              <Text style={styles.emptyTitle}>Your first ride is waiting</Text>
              <Text style={styles.emptyText}>Completed rides and earnings will appear here after your first trip.</Text>
            </View>
          )}

          {rideHistory.filter(ride => ride.scheduledAt && !['completed', 'cancelled', 'no_drivers_available'].includes(ride.status)).length > 0 && (
            <View style={styles.scheduledDriverSection}>
              <View style={styles.scheduledDriverHeader}><Ionicons name="calendar" size={18} color={Colors.primary} /><Text style={styles.scheduledDriverTitle}>Your scheduled trips</Text></View>
              {rideHistory.filter(ride => ride.scheduledAt && !['completed', 'cancelled', 'no_drivers_available'].includes(ride.status)).slice(0, 4).map(ride => (
                <View key={ride.id} style={styles.scheduledDriverCard}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.scheduledDriverTime}>{new Date(ride.scheduledAt!).toLocaleString()}</Text>
                    <Text style={styles.scheduledDriverRoute} numberOfLines={1}>{ride.pickup.address} → {ride.dropoff.address}</Text>
                    <Text style={styles.scheduledDriverMeta}>{ride.serviceType === 'parcel' ? `Parcel · ${ride.parcel?.weightKg} kg` : `${ride.rideType === 'shared' ? 'Shared' : 'Private'} · ${ride.passengerCount || 1} passenger(s)`}</Text>
                  </View>
                  <Text style={styles.scheduledDriverFare}>M{ride.fare?.driverEarnings.toFixed(2) ?? '0.00'}</Text>
                </View>
              ))}
            </View>
          )}

          {rideHistory.length > 0 && (
            <View style={styles.historySection}>
              <Text style={styles.historyTitle}>Ride History & Reviews</Text>
              {rideHistory.slice(0, 5).map((ride) => (
                <View key={ride.id} style={styles.historyItem}>
                  <View style={styles.historyIcon}>
                    <Ionicons
                      name={ride.status === 'completed' ? 'checkmark-circle' : 'close-circle'}
                      size={20}
                      color={ride.status === 'completed' ? Colors.success : Colors.error}
                    />
                  </View>
                  <View style={styles.historyDetails}>
                    <Text style={styles.historyRoute} numberOfLines={1}>
                      {ride.pickup.address} → {ride.dropoff.address}
                    </Text>
                    <Text style={styles.historyTime}>
                      {new Date(ride.createdAt).toLocaleDateString()}
                    </Text>
                    {ride.review && (
                      <>
                        <Text style={styles.historyReviewRating}>{'★'.repeat(ride.review.rating)}{'☆'.repeat(5 - ride.review.rating)} · {ride.review.rating}/5</Text>
                        {ride.review.comment && <Text style={styles.historyReviewComment} numberOfLines={2}>{ride.review.comment}</Text>}
                      </>
                    )}
                  </View>
                  {ride.fare && (
                    <Text style={styles.historyEarning}>
                      +M{ride.fare.driverEarnings.toFixed(2)}
                    </Text>
                  )}
                </View>
              ))}
            </View>
          )}

          <View style={styles.compSection}>
            <Text style={styles.compTitle}>Your Compensation</Text>
            <View style={styles.compCard}>
              <View style={styles.compRow}>
                <Text style={styles.compLabel}>Your share</Text>
                <Text style={styles.compValue}>88%</Text>
              </View>
              <View style={styles.compBar}>
                <View style={[styles.compFill, { width: '88%' }]} />
              </View>
              <Text style={styles.compNote}>
                You keep 88% of every fare - higher than industry average
              </Text>
            </View>
          </View>
        </ScrollView>
        <AppModal {...modalProps} />
        <Modal visible={vehicleEditOpen} transparent animationType="slide" onRequestClose={() => setVehicleEditOpen(false)}>
          <View style={styles.modalBackdrop}>
            <View style={styles.vehicleModal}>
              <View style={styles.modalHeader}><Text style={styles.modalTitle}>Vehicle details</Text><Pressable onPress={() => setVehicleEditOpen(false)}><Ionicons name="close" size={24} color={Colors.textLight} /></Pressable></View>
              {(['make', 'model', 'year', 'color', 'plate', 'seatingCapacity'] as const).map(field => (
                <TextInput key={field} value={vehicleForm[field]} onChangeText={value => setVehicleForm(prev => ({ ...prev, [field]: value }))} placeholder={field === 'seatingCapacity' ? 'Passenger seats' : field[0].toUpperCase() + field.slice(1)} placeholderTextColor={Colors.textLight} keyboardType={field === 'year' || field === 'seatingCapacity' ? 'numeric' : 'default'} autoCapitalize={field === 'plate' ? 'characters' : 'words'} style={styles.vehicleInput} />
              ))}
              <Pressable style={styles.saveVehicleButton} onPress={saveVehicle} disabled={editSaving}>{editSaving ? <ActivityIndicator color={Colors.secondary} /> : <Text style={styles.goOnlineBtnText}>Save vehicle</Text>}</Pressable>
            </View>
          </View>
        </Modal>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      {location && (
        <MapView
          ref={mapRef}
          style={StyleSheet.absoluteFillObject}
          provider={PROVIDER_DEFAULT}
          mapType={Platform.OS === 'android' ? 'none' : 'standard'}
          initialRegion={{
            latitude: location.lat,
            longitude: location.lng,
            latitudeDelta: LATITUDE_DELTA,
            longitudeDelta: LONGITUDE_DELTA,
          }}
          showsUserLocation
          showsMyLocationButton={false}
        >
          <CartoTileLayer />

          {activeRides.map(ride => (
            <React.Fragment key={ride.id}>
              <Polyline
                coordinates={[
                  { latitude: ride.pickup.lat, longitude: ride.pickup.lng },
                  { latitude: ride.dropoff.lat, longitude: ride.dropoff.lng },
                ]}
                strokeColor={ride.id === selectedRideId ? Colors.primary : Colors.accent}
                strokeWidth={ride.id === selectedRideId ? 5 : 3}
              />
              <Marker
                coordinate={{
                  latitude: ride.pickup.lat,
                  longitude: ride.pickup.lng,
                }}
                title={`${ride.riderName || 'Rider'} - ${ride.status}`}
              >
                <View style={styles.pickupMarker}>
                  <Ionicons name="person" size={14} color={Colors.textWhite} />
                </View>
              </Marker>
              <Marker
                coordinate={{
                  latitude: ride.dropoff.lat,
                  longitude: ride.dropoff.lng,
                }}
                title="Drop-off"
              >
                <View style={styles.dropoffMarker}>
                  <Ionicons name="flag" size={14} color={Colors.textWhite} />
                </View>
              </Marker>
            </React.Fragment>
          ))}

          {pendingRides.map(ride => (
            <Marker
              key={ride.id}
              coordinate={{ latitude: ride.pickup.lat, longitude: ride.pickup.lng }}
              title={ride.riderName || 'Rider'}
            >
              <View style={styles.rideRequestMarker}>
                <Ionicons name="person" size={12} color={Colors.textWhite} />
              </View>
            </Marker>
          ))}
        </MapView>
      )}

      {Platform.OS === 'android' && location && (
        <View
          style={{
            position: 'absolute',
            top: topInset + 60,
            alignSelf: 'center',
            zIndex: 9,
            backgroundColor: 'rgba(255,255,255,0.88)',
            paddingHorizontal: 9,
            paddingVertical: 5,
            borderRadius: 8,
          }}
        >
          <Text style={{ fontSize: 10, color: '#333' }}>
            © OpenStreetMap contributors © CARTO
          </Text>
        </View>
      )}

      {location && (
        <Pressable
          style={[styles.recenterButton, { top: topInset + 116 }]}
          accessibilityLabel="Recenter map on my location"
          onPress={() => mapRef.current?.animateToRegion({ latitude: location.lat, longitude: location.lng, latitudeDelta: LATITUDE_DELTA, longitudeDelta: LONGITUDE_DELTA }, 350)}
        >
          <Ionicons name="locate" size={21} color={Colors.secondary} />
        </Pressable>
      )}

      <View style={[styles.topBar, { top: topInset + 8 }]}>
        <Pressable
          style={[styles.onlineToggle, !isOnline && styles.offlineToggle]}
          onPress={toggleOnline}
          disabled={togglingOnline}
        >
          {togglingOnline ? <ActivityIndicator size="small" color={Colors.secondary} /> : <View style={[styles.onlineDot, !isOnline && styles.offlineDot]} />}
          <Text style={[styles.onlineText, !isOnline && styles.offlineText]}>
            {togglingOnline ? 'Updating...' : isOnline ? 'Online · Go Offline' : 'Offline · Go Online'}
          </Text>
        </Pressable>

        {activeRides.find(r => r.id === selectedRideId)?.fare && (
          <View style={styles.earningChip}>
            <Ionicons name="cash" size={16} color={Colors.primary} />
            <Text style={styles.earningChipText}>M{activeRides.find(r => r.id === selectedRideId)!.fare!.driverEarnings.toFixed(2)}</Text>
          </View>
        )}
      </View>

      <View style={[styles.driverTabs, { top: topInset + 56 }]}>
        <DriverTabBar active="home" />
      </View>

      {activeRides.length > 0 && (
        <View style={[styles.activeTripPanel, { top: topInset + 112 }]}>
          <View style={styles.activeTripHeading}>
            <Text style={styles.activeTripTitle}>Active trips</Text>
            <Text style={styles.activeTripCount}>{activeRides.length}</Text>
            <Pressable style={styles.optimizeRouteButton} onPress={openOptimizedActiveTripsRoute}>
              <Ionicons name="navigate" size={15} color={Colors.secondary} />
              <Text style={styles.optimizeRouteText}>Optimize route</Text>
            </Pressable>
          </View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.activeTripList}>
            {activeRides.map(ride => (
              <Pressable
                key={ride.id}
                style={[styles.activeTripCard, ride.id === selectedRideId && styles.activeTripCardSelected]}
                onPress={() => {
                  setSelectedRideId(ride.id);
                  if (ride.status === 'arriving' || ride.status === 'accepted') setPhase('navigating');
                  else if (ride.status === 'arrived') setPhase('arrived');
                  else if (ride.status === 'in_progress') setPhase('in_ride');
                }}
              >
                <View style={styles.activeTripCardHeader}>
                  <Text style={styles.activeTripStatus}>{driverRideStatusLabel(ride.status)}</Text>
                  <Text style={styles.activeTripPassengers}>{ride.serviceType === 'parcel' ? 'Parcel' : `${ride.passengerCount || 1} pax`}</Text>
                </View>
                <Text style={styles.activeTripDetails} numberOfLines={2}>{ride.serviceType === 'parcel' ? `Parcel · ${ride.parcel?.weightKg} kg · ${ride.parcel?.lengthCm} × ${ride.parcel?.widthCm} × ${ride.parcel?.heightCm} cm` : `${ride.rideType === 'shared' ? 'Shared' : 'Private'} ride`}{ride.scheduledAt ? ` · Pickup ${new Date(ride.scheduledAt).toLocaleString()}` : ''}</Text>
                <Text style={styles.activeTripPickup} numberOfLines={1}>{ride.pickup.address}</Text>
                <View style={styles.activeTripRouteLine} />
                <View style={styles.activeTripDestinationRow}>
                  <Ionicons name="flag" size={14} color={Colors.warning} />
                  <Text style={styles.activeTripDestination} numberOfLines={2}>{ride.dropoff.address}</Text>
                </View>
                <View style={styles.activeTripFooter}>
                  <Text style={styles.activeTripEarnings}>M{ride.fare?.driverEarnings.toFixed(2) ?? '0.00'}</Text>
                  <Pressable
                    hitSlop={8}
                    onPress={openOptimizedActiveTripsRoute}
                  >
                    <Ionicons name="navigate-circle" size={26} color={Colors.primary} />
                  </Pressable>
                </View>
              </Pressable>
            ))}
          </ScrollView>
        </View>
      )}

      {phase === 'online' && scheduledRequests.length > 0 && (
        <Pressable
          style={[styles.scheduledRequestBanner, { top: topInset + (activeRides.length > 0 ? 280 : 112) }]}
          onPress={() => router.replace('/driver-offers')}
        >
          <View style={styles.scheduledRequestIcon}>
            <Ionicons name="calendar" size={18} color={Colors.secondary} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={styles.scheduledRequestTitle}>Scheduled ride request</Text>
            <Text style={styles.scheduledRequestText} numberOfLines={1}>
              {new Date(scheduledRequests[0].scheduledAt!).toLocaleString()} · Tap to review
            </Text>
          </View>
          <Ionicons name="chevron-forward" size={18} color={Colors.primary} />
        </Pressable>
      )}

      {phase === 'online' && pendingRides.length > 0 && (
        <Animated.View entering={SlideInDown.duration(400)} style={[styles.bottomCard, { paddingBottom: bottomInset + 16 }]}>
          <View style={styles.cardHandle} />
          <Text style={styles.cardTitle}>Ride Request</Text>

          {pendingRides.slice(0, 1).map(ride => (
            <View key={ride.id} style={styles.requestCard}>
              <View style={styles.requestRoute}>
                <View style={styles.routePoint}>
                  <View style={styles.greenDot} />
                  <Text style={styles.routeAddr} numberOfLines={1}>{ride.pickup.address}</Text>
                </View>
                <View style={styles.routeLine} />
                <View style={styles.routePoint}>
                  <View style={styles.orangeDot} />
                  <Text style={styles.routeAddr} numberOfLines={1}>{ride.dropoff.address}</Text>
                </View>
              </View>
              {ride.fare && (
                <View style={styles.requestFare}>
                  <View>
                    <Text style={styles.requestFareLabel}>Your earnings</Text>
                    <Text style={styles.requestFareAmount}>M{ride.fare.driverEarnings.toFixed(2)}</Text>
                  </View>
                  <View>
                    <Text style={styles.requestFareLabel}>Distance</Text>
                    <Text style={styles.requestDistance}>{ride.distance} KM</Text>
                  </View>
                </View>
              )}
              <Text style={styles.requestDetails}>{ride.serviceType === 'parcel' ? `Parcel delivery · ${ride.parcel?.weightKg} kg · ${ride.fare?.parcelMultiplier || 1} seat unit(s)` : `${ride.rideType === 'shared' ? 'Shared' : 'Private'} ride · ${ride.passengerCount || 1} passenger(s)`}{ride.scheduledAt ? ` · Pickup ${new Date(ride.scheduledAt).toLocaleString()}` : ''}</Text>
              <View style={styles.requestActions}>
                <Pressable
                  style={({ pressed }) => [styles.acceptBtn, pressed && styles.btnPressed, loading && styles.btnDisabled]}
                  onPress={() => acceptRide(ride.id)}
                  disabled={loading}
                >
                  {loading ? <ActivityIndicator size="small" color={Colors.secondary} /> : <Ionicons name="checkmark" size={20} color={Colors.secondary} />}
                  <Text style={styles.acceptBtnText}>{loading ? 'Processing...' : 'Accept Ride'}</Text>
                </Pressable>
                <Pressable
                  style={({ pressed }) => [styles.rejectRequestBtn, pressed && styles.btnPressed, loading && styles.btnDisabled]}
                  onPress={() => rejectRide(ride.id)}
                  disabled={loading}
                >
                  <Ionicons name="close" size={20} color="#E53935" />
                  <Text style={styles.rejectRequestText}>Reject</Text>
                </Pressable>
              </View>
            </View>
          ))}
        </Animated.View>
      )}

      {phase === 'online' && pendingRides.length === 0 && (
        <Animated.View
          entering={SlideInDown.duration(400)}
          style={[styles.bottomCard, styles.waitingSheet, { paddingBottom: bottomInset + 12, height: waitingExpanded ? WAITING_SHEET_EXPANDED_HEIGHT : WAITING_SHEET_COLLAPSED_HEIGHT }]}
        >
          <View style={styles.cardHandle} />
          <Pressable style={styles.waitingContent} onPress={() => {
            LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
            setWaitingExpanded(current => !current);
          }} accessibilityRole="button" accessibilityLabel="Expand ride request search status">
            <View style={styles.waitingStatusIcon}><ActivityIndicator size="small" color={Colors.primary} /></View>
            <View style={{ flex: 1 }}><Text style={styles.waitingText}>You&apos;re online</Text><Text style={styles.waitingSubtext}>Searching nearby for ride requests</Text></View>
            <Ionicons name={waitingExpanded ? 'chevron-down' : 'chevron-up'} size={20} color={Colors.textLight} />
          </Pressable>
          {waitingExpanded && <View style={styles.waitingExpanded}><Text style={styles.waitingExpandedText}>Your availability is active. New requests will appear here when dispatch sends one.</Text><Pressable style={styles.waitingManageButton} onPress={() => router.replace('/driver-offers')}><Text style={styles.waitingManageText}>View requests</Text><Ionicons name="arrow-forward" size={16} color={Colors.primary} /></Pressable></View>}
        </Animated.View>
      )}

      {phase === 'navigating' && selectedRideId && (
        <Animated.View entering={SlideInDown.duration(400)} style={[styles.bottomCard, { paddingBottom: bottomInset + 16 }]}>
          <View style={styles.cardHandle} />
          <View style={styles.rideStatusHeader}>
            <View style={[styles.statusIndicator, { backgroundColor: Colors.warning }]} />
            <Text style={styles.cardTitle}>Navigate to Pickup</Text>
          </View>
          <Text style={styles.rideAddress} numberOfLines={2}>{activeRides.find(r => r.id === selectedRideId)?.pickup.address}</Text>

          <View style={styles.actionRow}>
            <Pressable
              style={({ pressed }) => [styles.navBtn, pressed && styles.btnPressed]}
              onPress={() => {
                const ride = activeRides.find(r => r.id === selectedRideId);
                if (ride) openOptimizedActiveTripsRoute();
              }}
            >
              <Ionicons name="navigate" size={20} color={Colors.textWhite} />
              <Text style={styles.navBtnText}>Navigate</Text>
            </Pressable>
            <Pressable
              style={({ pressed }) => [styles.arrivedBtn, pressed && styles.btnPressed, loading && styles.btnDisabled]}
              onPress={() => updateRideStatus('arrived', selectedRideId)}
              disabled={loading}
            >
              <Ionicons name="flag" size={20} color={Colors.secondary} />
              <Text style={styles.arrivedBtnText}>I&apos;ve Arrived</Text>
            </Pressable>
          </View>
        </Animated.View>
      )}

      {phase === 'arrived' && selectedRideId && (
        <Animated.View entering={SlideInDown.duration(400)} style={[styles.bottomCard, { paddingBottom: bottomInset + 16 }]}>
          <View style={styles.cardHandle} />
          <View style={styles.rideStatusHeader}>
            <View style={[styles.statusIndicator, { backgroundColor: Colors.primary }]} />
            <Text style={styles.cardTitle}>Waiting for Rider</Text>
          </View>
          <Text style={styles.rideInfo}>
            {activeRides.find(r => r.id === selectedRideId)?.riderName || 'Rider'} has been notified of your arrival
          </Text>
          <Pressable
            style={({ pressed }) => [styles.startRideBtn, pressed && styles.btnPressed, loading && styles.btnDisabled]}
            onPress={() => updateRideStatus('in_progress', selectedRideId)}
            disabled={loading}
          >
            <Ionicons name="car" size={20} color={Colors.secondary} />
            <Text style={styles.startRideBtnText}>Start Ride</Text>
          </Pressable>
        </Animated.View>
      )}

      {phase === 'in_ride' && selectedRideId && (
        <Animated.View entering={SlideInDown.duration(400)} style={[styles.bottomCard, { paddingBottom: bottomInset + 16 }]}>
          <View style={styles.cardHandle} />
          <View style={styles.rideStatusHeader}>
            <View style={[styles.statusIndicator, { backgroundColor: Colors.success }]} />
            <Text style={styles.cardTitle}>Ride in Progress</Text>
          </View>

          <View style={styles.rideDestination}>
            <Ionicons name="flag" size={18} color={Colors.accent} />
            <Text style={styles.rideDestText} numberOfLines={2}>{activeRides.find(r => r.id === selectedRideId)?.dropoff.address}</Text>
          </View>

          <View style={styles.actionRow}>
            <Pressable
              style={({ pressed }) => [styles.navBtn, pressed && styles.btnPressed]}
              onPress={() => {
                const ride = activeRides.find(r => r.id === selectedRideId);
                if (ride) openOptimizedActiveTripsRoute();
              }}
            >
              <Ionicons name="navigate" size={20} color={Colors.textWhite} />
              <Text style={styles.navBtnText}>Navigate</Text>
            </Pressable>
            <Pressable
              style={({ pressed }) => [styles.completeBtn, pressed && styles.btnPressed, loading && styles.btnDisabled]}
              onPress={() => updateRideStatus('completed')}
              disabled={loading}
            >
              <Ionicons name="checkmark-circle" size={20} color={Colors.secondary} />
              <Text style={styles.completeBtnText}>Complete Ride</Text>
            </Pressable>
          </View>

          {activeRides.find(r => r.id === selectedRideId)?.fare && (
            <View style={styles.rideEarnings}>
              <Text style={styles.rideEarningsLabel}>You&apos;ll earn</Text>
              <Text style={styles.rideEarningsValue}>M{activeRides.find(r => r.id === selectedRideId)!.fare!.driverEarnings.toFixed(2)}</Text>
            </View>
          )}
        </Animated.View>
      )}
      <AppModal {...modalProps} />
    </View>
  );
}

type NavigationStop = {
  lat: number;
  lng: number;
  rideId: string;
  kind: 'pickup' | 'dropoff';
};

function optimizeActiveTripStops(
  rides: Ride[],
  location: { lat: number; lng: number } | null
): NavigationStop[] {
  const remaining = rides.map(ride => ({
    ride,
    pickedUp: ride.status === 'arrived' || ride.status === 'in_progress',
  }));
  const stops: NavigationStop[] = [];
  let current = location ?? {
    lat: rides[0].pickup.lat,
    lng: rides[0].pickup.lng,
  };

  while (remaining.length > 0) {
    let bestIndex = 0;
    let bestStop: NavigationStop | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;

    remaining.forEach((entry, index) => {
      const useDropoff = entry.pickedUp;
      const point = useDropoff ? entry.ride.dropoff : entry.ride.pickup;
      const distance = Math.pow(point.lat - current.lat, 2) + Math.pow(point.lng - current.lng, 2);

      if (distance < bestDistance) {
        bestDistance = distance;
        bestIndex = index;
        bestStop = {
          lat: point.lat,
          lng: point.lng,
          rideId: entry.ride.id,
          kind: useDropoff ? 'dropoff' : 'pickup',
        };
      }
    });

    if (!bestStop) break;
    const selectedStop = bestStop as NavigationStop;
    stops.push(selectedStop);
    current = { lat: selectedStop.lat, lng: selectedStop.lng };

    if (selectedStop.kind === 'pickup') {
      remaining[bestIndex].pickedUp = true;
    } else {
      remaining.splice(bestIndex, 1);
    }
  }

  return stops;
}

function driverRideStatusLabel(status: Ride['status']): string {
  if (status === 'in_progress') return 'In progress';
  if (status === 'arriving') return 'Heading to pickup';
  if (status === 'arrived') return 'At pickup';
  return status.charAt(0).toUpperCase() + status.slice(1);
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  loadingContainer: {
    flex: 1, justifyContent: 'center', alignItems: 'center', gap: 16,
  },
  loadingText: {
    fontSize: 16, fontFamily: 'Inter_500Medium', color: Colors.textLight,
  },
  permBtn: {
    backgroundColor: Colors.primary, paddingVertical: 14, paddingHorizontal: 28, borderRadius: 14, marginTop: 8,
  },
  permBtnText: {
    fontSize: 16, fontFamily: 'Inter_600SemiBold', color: Colors.secondary,
  },
  dashContainer: {
    flex: 1, backgroundColor: Colors.backgroundDark, paddingHorizontal: 20,
  },
  dashHeader: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingTop: 16, marginBottom: 24,
  },
  dashGreeting: {
    fontSize: 14, fontFamily: 'Inter_400Regular', color: Colors.textLight,
  },
  dashName: {
    fontSize: 24, fontFamily: 'Inter_700Bold', color: Colors.textWhite, marginTop: 2,
  },
  headerActions: {
    flexDirection: 'row', gap: 8, alignItems: 'center',
  },
  switchModeBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: 'rgba(0,122,255,0.12)',
    paddingHorizontal: 12, paddingVertical: 8, borderRadius: 12,
  },
  switchModeText: {
    fontSize: 13, fontFamily: 'Inter_600SemiBold', color: '#007AFF',
  },
  profileBtn: { padding: 4 },
  earningsCard: {
    backgroundColor: 'rgba(54, 214, 197, 0.08)', borderRadius: 20, padding: 24, marginBottom: 20,
    borderWidth: 1, borderColor: 'rgba(54, 214, 197, 0.15)',
  },
  earningsLabel: {
    fontSize: 14, fontFamily: 'Inter_500Medium', color: Colors.primary, marginBottom: 4,
  },
  earningsAmount: {
    fontSize: 44, fontFamily: 'Inter_700Bold', color: Colors.textWhite, marginBottom: 16,
  },
  earningsRow: {
    flexDirection: 'row', justifyContent: 'space-around',
  },
  earningsStat: { alignItems: 'center' },
  earningsStatValue: {
    fontSize: 18, fontFamily: 'Inter_700Bold', color: Colors.textWhite,
  },
  earningsStatLabel: {
    fontSize: 11, fontFamily: 'Inter_400Regular', color: Colors.textLight, marginTop: 2, textAlign: 'center',
  },
  earningsDivider: {
    width: 1, height: 30, backgroundColor: 'rgba(255,255,255,0.1)',
  },
  goOnlineBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10,
    backgroundColor: Colors.primary, paddingVertical: 18, borderRadius: 16, marginBottom: 20,
  },
  goOnlineBtnText: {
    fontSize: 18, fontFamily: 'Inter_700Bold', color: Colors.secondary,
  },
  vehicleCard: {
    flexDirection: 'row', alignItems: 'center', gap: 14, backgroundColor: 'rgba(255,255,255,0.05)',
    borderRadius: 16, padding: 16, marginBottom: 20,
  },
  vehicleInfo: { flex: 1 },
  vehicleTitle: {
    fontSize: 15, fontFamily: 'Inter_600SemiBold', color: Colors.textWhite,
  },
  vehicleSub: {
    fontSize: 13, fontFamily: 'Inter_400Regular', color: Colors.textLight, marginTop: 2,
  },
  vehicleMeta: { fontSize: 11, color: Colors.primary, marginTop: 5, fontFamily: 'Inter_500Medium' },
  verificationButton: {
    flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: 'rgba(54, 214, 197, 0.08)',
    borderRadius: 16, padding: 15, marginBottom: 20, borderWidth: 1, borderColor: 'rgba(54, 214, 197, 0.18)',
  },
  verificationTitle: { color: Colors.textWhite, fontFamily: 'Inter_600SemiBold', fontSize: 14 },
  verificationSub: { color: Colors.textLight, fontSize: 12, marginTop: 3 },
  verificationIcon: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  emptyState: { alignItems: 'center', backgroundColor: 'rgba(54, 214, 197, 0.06)', borderRadius: 16, padding: 18, marginBottom: 20, borderWidth: 1, borderColor: 'rgba(54, 214, 197, 0.14)' },
  emptyTitle: { color: Colors.textWhite, fontFamily: 'Inter_600SemiBold', fontSize: 15, marginTop: 8 },
  emptyText: { color: Colors.textLight, fontSize: 12, textAlign: 'center', lineHeight: 18, marginTop: 4 },
  modalBackdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.5)' },
  vehicleModal: { backgroundColor: Colors.surface, borderTopLeftRadius: 24, borderTopRightRadius: 24, padding: 20, paddingBottom: 32 },
  modalHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 },
  modalTitle: { color: Colors.text, fontSize: 20, fontFamily: 'Inter_700Bold' },
  vehicleInput: { minHeight: 48, borderWidth: 1, borderColor: Colors.border, borderRadius: 12, paddingHorizontal: 14, color: Colors.text, marginTop: 9, fontFamily: 'Inter_400Regular' },
  saveVehicleButton: { minHeight: 50, alignItems: 'center', justifyContent: 'center', backgroundColor: Colors.primary, borderRadius: 13, marginTop: 14 },
  scheduledDriverSection: { backgroundColor: 'rgba(54, 214, 197, 0.08)', borderRadius: 16, padding: 14, marginBottom: 20, gap: 8 },
  scheduledDriverHeader: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  scheduledDriverTitle: { color: Colors.textWhite, fontFamily: 'Inter_600SemiBold', fontSize: 14 },
  scheduledDriverCard: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: 'rgba(255,255,255,0.05)', borderRadius: 10, padding: 9 },
  scheduledDriverTime: { color: Colors.primary, fontFamily: 'Inter_600SemiBold', fontSize: 12 },
  scheduledDriverRoute: { color: Colors.textWhite, fontSize: 11, marginTop: 2 },
  scheduledDriverMeta: { color: Colors.textLight, fontSize: 10, marginTop: 2 },
  scheduledDriverFare: { color: Colors.textWhite, fontFamily: 'Inter_700Bold', fontSize: 13 },
  activeTripDetails: { color: Colors.textLight, fontSize: 11, lineHeight: 16, marginBottom: 5 },
  requestDetails: { color: Colors.textLight, fontSize: 12, lineHeight: 17, marginBottom: 10 },
  historySection: { marginBottom: 20 },
  historyTitle: {
    fontSize: 18, fontFamily: 'Inter_700Bold', color: Colors.textWhite, marginBottom: 12,
  },
  historyItem: {
    flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: 'rgba(255,255,255,0.05)',
    borderRadius: 14, padding: 14, marginBottom: 8,
  },
  historyIcon: {},
  historyDetails: { flex: 1 },
  historyRoute: {
    fontSize: 13, fontFamily: 'Inter_500Medium', color: Colors.textWhite,
  },
  historyTime: {
    fontSize: 12, fontFamily: 'Inter_400Regular', color: Colors.textLight, marginTop: 2,
  },
  historyEarning: {
    fontSize: 15, fontFamily: 'Inter_700Bold', color: Colors.primary,
  },
  historyReviewRating: { fontSize: 12, fontFamily: 'Inter_600SemiBold', color: Colors.primary, marginTop: 5 },
  historyReviewComment: { fontSize: 12, fontFamily: 'Inter_400Regular', color: Colors.textLight, marginTop: 3, lineHeight: 17 },
  compSection: { marginBottom: 20 },
  compTitle: {
    fontSize: 18, fontFamily: 'Inter_700Bold', color: Colors.textWhite, marginBottom: 12,
  },
  compCard: {
    backgroundColor: 'rgba(255,255,255,0.05)', borderRadius: 16, padding: 16,
  },
  compRow: {
    flexDirection: 'row', justifyContent: 'space-between', marginBottom: 10,
  },
  compLabel: {
    fontSize: 14, fontFamily: 'Inter_500Medium', color: Colors.textLight,
  },
  compValue: {
    fontSize: 20, fontFamily: 'Inter_700Bold', color: Colors.primary,
  },
  compBar: {
    height: 8, borderRadius: 4, backgroundColor: 'rgba(255,255,255,0.1)', marginBottom: 10,
  },
  compFill: {
    height: 8, borderRadius: 4, backgroundColor: Colors.primary,
  },
  compNote: {
    fontSize: 12, fontFamily: 'Inter_400Regular', color: Colors.textLight,
  },
  topBar: {
    position: 'absolute', left: 16, right: 16, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', zIndex: 10,
  },
  recenterButton: { position: 'absolute', right: 16, width: 44, height: 44, borderRadius: 22, backgroundColor: Colors.mapOverlay, alignItems: 'center', justifyContent: 'center', zIndex: 11, elevation: 4, shadowColor: '#000', shadowOpacity: 0.12, shadowRadius: 6, shadowOffset: { width: 0, height: 2 } },
  driverTabs: {
    position: 'absolute', left: 12, right: 12, zIndex: 10,
  },
  activeTripPanel: {
    position: 'absolute', left: 12, right: 12, zIndex: 9,
  },
  activeTripHeading: {
    flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 6,
  },
  optimizeRouteButton: {
    flexDirection: 'row', alignItems: 'center', gap: 4, marginLeft: 'auto',
    backgroundColor: Colors.primary, paddingHorizontal: 9, paddingVertical: 6, borderRadius: 10,
  },
  optimizeRouteText: {
    fontSize: 11, fontFamily: 'Inter_700Bold', color: Colors.secondary,
  },
  activeTripTitle: {
    fontSize: 14, fontFamily: 'Inter_700Bold', color: Colors.textWhite,
  },
  activeTripCount: {
    minWidth: 20, textAlign: 'center', paddingHorizontal: 5, paddingVertical: 2,
    borderRadius: 10, backgroundColor: Colors.primary, color: Colors.secondary,
    fontSize: 11, fontFamily: 'Inter_700Bold',
  },
  activeTripList: { gap: 10 },
  activeTripCard: {
    width: 238, backgroundColor: 'rgba(16, 29, 50, 0.94)', borderRadius: 16,
    padding: 12, borderWidth: 1, borderColor: 'rgba(255,255,255,0.15)',
  },
  activeTripCardSelected: { borderColor: Colors.primary, borderWidth: 2 },
  activeTripCardHeader: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8,
  },
  activeTripStatus: { fontSize: 11, fontFamily: 'Inter_700Bold', color: Colors.primary },
  activeTripPassengers: { fontSize: 11, fontFamily: 'Inter_500Medium', color: Colors.textLight },
  activeTripPickup: { fontSize: 12, fontFamily: 'Inter_500Medium', color: Colors.textWhite },
  activeTripRouteLine: { width: 1, height: 9, marginLeft: 4, backgroundColor: Colors.textLight },
  activeTripDestinationRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 6 },
  activeTripDestination: { flex: 1, fontSize: 12, fontFamily: 'Inter_600SemiBold', color: Colors.textWhite },
  activeTripFooter: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 8,
  },
  activeTripEarnings: { fontSize: 14, fontFamily: 'Inter_700Bold', color: Colors.primary },
  onlineToggle: {
    flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: 'rgba(52, 199, 89, 0.15)',
    paddingHorizontal: 16, paddingVertical: 10, borderRadius: 20, borderWidth: 1, borderColor: 'rgba(52, 199, 89, 0.3)',
  },
  offlineToggle: {
    backgroundColor: 'rgba(255, 59, 48, 0.15)', borderColor: 'rgba(255, 59, 48, 0.3)',
  },
  onlineDot: {
    width: 8, height: 8, borderRadius: 4, backgroundColor: Colors.driverOnline,
  },
  offlineDot: {
    backgroundColor: Colors.driverOffline,
  },
  onlineText: {
    fontSize: 14, fontFamily: 'Inter_600SemiBold', color: Colors.driverOnline,
  },
  offlineText: {
    color: Colors.driverOffline,
  },
  earningChip: {
    flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: Colors.mapOverlay,
    paddingHorizontal: 14, paddingVertical: 10, borderRadius: 20,
    shadowColor: '#000', shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.08, shadowRadius: 8, elevation: 4,
  },
  earningChipText: {
    fontSize: 15, fontFamily: 'Inter_700Bold', color: Colors.primary,
  },
  bottomCard: {
    position: 'absolute', bottom: 0, left: 0, right: 0, backgroundColor: Colors.surface,
    borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingHorizontal: 20, paddingTop: 12,
    shadowColor: '#000', shadowOffset: { width: 0, height: -4 }, shadowOpacity: 0.1, shadowRadius: 16, elevation: 10,
  },
  cardHandle: {
    width: 36, height: 4, borderRadius: 2, backgroundColor: Colors.border, alignSelf: 'center', marginBottom: 16,
  },
  cardTitle: {
    fontSize: 20, fontFamily: 'Inter_700Bold', color: Colors.text, marginBottom: 12,
  },
  requestCard: { gap: 14 },
  requestActions: { flexDirection: 'row', gap: 10 },
  requestRoute: { gap: 4 },
  routePoint: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  greenDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: Colors.primary },
  orangeDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: Colors.accent },
  routeLine: { width: 2, height: 12, backgroundColor: Colors.border, marginLeft: 4 },
  routeAddr: { fontSize: 14, fontFamily: 'Inter_500Medium', color: Colors.text, flex: 1 },
  requestFare: {
    flexDirection: 'row', justifyContent: 'space-between', backgroundColor: Colors.background,
    borderRadius: 14, padding: 14,
  },
  requestFareLabel: {
    fontSize: 12, fontFamily: 'Inter_400Regular', color: Colors.textLight,
  },
  requestFareAmount: {
    fontSize: 22, fontFamily: 'Inter_700Bold', color: Colors.primary,
  },
  requestDistance: {
    fontSize: 18, fontFamily: 'Inter_700Bold', color: Colors.text,
  },
  acceptBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
    backgroundColor: Colors.primary, paddingVertical: 16, borderRadius: 14,
  },
  rejectRequestBtn: {
    flex: 0.7, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6,
    backgroundColor: 'rgba(229, 57, 53, 0.1)', paddingVertical: 16, borderRadius: 14,
  },
  rejectRequestText: {
    fontSize: 15, fontFamily: 'Inter_600SemiBold', color: '#E53935',
  },
  acceptBtnText: {
    fontSize: 16, fontFamily: 'Inter_600SemiBold', color: Colors.secondary,
  },
  waitingContent: {
    flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 8, minHeight: 56,
  },
  waitingText: {
    fontSize: 15, fontFamily: 'Inter_700Bold', color: Colors.text,
  },
  waitingSubtext: { fontSize: 12, color: Colors.textLight, marginTop: 2 },
  waitingStatusIcon: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(54,214,197,0.14)' },
  waitingSheet: { overflow: 'hidden' },
  waitingExpanded: { borderTopWidth: 1, borderTopColor: Colors.border, paddingTop: 14, gap: 12 },
  waitingExpandedText: { color: Colors.textLight, fontSize: 13, lineHeight: 19 },
  waitingManageButton: { flexDirection: 'row', alignItems: 'center', gap: 6, alignSelf: 'flex-start', paddingVertical: 8 },
  waitingManageText: { color: Colors.primaryDark, fontFamily: 'Inter_700Bold', fontSize: 13 },
  rideStatusHeader: {
    flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 8,
  },
  statusIndicator: {
    width: 10, height: 10, borderRadius: 5,
  },
  rideAddress: {
    fontSize: 15, fontFamily: 'Inter_500Medium', color: Colors.text, marginBottom: 16,
  },
  rideInfo: {
    fontSize: 14, fontFamily: 'Inter_400Regular', color: Colors.textLight, marginBottom: 16,
  },
  actionRow: {
    flexDirection: 'row', gap: 12,
  },
  navBtn: {
    flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
    backgroundColor: Colors.secondary, paddingVertical: 14, borderRadius: 14,
  },
  navBtnText: {
    fontSize: 15, fontFamily: 'Inter_600SemiBold', color: Colors.textWhite,
  },
  arrivedBtn: {
    flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
    backgroundColor: Colors.primary, paddingVertical: 14, borderRadius: 14,
  },
  arrivedBtnText: {
    fontSize: 15, fontFamily: 'Inter_600SemiBold', color: Colors.secondary,
  },
  startRideBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
    backgroundColor: Colors.primary, paddingVertical: 16, borderRadius: 14,
  },
  startRideBtnText: {
    fontSize: 16, fontFamily: 'Inter_600SemiBold', color: Colors.secondary,
  },
  rideDestination: {
    flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 16,
  },
  rideDestText: {
    fontSize: 15, fontFamily: 'Inter_500Medium', color: Colors.text, flex: 1,
  },
  completeBtn: {
    flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
    backgroundColor: Colors.success, paddingVertical: 14, borderRadius: 14,
  },
  completeBtnText: {
    fontSize: 15, fontFamily: 'Inter_600SemiBold', color: Colors.secondary,
  },
  rideEarnings: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    marginTop: 12, paddingTop: 12, borderTopWidth: 1, borderTopColor: Colors.border,
  },
  rideEarningsLabel: {
    fontSize: 14, fontFamily: 'Inter_500Medium', color: Colors.textLight,
  },
  rideEarningsValue: {
    fontSize: 22, fontFamily: 'Inter_700Bold', color: Colors.primary,
  },
  pickupMarker: {
    width: 28, height: 28, borderRadius: 14, backgroundColor: Colors.primary, justifyContent: 'center', alignItems: 'center',
  },
  dropoffMarker: {
    width: 28, height: 28, borderRadius: 14, backgroundColor: Colors.accent, justifyContent: 'center', alignItems: 'center',
  },
  rideRequestMarker: {
    width: 24, height: 24, borderRadius: 12, backgroundColor: Colors.warning, justifyContent: 'center', alignItems: 'center',
    borderWidth: 2, borderColor: Colors.textWhite,
  },
  scheduledRequestBanner: {
    position: 'absolute', left: 14, right: 14, zIndex: 12,
    flexDirection: 'row', alignItems: 'center', gap: 10,
    backgroundColor: Colors.surface, borderRadius: 14, padding: 12,
    borderWidth: 1, borderColor: Colors.primary,
    shadowColor: '#000', shadowOpacity: 0.14, shadowRadius: 8, shadowOffset: { width: 0, height: 3 }, elevation: 5,
  },
  scheduledRequestIcon: {
    width: 34, height: 34, borderRadius: 17, backgroundColor: Colors.primary,
    justifyContent: 'center', alignItems: 'center',
  },
  scheduledRequestTitle: { color: Colors.text, fontFamily: 'Inter_700Bold', fontSize: 13 },
  scheduledRequestText: { color: Colors.textLight, fontSize: 11, marginTop: 2 },
  btnPressed: { opacity: 0.85, transform: [{ scale: 0.98 }] },
  btnDisabled: { opacity: 0.6 },
});
