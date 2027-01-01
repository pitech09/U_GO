import React, { useState, useEffect, useCallback } from 'react';
import {
  View, Text, Pressable, StyleSheet, ScrollView, Platform, Image,
  ActivityIndicator, RefreshControl, TextInput, Switch
} from 'react-native';
import { router } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAuth } from '@/lib/auth-context';
import { authenticatedFetch, getApiUrl } from '@/lib/query-client';
import AppModal, { useAppModal } from '@/components/AppModal';
import Colors from '@/constants/colors';
import type { Ride, PlatformConfig, DriverKyc } from '@shared/schema';

interface Stats {
  totalDrivers: number;
  totalRiders: number;
  onlineDrivers: number;
  totalRides: number;
  activeRides: number;
  completedRides: number;
  cancelledRides: number;
  suspendedUsers: number;
  totalRevenue: number;
  totalDriverEarnings: number;
  platformRevenue: number;
}

interface SafeUser {
  id: string;
  username: string;
  role: string;
  fullName: string;
  phone: string;
  isOnline?: boolean;
  suspended?: boolean;
  rating?: number;
  totalRides?: number;
  totalEarnings?: number;
  vehicleInfo?: { make: string; model: string; year: string; color: string; plate: string; seatingCapacity?: number };
  kyc?: DriverKyc;
}

interface KycRecord extends SafeUser {
  vehiclePhotos?: string[];
  kyc: DriverKyc;
}

type AdminTab = 'overview' | 'rides' | 'payments' | 'users' | 'kyc' | 'finance' | 'settings';

interface WalletSummary {
  driverId: string;
  lifetimeEarningsMinor: number;
  availableEarningsMinor: number;
  pendingEarningsMinor: number;
  reservedEarningsMinor: number;
  completedSettlementsMinor: number;
  outstandingCashCommissionsMinor: number;
}

interface Settlement {
  id: string;
  driverId: string;
  amountMinor: number;
  status: string;
  requestedAt: string;
  rejectionReason?: string;
  paymentReference?: string;
}

export default function AdminScreen() {
  const insets = useSafeAreaInsets();
  const { user, logout } = useAuth();
  const { showAlert, showConfirm, modalProps } = useAppModal();
  const [tab, setTab] = useState<AdminTab>('overview');
  const [stats, setStats] = useState<Stats | null>(null);
  const [rides, setRides] = useState<Ride[]>([]);
  const [users, setUsers] = useState<SafeUser[]>([]);
  const [kycRecords, setKycRecords] = useState<KycRecord[]>([]);
  const [config, setConfig] = useState<PlatformConfig | null>(null);
  const [wallets, setWallets] = useState<Record<string, WalletSummary>>({});
  const [settlements, setSettlements] = useState<Settlement[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [actionLoading, setActionLoading] = useState<string | null>(null);

  const topInset = Platform.OS === 'web' ? 67 : insets.top;
  const bottomInset = Platform.OS === 'web' ? 34 : insets.bottom;

  const fetchAll = useCallback(async () => {
    try {
      const baseUrl = getApiUrl();
      const [statsRes, ridesRes, usersRes, configRes, kycRes, settlementsRes] = await Promise.all([
        authenticatedFetch(new URL('/api/admin/stats', baseUrl).toString()),
        authenticatedFetch(new URL('/api/admin/rides', baseUrl).toString()),
        authenticatedFetch(new URL('/api/admin/users', baseUrl).toString()),
        authenticatedFetch(new URL('/api/admin/config', baseUrl).toString()),
        authenticatedFetch(new URL('/api/admin/kyc', baseUrl).toString()),
        authenticatedFetch(new URL('/api/admin/settlements', baseUrl).toString()),
      ]);
      setStats(await statsRes.json());
      setRides(await ridesRes.json());
      const loadedUsers = await usersRes.json();
      setUsers(loadedUsers);
      setConfig(await configRes.json());
      setKycRecords(await kycRes.json());
      setSettlements(await settlementsRes.json());
      const driverUsers = loadedUsers.filter((candidate: SafeUser) => candidate.role === 'driver');
      const walletResults = await Promise.all(driverUsers.map(async (driver: SafeUser) => {
        const walletRes = await authenticatedFetch(new URL(`/api/admin/wallets/${driver.id}`, baseUrl).toString());
        return walletRes.ok ? [driver.id, await walletRes.json()] as const : null;
      }));
      setWallets(Object.fromEntries(walletResults.filter((entry): entry is readonly [string, WalletSummary] => Boolean(entry))));
    } catch {} finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    fetchAll();
    const interval = setInterval(fetchAll, 8000);
    return () => clearInterval(interval);
  }, [fetchAll]);

  const onRefresh = () => {
    setRefreshing(true);
    fetchAll();
  };

  const reviewKyc = async (id: string, status: 'approved' | 'rejected') => {
    setActionLoading(`kyc-${id}`);
    try {
      const baseUrl = getApiUrl();
      const res = await authenticatedFetch(new URL(`/api/admin/users/${id}/kyc`, baseUrl).toString(), {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status, rejectionReason: status === 'rejected' ? 'Please upload clear, valid documents.' : undefined }),
      });
      if (!res.ok) throw new Error((await res.json()).message || 'Could not review KYC');
      fetchAll();
    } catch (error: any) { showAlert('KYC review failed', error.message || 'Could not update KYC.'); }
    finally { setActionLoading(null); }
  };

  const suspendUser = async (userId: string) => {
    setActionLoading(userId);
    try {
      const baseUrl = getApiUrl();
      const res = await authenticatedFetch(new URL(`/api/admin/users/${userId}/suspend`, baseUrl).toString(), { method: 'PUT' });
      if (res.ok) {
        const updated = await res.json();
        setUsers(prev => prev.map(u => u.id === userId ? { ...u, suspended: updated.suspended, isOnline: updated.isOnline } : u));
        fetchAll();
      }
    } catch {} finally {
      setActionLoading(null);
    }
  };

  const deleteUser = async (userId: string, name: string) => {
    const doDelete = async () => {
      setActionLoading(userId);
      try {
        const baseUrl = getApiUrl();
      const res = await authenticatedFetch(new URL(`/api/admin/users/${userId}`, baseUrl).toString(), { method: 'DELETE' });
        if (res.ok) {
          setUsers(prev => prev.filter(u => u.id !== userId));
          fetchAll();
        }
      } catch {} finally {
        setActionLoading(null);
      }
    };

    showConfirm('Remove User', `Remove ${name} permanently? This cannot be undone.`, doDelete, 'Remove', true);
  };

  const cancelRide = async (rideId: string) => {
    setActionLoading(rideId);
    try {
      const baseUrl = getApiUrl();
      const res = await authenticatedFetch(new URL(`/api/admin/rides/${rideId}/cancel`, baseUrl).toString(), { method: 'PUT' });
      if (res.ok) {
        setRides(prev => prev.map(r => r.id === rideId ? { ...r, status: 'cancelled' } : r));
        fetchAll();
      }
    } catch {} finally {
      setActionLoading(null);
    }
  };

  const verifyPayment = async (rideId: string, status: 'paid' | 'rejected') => {
    if (!user?.id) return;
    setActionLoading(`payment-${rideId}`);
    try {
      const baseUrl = getApiUrl();
      const res = await authenticatedFetch(new URL(`/api/admin/rides/${rideId}/payment`, baseUrl).toString(), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ adminId: user.id, status }),
      });
      if (!res.ok) throw new Error('Could not update payment');
      const updated = await res.json();
      setRides(prev => prev.map(r => r.id === rideId ? updated : r));
    } catch (error: any) {
      showAlert('Payment error', error.message || 'Could not update payment');
    } finally {
      setActionLoading(null);
    }
  };

  const updateSettlement = async (id: string, status: string) => {
    setActionLoading(`settlement-${id}`);
    try {
      const baseUrl = getApiUrl();
      const res = await authenticatedFetch(new URL(`/api/admin/settlements/${id}`, baseUrl).toString(), {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.message || 'Could not update settlement');
      setSettlements(previous => previous.map(item => item.id === id ? body : item));
      fetchAll();
    } catch (error: any) {
      showAlert('Settlement update failed', error.message || 'Could not update settlement.');
    } finally {
      setActionLoading(null);
    }
  };

  const updateConfig = async (updates: Partial<PlatformConfig>) => {
    try {
      const baseUrl = getApiUrl();
      const res = await authenticatedFetch(new URL('/api/admin/config', baseUrl).toString(), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updates),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.message || `Save failed (HTTP ${res.status})`);
      }
      setConfig(await res.json());
    } catch (error) {
      throw error instanceof Error ? error : new Error('Could not save fare settings.');
    }
  };

  const statusColor = (status: string) => {
    switch (status) {
      case 'requested': return Colors.warning;
      case 'accepted': case 'arriving': return '#007AFF';
      case 'arrived': case 'in_progress': return Colors.primary;
      case 'completed': return Colors.success;
      case 'cancelled': return Colors.error;
      default: return Colors.textLight;
    }
  };

  if (loading) {
    return (
      <View style={[styles.loadingContainer, { backgroundColor: Colors.backgroundDark }]}>
        <ActivityIndicator size="large" color={Colors.accent} />
      </View>
    );
  }

  return (
    <View style={[styles.container, { paddingTop: topInset }]}>
      <View style={styles.header}>
        <View>
          <Text style={styles.headerLabel}>Admin Panel</Text>
          <Text style={styles.headerName}>{user?.fullName || 'Admin'}</Text>
        </View>
        <View style={styles.headerActions}>
          <Pressable style={styles.switchBtn} onPress={() => router.replace('/rider')}>
            <Ionicons name="person" size={18} color={Colors.primary} />
          </Pressable>
          <Pressable style={styles.switchBtn} onPress={() => router.replace('/driver')}>
            <Ionicons name="car" size={18} color={Colors.primary} />
          </Pressable>
          <Pressable
            style={styles.logoutBtn}
            onPress={async () => { await logout(); router.replace('/'); }}
          >
            <Ionicons name="log-out-outline" size={20} color={Colors.error} />
          </Pressable>
        </View>
      </View>

      <View style={styles.tabBar}>
        {(['overview', 'rides', 'payments', 'users', 'kyc', 'finance', 'settings'] as AdminTab[]).map(t => (
          <Pressable
            key={t}
            style={[styles.tabItem, tab === t && styles.tabActive]}
            onPress={() => setTab(t)}
          >
            <Ionicons
              name={t === 'overview' ? 'stats-chart' : t === 'rides' ? 'car' : t === 'payments' ? 'wallet' : t === 'users' ? 'people' : t === 'kyc' ? 'shield-checkmark' : t === 'finance' ? 'cash' : 'settings'}
              size={16}
              color={tab === t ? Colors.textWhite : Colors.textLight}
            />
          </Pressable>
        ))}
      </View>

      <ScrollView
        style={styles.content}
        contentContainerStyle={{ paddingBottom: bottomInset + 24 }}
        showsVerticalScrollIndicator={false}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={Colors.accent} />}
      >
        {tab === 'overview' && stats && <OverviewTab stats={stats} config={config} rides={rides} />}
        {tab === 'rides' && (
          <RidesTab rides={rides} statusColor={statusColor} cancelRide={cancelRide} verifyPayment={verifyPayment} actionLoading={actionLoading} />
        )}
        {tab === 'payments' && (
          <PaymentsTab rides={rides} statusColor={statusColor} verifyPayment={verifyPayment} actionLoading={actionLoading} />
        )}
        {tab === 'users' && (
          <UsersTab users={users} suspendUser={suspendUser} deleteUser={deleteUser} actionLoading={actionLoading} />
        )}
        {tab === 'kyc' && <KycTab records={kycRecords} reviewKyc={reviewKyc} actionLoading={actionLoading} />}
        {tab === 'finance' && <FinanceTab users={users} wallets={wallets} settlements={settlements} updateSettlement={updateSettlement} actionLoading={actionLoading} />}
        {tab === 'settings' && config && (
          <SettingsTab config={config} updateConfig={updateConfig} />
        )}
      </ScrollView>
      <AppModal {...modalProps} />
    </View>
  );
}

function OverviewTab({ stats, config, rides }: { stats: Stats; config: PlatformConfig | null; rides: Ride[] }) {
  const driverShare = config?.driverSharePercent ?? 88;
  const pendingPayments = rides.filter((ride) =>
    ride.payment?.status === 'pending_verification' || ride.payment?.status === 'pending_cash'
  ).length;
  return (
    <>
      <View style={styles.revenueCard}>
        <Text style={styles.revenueLabel}>Platform Revenue</Text>
        <Text style={styles.revenueAmount}>{`M${stats.platformRevenue.toFixed(2)}`}</Text>
        <View style={styles.revenueRow}>
          <View style={styles.revenueStat}>
            <Text style={styles.revenueStatValue}>{`M${stats.totalRevenue.toFixed(2)}`}</Text>
            <Text style={styles.revenueStatLabel}>Total Fares</Text>
          </View>
          <View style={styles.revDivider} />
          <View style={styles.revenueStat}>
            <Text style={styles.revenueStatValue}>{`M${stats.totalDriverEarnings.toFixed(2)}`}</Text>
            <Text style={styles.revenueStatLabel}>Driver Payouts</Text>
          </View>
        </View>
      </View>

      <View style={styles.statsGrid}>
        <StatCard icon="people" label="Riders" value={stats.totalRiders.toString()} color="#007AFF" />
        <StatCard icon="car" label="Drivers" value={stats.totalDrivers.toString()} color={Colors.primary} />
        <StatCard icon="radio-button-on" label="Online" value={stats.onlineDrivers.toString()} color={Colors.success} />
        <StatCard icon="flash" label="Active" value={(stats.activeRides ?? 0).toString()} color={Colors.warning} />
        <StatCard icon="checkmark-circle" label="Done" value={(stats.completedRides ?? 0).toString()} color={Colors.success} />
        <StatCard icon="close-circle" label="Cancelled" value={(stats.cancelledRides ?? 0).toString()} color={Colors.error} />
        <StatCard icon="ban" label="Suspended" value={(stats.suspendedUsers ?? 0).toString()} color="#FF453A" />
        <StatCard icon="list" label="Total" value={(stats.totalRides ?? 0).toString()} color={Colors.textLight} />
        <StatCard icon="wallet" label="Payments to review" value={pendingPayments.toString()} color={Colors.accent} />
      </View>

      <View style={styles.compSection}>
        <Text style={styles.sectionTitle}>Compensation Split</Text>
        <View style={styles.compCard}>
          <View style={styles.compRow}>
            <Text style={styles.compLabel}>Driver Share</Text>
            <Text style={styles.compValue}>{driverShare}%</Text>
          </View>
          <View style={styles.compBarBg}>
            <View style={[styles.compBarFill, { width: `${driverShare}%`, backgroundColor: Colors.primary }]} />
          </View>
          <View style={styles.compRow}>
            <Text style={styles.compLabel}>Platform Fee</Text>
            <Text style={[styles.compValue, { color: Colors.accent }]}>{100 - driverShare}%</Text>
          </View>
          <View style={styles.compBarBg}>
            <View style={[styles.compBarFill, { width: `${100 - driverShare}%`, backgroundColor: Colors.accent }]} />
          </View>
        </View>
      </View>
    </>
  );
}

function PaymentsTab({ rides, statusColor, verifyPayment, actionLoading }: {
  rides: Ride[];
  statusColor: (s: string) => string;
  verifyPayment: (id: string, status: 'paid' | 'rejected') => void;
  actionLoading: string | null;
}) {
  const pending = rides.filter((ride) =>
    ride.payment?.status === 'pending_verification' || ride.payment?.status === 'pending_cash'
  );

  return (
    <>
      <Text style={styles.sectionTitle}>Payment Review ({pending.length})</Text>
      <Text style={styles.sectionHint}>
        Verify mobile-money references and screenshots before marking them paid. Cash entries remain due to the driver.
      </Text>
      {pending.length === 0 ? (
        <View style={styles.emptyState}>
          <Ionicons name="checkmark-circle" size={36} color={Colors.success} />
          <Text style={styles.emptyText}>No payments waiting for review</Text>
        </View>
      ) : (
        pending.map((ride) => (
          <RideCard
            key={ride.id}
            ride={ride}
            statusColor={statusColor}
            cancelRide={() => undefined}
            verifyPayment={verifyPayment}
            actionLoading={actionLoading}
            canCancel={false}
          />
        ))
      )}
    </>
  );
}

function RidesTab({ rides, statusColor, cancelRide, verifyPayment, actionLoading }: {
  rides: Ride[];
  statusColor: (s: string) => string;
  cancelRide: (id: string) => void;
  verifyPayment: (id: string, status: 'paid' | 'rejected') => void;
  actionLoading: string | null;
}) {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'completed' | 'cancelled'>('all');
  const normalizedSearch = search.trim().toLowerCase();
  const filteredRides = rides.filter((ride) => {
    const matchesSearch = !normalizedSearch || [
      ride.id,
      ride.riderName,
      ride.driverName,
      ride.pickup.address,
      ride.dropoff.address,
      ride.payment?.transactionReference,
    ].some((value) => value?.toLowerCase().includes(normalizedSearch));
    const matchesStatus = statusFilter === 'all'
      || (statusFilter === 'active' && !['completed', 'cancelled'].includes(ride.status))
      || ride.status === statusFilter;
    return matchesSearch && matchesStatus;
  });
  const activeRides = filteredRides.filter(r => !['completed', 'cancelled'].includes(r.status));

  return (
    <>
      <TextInput
        style={styles.adminSearchInput}
        placeholder="Search rider, driver, route, or reference"
        placeholderTextColor={Colors.textLight}
        value={search}
        onChangeText={setSearch}
        autoCapitalize="none"
      />
      <View style={styles.filterRow}>
        {(['all', 'active', 'completed', 'cancelled'] as const).map((filter) => (
          <Pressable
            key={filter}
            style={[styles.filterChip, statusFilter === filter && styles.filterChipActive]}
            onPress={() => setStatusFilter(filter)}
          >
            <Text style={[styles.filterChipText, statusFilter === filter && styles.filterChipTextActive]}>
              {filter[0].toUpperCase() + filter.slice(1)}
            </Text>
          </Pressable>
        ))}
      </View>
      {activeRides.length > 0 && (
        <>
          <Text style={styles.sectionTitle}>Active Rides ({activeRides.length})</Text>
          {activeRides.map(ride => (
            <RideCard key={ride.id} ride={ride} statusColor={statusColor} cancelRide={cancelRide} verifyPayment={verifyPayment} actionLoading={actionLoading} canCancel />
          ))}
        </>
      )}

      <Text style={[styles.sectionTitle, activeRides.length > 0 && { marginTop: 16 }]}>
        All Rides ({filteredRides.length})
      </Text>
      {filteredRides.length === 0 ? (
        <View style={styles.emptyState}>
          <Ionicons name="car-outline" size={36} color={Colors.textLight} />
          <Text style={styles.emptyText}>No rides yet</Text>
        </View>
      ) : (
        filteredRides.slice(0, 50).map(ride => (
          <RideCard key={ride.id} ride={ride} statusColor={statusColor} cancelRide={cancelRide} verifyPayment={verifyPayment} actionLoading={actionLoading} canCancel={!['completed', 'cancelled'].includes(ride.status)} />
        ))
      )}
    </>
  );
}

function RideCard({ ride, statusColor, cancelRide, verifyPayment, actionLoading, canCancel }: {
  ride: Ride;
  statusColor: (s: string) => string;
  cancelRide: (id: string) => void;
  verifyPayment: (id: string, status: 'paid' | 'rejected') => void;
  actionLoading: string | null;
  canCancel: boolean;
}) {
  return (
    <View style={styles.rideCard}>
      <View style={styles.rideHeader}>
        <View style={[styles.rideStatusBadge, { backgroundColor: statusColor(ride.status) + '20' }]}>
          <View style={[styles.rideStatusDot, { backgroundColor: statusColor(ride.status) }]} />
          <Text style={[styles.rideStatusLabel, { color: statusColor(ride.status) }]}>
            {ride.status.replace('_', ' ')}
          </Text>
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          {ride.fare && <Text style={styles.rideFare}>M{ride.fare.totalFare.toFixed(2)}</Text>}
          {canCancel && (
            <Pressable
              style={styles.cancelBtn}
              onPress={() => cancelRide(ride.id)}
              disabled={actionLoading === ride.id}
            >
              {actionLoading === ride.id ? (
                <ActivityIndicator size="small" color={Colors.error} />
              ) : (
                <Ionicons name="close-circle" size={20} color={Colors.error} />
              )}
            </Pressable>
          )}
        </View>
      </View>
      <View style={styles.rideRoute}>
        <View style={styles.rideRoutePoint}>
          <View style={styles.greenDot} />
          <Text style={styles.rideAddr} numberOfLines={1}>{ride.pickup.address}</Text>
        </View>
        <View style={styles.routeLine} />
        <View style={styles.rideRoutePoint}>
          <View style={styles.orangeDot} />
          <Text style={styles.rideAddr} numberOfLines={1}>{ride.dropoff.address}</Text>
        </View>
      </View>
      <View style={styles.rideMeta}>
        <Text style={styles.rideMetaText}>
          {ride.riderName || 'Unknown'} {ride.driverName ? `\u2192 ${ride.driverName}` : ''}
        </Text>
        <Text style={styles.rideMetaTime}>{new Date(ride.createdAt).toLocaleString()}</Text>
      </View>
      <Text style={styles.rideMetaTime}>{ride.serviceType === 'parcel' ? `Parcel · ${ride.parcel?.weightKg} kg · ${ride.fare?.parcelMultiplier || 1} seat unit(s)` : `${ride.rideType === 'shared' ? 'Shared' : 'Private'} · ${ride.passengerCount || 1} passenger(s)`}{ride.scheduledAt ? ` · Scheduled ${new Date(ride.scheduledAt).toLocaleString()}` : ''}</Text>
      {ride.payment && (
        <View style={styles.paymentReviewBox}>
          <View style={styles.paymentReviewHeader}>
            <Text style={styles.paymentReviewTitle}>
              {ride.payment.method.toUpperCase()} · {ride.payment.status.replace('_', ' ')}
            </Text>
            {ride.payment.transactionReference && (
              <Text style={styles.paymentReference}>{ride.payment.transactionReference}</Text>
            )}
          </View>
          {ride.payment.proofImage && (
            <Image source={{ uri: ride.payment.proofImage }} style={styles.paymentProofImage} resizeMode="contain" />
          )}
          {ride.payment.status === 'pending_verification' && (
            <View style={styles.paymentActions}>
              <Pressable
                style={styles.paymentApproveBtn}
                onPress={() => verifyPayment(ride.id, 'paid')}
                disabled={actionLoading === `payment-${ride.id}`}
              >
                <Text style={styles.paymentApproveText}>Mark paid</Text>
              </Pressable>
              <Pressable
                style={styles.paymentRejectBtn}
                onPress={() => verifyPayment(ride.id, 'rejected')}
                disabled={actionLoading === `payment-${ride.id}`}
              >
                <Text style={styles.paymentRejectText}>Reject</Text>
              </Pressable>
            </View>
          )}
        </View>
      )}
      {ride.review && (
        <View style={styles.reviewBox}>
          <View style={styles.reviewBoxHeader}>
            <View style={styles.reviewStarsRow}>
              {[1, 2, 3, 4, 5].map((s) => (
                <Ionicons key={s} name={s <= ride.review!.rating ? 'star' : 'star-outline'} size={14} color={s <= ride.review!.rating ? '#FFB800' : Colors.border} />
              ))}
            </View>
            <Text style={styles.reviewBoxDate}>{new Date(ride.review.createdAt).toLocaleDateString()}</Text>
          </View>
          {ride.review.comment && (
            <Text style={styles.reviewBoxComment}>&quot;{ride.review.comment}&quot;</Text>
          )}
        </View>
      )}
    </View>
  );
}

function UsersTab({ users, suspendUser, deleteUser, actionLoading }: {
  users: SafeUser[];
  suspendUser: (id: string) => void;
  deleteUser: (id: string, name: string) => void;
  actionLoading: string | null;
}) {
  const [search, setSearch] = useState('');
  const normalizedSearch = search.trim().toLowerCase();
  const filteredUsers = users.filter((u) => !normalizedSearch || [u.fullName, u.username, u.phone, u.role]
    .some((value) => value.toLowerCase().includes(normalizedSearch)));
  const drivers = filteredUsers.filter(u => u.role === 'driver');
  const riders = filteredUsers.filter(u => u.role === 'rider');

  return (
    <>
      <TextInput
        style={styles.adminSearchInput}
        placeholder="Search name, username, phone, or role"
        placeholderTextColor={Colors.textLight}
        value={search}
        onChangeText={setSearch}
        autoCapitalize="none"
      />
      <Text style={styles.sectionTitle}>Drivers ({drivers.length})</Text>
      {drivers.map(u => (
        <UserCard key={u.id} user={u} suspendUser={suspendUser} deleteUser={deleteUser} actionLoading={actionLoading} />
      ))}

      <Text style={[styles.sectionTitle, { marginTop: 16 }]}>Riders ({riders.length})</Text>
      {riders.length === 0 ? (
        <View style={styles.emptyState}>
          <Ionicons name="people-outline" size={36} color={Colors.textLight} />
          <Text style={styles.emptyText}>No riders yet</Text>
        </View>
      ) : (
        riders.map(u => (
          <UserCard key={u.id} user={u} suspendUser={suspendUser} deleteUser={deleteUser} actionLoading={actionLoading} />
        ))
      )}
    </>
  );
}

function UserCard({ user: u, suspendUser, deleteUser, actionLoading }: {
  user: SafeUser;
  suspendUser: (id: string) => void;
  deleteUser: (id: string, name: string) => void;
  actionLoading: string | null;
}) {
  const isLoading = actionLoading === u.id;
  return (
    <View style={[styles.userCard, u.suspended && styles.userCardSuspended]}>
      <View style={[styles.userAvatar, { backgroundColor: u.role === 'driver' ? 'rgba(54, 214, 197, 0.12)' : 'rgba(0,122,255,0.12)' }]}>
        <Ionicons
          name={u.role === 'driver' ? 'car' : 'person'}
          size={20}
          color={u.suspended ? Colors.error : (u.role === 'driver' ? Colors.primary : '#007AFF')}
        />
      </View>
      <View style={styles.userInfo}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Text style={[styles.userName, u.suspended && { color: Colors.error }]}>{u.fullName}</Text>
          {u.suspended && (
            <View style={styles.suspendedBadge}>
              <Text style={styles.suspendedText}>Suspended</Text>
            </View>
          )}
        </View>
        <View style={styles.userMeta}>
          <Text style={styles.userRole}>{u.role}</Text>
          {u.isOnline && !u.suspended && (
            <View style={styles.onlineBadge}>
              <View style={styles.onlineDotSmall} />
              <Text style={styles.onlineLabel}>Online</Text>
            </View>
          )}
          {u.role === 'driver' && (
            <Text style={styles.userRole}>
              {(u.rating || 5.0).toFixed(1)} | {u.totalRides || 0} rides
            </Text>
          )}
        </View>
      </View>
      <View style={styles.userActions}>
        {isLoading ? (
          <ActivityIndicator size="small" color={Colors.accent} />
        ) : (
          <>
            <Pressable style={styles.actionBtn} onPress={() => suspendUser(u.id)}>
              <Ionicons
                name={u.suspended ? 'play-circle' : 'pause-circle'}
                size={24}
                color={u.suspended ? Colors.primary : Colors.warning}
              />
            </Pressable>
            <Pressable style={styles.actionBtn} onPress={() => deleteUser(u.id, u.fullName)}>
              <Ionicons name="trash" size={20} color={Colors.error} />
            </Pressable>
          </>
        )}
      </View>
    </View>
  );
}

function FinanceTab({ users, wallets, settlements, updateSettlement, actionLoading }: {
  users: SafeUser[];
  wallets: Record<string, WalletSummary>;
  settlements: Settlement[];
  updateSettlement: (id: string, status: string) => void;
  actionLoading: string | null;
}) {
  const drivers = users.filter(user => user.role === 'driver');
  const money = (minor: number) => `M${(minor / 100).toFixed(2)}`;
  const driverName = (id: string) => drivers.find(driver => driver.id === id)?.fullName || id.slice(0, 8);

  return (
    <>
      <Text style={styles.sectionTitle}>Driver Wallets</Text>
      <Text style={styles.sectionHint}>Balances are calculated from posted ledger transactions. They are not manually editable.</Text>
      {drivers.length === 0 ? <View style={styles.emptyState}><Text style={styles.emptyText}>No drivers yet</Text></View> : drivers.map(driver => {
        const wallet = wallets[driver.id];
        if (!wallet) return null;
        return <View key={driver.id} style={styles.financeCard}>
          <View style={styles.userHeader}><View><Text style={styles.userName}>{driver.fullName}</Text><Text style={styles.userPhone}>{driver.phone}</Text></View><Text style={styles.walletAvailable}>{money(wallet.availableEarningsMinor)}</Text></View>
          <View style={styles.financeGrid}>
            <Text style={styles.financeLabel}>Lifetime{`\n`}{money(wallet.lifetimeEarningsMinor)}</Text>
            <Text style={styles.financeLabel}>Pending{`\n`}{money(wallet.pendingEarningsMinor)}</Text>
            <Text style={styles.financeLabel}>Reserved{`\n`}{money(wallet.reservedEarningsMinor)}</Text>
            <Text style={styles.financeLabel}>Cash commission{`\n`}{money(wallet.outstandingCashCommissionsMinor)}</Text>
          </View>
        </View>;
      })}

      <Text style={[styles.sectionTitle, { marginTop: 20 }]}>Settlement Requests ({settlements.length})</Text>
      {settlements.length === 0 ? <View style={styles.emptyState}><Ionicons name="checkmark-circle" size={36} color={Colors.success} /><Text style={styles.emptyText}>No settlement requests</Text></View> : settlements.map(settlement => {
        const canReview = ['REQUESTED', 'UNDER_REVIEW'].includes(settlement.status);
        const canProcess = settlement.status === 'APPROVED';
        const canPay = settlement.status === 'PROCESSING';
        return <View key={settlement.id} style={styles.financeCard}>
          <View style={styles.userHeader}><View><Text style={styles.userName}>{driverName(settlement.driverId)}</Text><Text style={styles.userPhone}>{new Date(settlement.requestedAt).toLocaleString()}</Text></View><Text style={styles.settlementStatus}>{settlement.status.replace('_', ' ')}</Text></View>
          <Text style={styles.settlementAmount}>{money(settlement.amountMinor)}</Text>
          <View style={styles.paymentActions}>
            {canReview && <Pressable style={styles.paymentApproveBtn} onPress={() => updateSettlement(settlement.id, 'APPROVED')} disabled={actionLoading === `settlement-${settlement.id}`}><Text style={styles.paymentApproveText}>Approve</Text></Pressable>}
            {canReview && <Pressable style={styles.paymentRejectBtn} onPress={() => updateSettlement(settlement.id, 'REJECTED')} disabled={actionLoading === `settlement-${settlement.id}`}><Text style={styles.paymentRejectText}>Reject</Text></Pressable>}
            {canProcess && <Pressable style={styles.paymentApproveBtn} onPress={() => updateSettlement(settlement.id, 'PROCESSING')}><Text style={styles.paymentApproveText}>Start payment</Text></Pressable>}
            {canPay && <Pressable style={styles.paymentApproveBtn} onPress={() => updateSettlement(settlement.id, 'PAID')}><Text style={styles.paymentApproveText}>Mark paid</Text></Pressable>}
          </View>
        </View>;
      })}
    </>
  );
}

function KycTab({ records, reviewKyc, actionLoading }: { records: KycRecord[]; reviewKyc: (id: string, status: 'approved' | 'rejected') => void; actionLoading: string | null }) {
  if (!records.length) return <View style={styles.emptyState}><Ionicons name="shield-checkmark-outline" size={36} color={Colors.textLight} /><Text style={styles.emptyText}>No KYC submissions yet</Text></View>;
  const pending = records.filter(record => record.kyc.status === 'pending').length;
  const approved = records.filter(record => record.kyc.status === 'approved').length;
  return <>
    <Text style={styles.sectionTitle}>Driver verification ({records.length})</Text>
    <Text style={styles.userMeta}>{pending} pending · {approved} approved · Approved records remain available for audit.</Text>
    {records.map(record => <View key={record.id} style={styles.kycCard}>
      <View style={styles.userHeader}><View><Text style={styles.userName}>{record.fullName}</Text><Text style={styles.userPhone}>{record.phone}</Text></View><Text style={styles.userRole}>{record.kyc.status}</Text></View>
      {record.vehicleInfo && <Text style={styles.userMeta}>{record.vehicleInfo.year} {record.vehicleInfo.make} {record.vehicleInfo.model} · {record.vehicleInfo.plate}</Text>}
      {record.kyc.idDocumentType && <Text style={styles.userMeta}>Document: {record.kyc.idDocumentType.replace('_', ' ')}</Text>}
      {record.kyc.reviewedAt && <Text style={styles.userMeta}>Reviewed: {new Date(record.kyc.reviewedAt).toLocaleString()}</Text>}
      {record.kyc.rejectionReason && <Text style={styles.userMeta}>Reason: {record.kyc.rejectionReason}</Text>}
      <View style={styles.kycImages}>
        {(record.vehiclePhotos ?? []).map((photo, index) => <Image key={`car-${index}`} source={{ uri: photo }} style={styles.kycImage} />)}
        {record.kyc.idDocumentImage && <Image source={{ uri: record.kyc.idDocumentImage }} style={styles.kycImage} />}
        {record.kyc.driverLicenseImage && <Image source={{ uri: record.kyc.driverLicenseImage }} style={styles.kycImage} />}
      </View>
      {record.kyc.status === 'pending' && <View style={styles.paymentActions}>
        <Pressable style={styles.paymentApproveBtn} onPress={() => reviewKyc(record.id, 'approved')} disabled={actionLoading === `kyc-${record.id}`}><Text style={styles.paymentApproveText}>Approve</Text></Pressable>
        <Pressable style={styles.paymentRejectBtn} onPress={() => reviewKyc(record.id, 'rejected')} disabled={actionLoading === `kyc-${record.id}`}><Text style={styles.paymentRejectText}>Reject</Text></Pressable>
      </View>}
    </View>)}
  </>;
}

function SettingsTab({ config, updateConfig }: { config: PlatformConfig; updateConfig: (u: Partial<PlatformConfig>) => Promise<void> }) {
  const [baseFare, setBaseFare] = useState(config.baseFare.toString());
  const [perKm, setPerKm] = useState(config.perKm.toString());
  const [perMinute, setPerMinute] = useState(config.perMinute.toString());
  const [driverShare, setDriverShare] = useState(config.driverSharePercent.toString());
  const [minFare, setMinFare] = useState(config.minimumFare.toString());
  const [groupDiscount, setGroupDiscount] = useState(config.groupDiscountPercent.toString());
  const [surge, setSurge] = useState(config.surgePricing);
  const [surgeMultiplier, setSurgeMultiplier] = useState(config.surgeMultiplier.toString());
  const [dispatchInitialRadius, setDispatchInitialRadius] = useState(config.dispatchInitialRadiusKm.toString());
  const [dispatchRadiusIncrement, setDispatchRadiusIncrement] = useState(config.dispatchRadiusIncrementKm.toString());
  const [dispatchMaximumRadius, setDispatchMaximumRadius] = useState(config.dispatchMaximumRadiusKm.toString());
  const [dispatchOfferWindow, setDispatchOfferWindow] = useState(config.dispatchOfferWindowSeconds.toString());
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');

  useEffect(() => {
    setBaseFare(config.baseFare.toString());
    setPerKm(config.perKm.toString());
    setPerMinute(config.perMinute.toString());
    setDriverShare(config.driverSharePercent.toString());
    setMinFare(config.minimumFare.toString());
    setGroupDiscount(config.groupDiscountPercent.toString());
    setSurge(config.surgePricing);
    setSurgeMultiplier(config.surgeMultiplier.toString());
    setDispatchInitialRadius(config.dispatchInitialRadiusKm.toString());
    setDispatchRadiusIncrement(config.dispatchRadiusIncrementKm.toString());
    setDispatchMaximumRadius(config.dispatchMaximumRadiusKm.toString());
    setDispatchOfferWindow(config.dispatchOfferWindowSeconds.toString());
  }, [config]);

  const saveConfig = async (overrides?: Partial<PlatformConfig>) => {
    setSaving(true);
    try {
      await updateConfig({
        baseFare: parseFloat(baseFare) || 20,
        perKm: parseFloat(perKm) || 12,
        perMinute: parseFloat(perMinute) || 0.35,
        driverSharePercent: Math.min(100, Math.max(0, parseInt(driverShare) || 88)),
        minimumFare: parseFloat(minFare) || 20,
        groupDiscountPercent: Math.min(90, Math.max(0, Number(groupDiscount) || 0)),
        surgePricing: surge,
        surgeMultiplier: parseFloat(surgeMultiplier) || 1.0,
        dispatchInitialRadiusKm: Number(dispatchInitialRadius),
        dispatchRadiusIncrementKm: Number(dispatchRadiusIncrement),
        dispatchMaximumRadiusKm: Number(dispatchMaximumRadius),
        dispatchOfferWindowSeconds: Number(dispatchOfferWindow),
        ...overrides,
      });
      setSaved(true);
      setSaveError('');
      setTimeout(() => setSaved(false), 2000);
    } catch (error) {
      setSaved(false);
      setSaveError(error instanceof Error ? error.message : 'Could not save fare settings.');
    } finally {
      setSaving(false);
    }
  };

  const handleSurgeToggle = async (value: boolean) => {
    setSurge(value);
    const currentMultiplier = parseFloat(surgeMultiplier) || 1.0;
    if (value && currentMultiplier <= 1) {
      setSurgeMultiplier('1.5');
      await updateConfig({ surgePricing: value, surgeMultiplier: 1.5 });
    } else {
      await updateConfig({ surgePricing: value });
    }
  };

  return (
    <>
      <Text style={styles.sectionTitle}>Fare Configuration</Text>
      <View style={styles.settingsCard}>
        <ConfigRow label="Base Fare (LSL)" value={baseFare} onChange={setBaseFare} />
        <ConfigRow label="Per KM (LSL)" value={perKm} onChange={setPerKm} />
        <ConfigRow label="Per Minute (LSL)" value={perMinute} onChange={setPerMinute} />
        <ConfigRow label="Driver Share (%)" value={driverShare} onChange={setDriverShare} />
        <ConfigRow label="Minimum Fare (LSL)" value={minFare} onChange={setMinFare} />
        <ConfigRow label="Group Discount (%)" value={groupDiscount} onChange={setGroupDiscount} />
      </View>

      <Text style={[styles.sectionTitle, { marginTop: 20 }]}>Surge Pricing</Text>
      <View style={styles.settingsCard}>
        <View style={styles.configRow}>
          <Text style={styles.configLabel}>Enable Surge</Text>
          <Switch
            value={surge}
            onValueChange={handleSurgeToggle}
            trackColor={{ false: 'rgba(255,255,255,0.1)', true: 'rgba(255,107,53,0.3)' }}
            thumbColor={surge ? Colors.accent : '#ccc'}
          />
        </View>
        {surge && (
          <ConfigRow label="Surge Multiplier (x)" value={surgeMultiplier} onChange={setSurgeMultiplier} />
        )}
      </View>

      <Text style={[styles.sectionTitle, { marginTop: 20 }]}>Ride Dispatch</Text>
      <View style={styles.settingsCard}>
        <ConfigRow label="Initial Search Radius (km)" value={dispatchInitialRadius} onChange={setDispatchInitialRadius} />
        <ConfigRow label="Radius Expansion (km)" value={dispatchRadiusIncrement} onChange={setDispatchRadiusIncrement} />
        <ConfigRow label="Maximum Search Radius (km)" value={dispatchMaximumRadius} onChange={setDispatchMaximumRadius} />
        <ConfigRow label="Driver Response Window (seconds)" value={dispatchOfferWindow} onChange={setDispatchOfferWindow} />
      </View>

      {saveError ? (
        <Text style={{ color: Colors.error, marginTop: 10 }}>{saveError}</Text>
      ) : null}
      <Pressable style={[styles.saveBtn, saved && styles.saveBtnSaved, saving && { opacity: 0.6 }]} onPress={() => saveConfig()} disabled={saving}>
        <Ionicons name={saved ? 'checkmark-circle' : 'save'} size={20} color={Colors.textWhite} />
        <Text style={styles.saveBtnText}>{saved ? 'Saved' : 'Save Changes'}</Text>
      </Pressable>
    </>
  );
}

function ConfigRow({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <View style={styles.configRow}>
      <Text style={styles.configLabel}>{label}</Text>
      <TextInput
        style={styles.configInput}
        value={value}
        onChangeText={onChange}
        keyboardType="decimal-pad"
        placeholderTextColor={Colors.textLight}
      />
    </View>
  );
}

function StatCard({ icon, label, value, color }: { icon: string; label: string; value: string; color: string }) {
  return (
    <View style={scStyles.card}>
      <Ionicons name={icon as any} size={22} color={color} />
      <Text style={scStyles.value}>{value}</Text>
      <Text style={scStyles.label}>{label}</Text>
    </View>
  );
}

const scStyles = StyleSheet.create({
  card: {
    width: '23%',
    backgroundColor: 'rgba(255,255,255,0.05)',
    borderRadius: 16,
    padding: 12,
    alignItems: 'center',
    gap: 3,
  },
  value: {
    fontSize: 20,
    fontFamily: 'Inter_700Bold',
    color: Colors.textWhite,
  },
  label: {
    fontSize: 10,
    fontFamily: 'Inter_400Regular',
    color: Colors.textLight,
  },
});

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: Colors.backgroundDark,
  },
  loadingContainer: {
    flex: 1, justifyContent: 'center', alignItems: 'center',
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingTop: 16,
    paddingBottom: 12,
  },
  headerLabel: {
    fontSize: 12,
    fontFamily: 'Inter_500Medium',
    color: Colors.accent,
    textTransform: 'uppercase' as const,
    letterSpacing: 1,
  },
  headerName: {
    fontSize: 22,
    fontFamily: 'Inter_700Bold',
    color: Colors.textWhite,
    marginTop: 2,
  },
  headerActions: {
    flexDirection: 'row',
    gap: 8,
  },
  switchBtn: {
    width: 36,
    height: 36,
    borderRadius: 12,
    backgroundColor: 'rgba(54, 214, 197, 0.1)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  logoutBtn: {
    width: 36,
    height: 36,
    borderRadius: 12,
    backgroundColor: 'rgba(255,59,48,0.1)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  tabBar: {
    flexDirection: 'row',
    marginHorizontal: 20,
    backgroundColor: 'rgba(255,255,255,0.05)',
    borderRadius: 14,
    padding: 4,
    marginBottom: 16,
  },
  tabItem: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 12,
    alignItems: 'center',
  },
  tabActive: {
    backgroundColor: Colors.accent,
  },
  content: {
    flex: 1,
    paddingHorizontal: 20,
  },
  revenueCard: {
    backgroundColor: 'rgba(255, 107, 53, 0.08)',
    borderRadius: 20,
    padding: 24,
    marginBottom: 20,
    borderWidth: 1,
    borderColor: 'rgba(255, 107, 53, 0.15)',
  },
  revenueLabel: {
    fontSize: 14,
    fontFamily: 'Inter_500Medium',
    color: Colors.accent,
    marginBottom: 4,
  },
  revenueAmount: {
    fontSize: 40,
    fontFamily: 'Inter_700Bold',
    color: Colors.textWhite,
    marginBottom: 16,
  },
  revenueRow: {
    flexDirection: 'row',
    justifyContent: 'space-around',
  },
  revenueStat: { alignItems: 'center' },
  revenueStatValue: {
    fontSize: 16,
    fontFamily: 'Inter_700Bold',
    color: Colors.textWhite,
  },
  revenueStatLabel: {
    fontSize: 11,
    fontFamily: 'Inter_400Regular',
    color: Colors.textLight,
    marginTop: 2,
  },
  revDivider: {
    width: 1,
    height: 30,
    backgroundColor: 'rgba(255,255,255,0.1)',
  },
  statsGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 20,
  },
  sectionTitle: {
    fontSize: 18,
    fontFamily: 'Inter_700Bold',
    color: Colors.textWhite,
    marginBottom: 12,
  },
  sectionHint: {
    fontSize: 13,
    lineHeight: 19,
    fontFamily: 'Inter_400Regular',
    color: Colors.textLight,
    marginBottom: 14,
  },
  adminSearchInput: {
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 14,
    fontFamily: 'Inter_400Regular',
    color: Colors.textWhite,
    marginBottom: 10,
  },
  filterRow: {
    flexDirection: 'row',
    gap: 6,
    marginBottom: 16,
    flexWrap: 'wrap',
  },
  filterChip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 16,
    backgroundColor: 'rgba(255,255,255,0.06)',
  },
  filterChipActive: {
    backgroundColor: Colors.primary,
  },
  filterChipText: {
    fontSize: 12,
    fontFamily: 'Inter_500Medium',
    color: Colors.textLight,
  },
  filterChipTextActive: {
    color: Colors.secondary,
  },
  compSection: { marginBottom: 20 },
  compCard: {
    backgroundColor: 'rgba(255,255,255,0.05)',
    borderRadius: 16,
    padding: 16,
    gap: 8,
  },
  compRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  compLabel: {
    fontSize: 14,
    fontFamily: 'Inter_500Medium',
    color: Colors.textLight,
  },
  compValue: {
    fontSize: 18,
    fontFamily: 'Inter_700Bold',
    color: Colors.primary,
  },
  compBarBg: {
    height: 6,
    borderRadius: 3,
    backgroundColor: 'rgba(255,255,255,0.08)',
  },
  compBarFill: {
    height: 6,
    borderRadius: 3,
  },
  emptyState: {
    alignItems: 'center',
    paddingVertical: 40,
    gap: 8,
  },
  emptyText: {
    fontSize: 15,
    fontFamily: 'Inter_400Regular',
    color: Colors.textLight,
  },
  rideCard: {
    backgroundColor: 'rgba(255,255,255,0.05)',
    borderRadius: 16,
    padding: 16,
    marginBottom: 10,
  },
  rideHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 10,
  },
  rideStatusBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 8,
  },
  rideStatusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  rideStatusLabel: {
    fontSize: 12,
    fontFamily: 'Inter_600SemiBold',
    textTransform: 'capitalize' as const,
  },
  rideFare: {
    fontSize: 16,
    fontFamily: 'Inter_700Bold',
    color: Colors.textWhite,
  },
  rideRoute: { gap: 4, marginBottom: 10 },
  rideRoutePoint: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  greenDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: Colors.primary },
  orangeDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: Colors.accent },
  routeLine: { width: 2, height: 10, backgroundColor: 'rgba(255,255,255,0.1)', marginLeft: 3 },
  rideAddr: {
    fontSize: 13,
    fontFamily: 'Inter_400Regular',
    color: Colors.textLight,
    flex: 1,
  },
  rideMeta: {
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  rideMetaText: {
    fontSize: 12,
    fontFamily: 'Inter_500Medium',
    color: Colors.textWhite,
  },
  rideMetaTime: {
    fontSize: 11,
    fontFamily: 'Inter_400Regular',
    color: Colors.textLight,
  },
  paymentReviewBox: {
    backgroundColor: 'rgba(54, 214, 197, 0.08)',
    borderRadius: 10,
    padding: 10,
    marginTop: 10,
  },
  paymentReviewHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 8,
  },
  paymentReviewTitle: {
    fontSize: 12,
    fontFamily: 'Inter_600SemiBold',
    color: Colors.primary,
    textTransform: 'capitalize' as const,
  },
  paymentReference: {
    flex: 1,
    fontSize: 11,
    fontFamily: 'Inter_400Regular',
    color: Colors.textLight,
    textAlign: 'right',
  },
  paymentProofImage: {
    width: '100%',
    height: 120,
    marginTop: 8,
    borderRadius: 8,
    backgroundColor: Colors.background,
  },
  paymentActions: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 8,
  },
  paymentApproveBtn: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: Colors.primary,
  },
  paymentApproveText: {
    fontSize: 12,
    fontFamily: 'Inter_600SemiBold',
    color: Colors.secondary,
  },
  paymentRejectBtn: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: 'rgba(255, 59, 48, 0.15)',
  },
  paymentRejectText: {
    fontSize: 12,
    fontFamily: 'Inter_600SemiBold',
    color: Colors.error,
  },
  reviewBox: {
    backgroundColor: 'rgba(255, 184, 0, 0.08)',
    borderRadius: 10,
    padding: 10,
    marginTop: 8,
    borderLeftWidth: 3,
    borderLeftColor: '#FFB800',
  },
  reviewBoxHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 4,
  },
  reviewStarsRow: {
    flexDirection: 'row',
    gap: 2,
  },
  reviewBoxDate: {
    fontSize: 10,
    fontFamily: 'Inter_400Regular',
    color: Colors.textLight,
  },
  reviewBoxComment: {
    fontSize: 12,
    fontFamily: 'Inter_400Regular',
    color: Colors.textWhite,
    fontStyle: 'italic' as const,
    marginTop: 4,
  },
  cancelBtn: {
    padding: 4,
  },
  userCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: 'rgba(255,255,255,0.05)',
    borderRadius: 16,
    padding: 14,
    marginBottom: 8,
  },
  kycCard: {
    backgroundColor: 'rgba(255,255,255,0.05)', borderRadius: 16, padding: 14, marginBottom: 10,
  },
  financeCard: {
    backgroundColor: 'rgba(255,255,255,0.05)', borderRadius: 16, padding: 14, marginBottom: 10,
  },
  walletAvailable: { color: Colors.primary, fontSize: 18, fontFamily: 'Inter_700Bold' },
  financeGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: 12 },
  financeLabel: { color: Colors.textLight, fontSize: 11, lineHeight: 17, width: '46%' },
  settlementStatus: { color: Colors.accent, fontSize: 11, fontFamily: 'Inter_700Bold' },
  settlementAmount: { color: Colors.textWhite, fontSize: 24, fontFamily: 'Inter_700Bold', marginTop: 12 },
  userHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
  userPhone: { color: Colors.textLight, fontSize: 12, marginTop: 3 },
  kycImages: { flexDirection: 'row', flexWrap: 'wrap', gap: 7, marginTop: 10 },
  kycImage: { width: 74, height: 58, borderRadius: 7, backgroundColor: Colors.backgroundDark },
  userCardSuspended: {
    borderWidth: 1,
    borderColor: 'rgba(255,59,48,0.25)',
    backgroundColor: 'rgba(255,59,48,0.05)',
  },
  userAvatar: {
    width: 44,
    height: 44,
    borderRadius: 14,
    justifyContent: 'center',
    alignItems: 'center',
  },
  userInfo: { flex: 1 },
  userName: {
    fontSize: 15,
    fontFamily: 'Inter_600SemiBold',
    color: Colors.textWhite,
  },
  userMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 2,
  },
  userRole: {
    fontSize: 12,
    fontFamily: 'Inter_400Regular',
    color: Colors.textLight,
    textTransform: 'capitalize' as const,
  },
  onlineBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  onlineDotSmall: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: Colors.success,
  },
  onlineLabel: {
    fontSize: 11,
    fontFamily: 'Inter_500Medium',
    color: Colors.success,
  },
  suspendedBadge: {
    backgroundColor: 'rgba(255,59,48,0.15)',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
  },
  suspendedText: {
    fontSize: 10,
    fontFamily: 'Inter_600SemiBold',
    color: Colors.error,
  },
  userActions: {
    flexDirection: 'row',
    gap: 6,
    alignItems: 'center',
  },
  actionBtn: {
    padding: 4,
  },
  settingsCard: {
    backgroundColor: 'rgba(255,255,255,0.05)',
    borderRadius: 16,
    padding: 16,
    gap: 12,
  },
  configRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  configLabel: {
    fontSize: 14,
    fontFamily: 'Inter_500Medium',
    color: Colors.textLight,
    flex: 1,
  },
  configInput: {
    width: 90,
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    color: Colors.textWhite,
    fontFamily: 'Inter_600SemiBold',
    fontSize: 15,
    textAlign: 'right' as const,
  },
  saveBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: Colors.accent,
    borderRadius: 14,
    paddingVertical: 14,
    marginTop: 20,
  },
  saveBtnSaved: {
    backgroundColor: Colors.success,
  },
  saveBtnText: {
    fontSize: 16,
    fontFamily: 'Inter_600SemiBold',
    color: Colors.textWhite,
  },
});
