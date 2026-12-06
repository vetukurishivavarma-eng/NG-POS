import React, { useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';

import { installedBuild, installedVersion, useAppUpdate } from '../../src/store/appUpdate';
import { useAuth, useCan } from '../../src/store/auth';
import { useStoreSelection } from '../../src/store/storeSelection';
import { useSync, syncAll } from '../../src/db/sync';
import { usePrinter } from '../../src/printing/printer';
import { useScreenLock } from '../../src/store/screenLock';
import { formatTime, useReminder } from '../../src/notifications/reminder';
import { errorMessage } from '../../src/api/client';
import { useLayout } from '../../src/ui/responsive';
import { colors, font, radius, shadow, spacing } from '../../src/theme';
import { Badge, Button, Icon, SectionLabel, type IconName } from '../../src/ui/components';

export default function MoreScreen() {
  const user = useAuth((s) => s.user);
  const signOut = useAuth((s) => s.signOut);
  const store = useStoreSelection((s) => s.selected);
  const layout = useLayout();

  const online = useSync((s) => s.online);
  const syncing = useSync((s) => s.syncing);
  const pendingCount = useSync((s) => s.pendingCount);
  const lastSyncedAt = useSync((s) => s.lastSyncedAt);
  const printerName = usePrinter((s) => s.config?.name ?? null);
  const lockConfigured = useScreenLock((s) => s.configured === true);
  const reminder = useReminder((s) => s.config);

  const [busy, setBusy] = useState(false);

  // Each of these mirrors a `requireRole` guard on the server, so a cashier is
  // never shown a screen whose every action would come back 403.
  const canWriteProducts = useCan('products.write');
  const canAdjustStock = useCan('stock.adjust');
  const canPrice = useCan('pricing.write');
  const canTransfer = useCan('transfers.create');
  const canViewStaff = useCan('users.view');
  const canSettings = useCan('settings.write');
  const canImport = useCan('products.import');
  const canShops = useCan('stores.write');
  const canBuy = useCan('purchases.write');
  // Separate from `canBuy`: a manager still records deliveries and picks a
  // supplier while doing it, but the standalone Suppliers list — every
  // wholesaler and what is owed to them — is the owner's business, withdrawn
  // from the shop login 2026-08-17 the same way cost price was.
  const canViewSuppliers = useCan('suppliers.view');
  const canHistory = useCan('audit.read');
  const canPublish = useCan('releases.publish');
  // Analytics is every figure the business is judged on — margin, profit per
  // product, profit per branch — and all three are the buying price with
  // arithmetic on top. It used to open for anyone above a cashier; the owner
  // was asked whether a store manager should have it and said no, so it now
  // follows the buying price exactly: the owner, and the warehouse.
  const seesReports = useCan('costs.view');

  async function runSync() {
    if (!store) return;
    setBusy(true);
    try {
      await syncAll(store.id);
      Alert.alert('Sync complete', 'Queued sales sent and catalogue refreshed.');
    } catch (err) {
      Alert.alert('Sync failed', errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  function confirmSignOut() {
    if (pendingCount > 0) {
      Alert.alert(
        'Unsent sales',
        `${pendingCount} offline sale(s) haven't reached the server yet. Sync before signing out, or they stay on this device.`,
        [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Sign out anyway', style: 'destructive', onPress: () => void signOut() },
        ]
      );
      return;
    }
    void signOut();
  }

  const initials = (user?.full_name ?? '?')
    .split(' ')
    .map((p) => p.charAt(0))
    .slice(0, 2)
    .join('')
    .toUpperCase();

  return (
    <SafeAreaView style={styles.safe} edges={['top']}>
      <ScrollView
        contentContainerStyle={{ padding: layout.gutter, gap: spacing.lg, paddingBottom: spacing.xl }}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.profile}>
          <View style={styles.profileGlow} />
          <View style={styles.avatar}>
            <Text style={styles.avatarText}>{initials}</Text>
          </View>
          <Text style={styles.name}>{user?.full_name ?? 'Unknown user'}</Text>
          <Text style={styles.email}>{user?.email}</Text>
          <View style={styles.rolePill}>
            <Icon name="shield" size={12} color={colors.accent} />
            <Text style={styles.roleText}>{user?.role ?? 'user'}</Text>
          </View>
        </View>

        <View>
          <SectionLabel>Day</SectionLabel>
          <View style={styles.card}>
            <LinkRow
              icon="file-text"
              label="Sales History"
              value="Receipts, refunds, reprints"
              onPress={() => router.push('/sales')}
            />
            <View style={styles.divider} />
            <LinkRow
              icon="users"
              label="Customer Statements"
              value="Every sale and payment for one customer, as a PDF"
              onPress={() => router.push('/customer-statements')}
            />
            <View style={styles.divider} />
            <LinkRow
              icon="clipboard"
              label="Day Report"
              value="Z-report and End Session"
              onPress={() => router.push('/day-report')}
            />
            <View style={styles.divider} />
            <LinkRow
              icon="bell"
              label="Closing Reminder"
              value={reminder.enabled ? `Daily at ${formatTime(reminder.hour, reminder.minute)}` : 'Off'}
              onPress={() => router.push('/reminder')}
            />
          </View>
        </View>

        <View>
          <SectionLabel>Catalogue &amp; Stock</SectionLabel>
          <View style={styles.card}>
            {canWriteProducts ? (
              <>
                <LinkRow
                  icon="package"
                  label="Products"
                  value="Add, edit and price the catalogue"
                  onPress={() => router.push('/products')}
                />
                <View style={styles.divider} />
              </>
            ) : null}
            {canImport ? (
              <>
                <LinkRow
                  icon="upload"
                  label="Bulk Stock Upload"
                  value="Load a whole catalogue from a spreadsheet"
                  onPress={() => router.push('/stock-import')}
                />
                <View style={styles.divider} />
              </>
            ) : null}
            {canAdjustStock ? (
              <>
                <LinkRow
                  icon="plus-square"
                  label="Adjust Stock"
                  value="Correct a count, write off damage"
                  onPress={() => router.push('/stock-adjust')}
                />
                <View style={styles.divider} />
                <LinkRow
                  icon="check-square"
                  label="Stock Count"
                  value="Enter what is on the shelf; see what should be"
                  onPress={() => router.push('/stock-count')}
                />
                <View style={styles.divider} />
                <LinkRow
                  icon="alert-triangle"
                  label="Count Differences"
                  value="Short and over, per shop and count date"
                  onPress={() => router.push('/stock-counts')}
                />
                <View style={styles.divider} />
                <LinkRow
                  icon="activity"
                  label="Stock Movements"
                  value="Every change and who made it"
                  onPress={() => router.push('/movements')}
                />
                <View style={styles.divider} />
              </>
            ) : null}
            {canPrice ? (
              <>
                <LinkRow
                  icon="tag"
                  label="Store Pricing"
                  value="Prices that differ from the catalogue"
                  onPress={() => router.push('/store-pricing')}
                />
                <View style={styles.divider} />
              </>
            ) : null}
            {/* No capability gate, and deliberately last so the row above it
                always has something to divide from. Every role gets this one:
                it answers "does another shop have it?" without a phone call,
                and shows quantities only. */}
            <LinkRow
              icon="bar-chart-2"
              label="Stock by Shop"
              value="What every shop is holding, for any product"
              onPress={() => router.push('/stock-by-shop')}
            />
          </View>
        </View>

        {canBuy ? (
          <View>
            <SectionLabel>Buying</SectionLabel>
            <View style={styles.card}>
              <LinkRow
                icon="file-text"
                label="Supplier Invoices"
                value="Deliveries received and what is still owed"
                onPress={() => router.push('/purchases')}
              />
              <View style={styles.divider} />
              <LinkRow
                icon="download"
                label="Record a Delivery"
                value="Stock in, invoice filed, payment tracked"
                onPress={() => router.push('/purchases/new')}
              />
              <View style={styles.divider} />
              <LinkRow
                icon="clipboard"
                label="Order List"
                value="What sold over the last 1–3 months, as a PDF to send"
                onPress={() => router.push('/reorder')}
              />
              <View style={styles.divider} />
              <LinkRow
                icon="archive"
                label="Non-moving Stock"
                value="Unsold for 3/6/12 months, per shop — return or shift it"
                onPress={() => router.push('/non-moving')}
              />
              {canViewSuppliers ? (
                <>
                  <View style={styles.divider} />
                  <LinkRow
                    icon="truck"
                    label="Suppliers"
                    value="Who we buy from, and what we owe them"
                    onPress={() => router.push('/suppliers')}
                  />
                </>
              ) : null}
            </View>
          </View>
        ) : null}

        {canTransfer ? (
          <View>
            <SectionLabel>Distribution</SectionLabel>
            <View style={styles.card}>
              <LinkRow
                icon="truck"
                label="Transfers"
                value="Move stock between shops and the warehouse"
                onPress={() => router.push('/transfers')}
              />
            </View>
          </View>
        ) : null}

        {seesReports || canViewStaff || canSettings || canShops || canHistory ? (
          <View>
            <SectionLabel>Business</SectionLabel>
            <View style={styles.card}>
              {canShops ? (
                <>
                  <LinkRow
                    icon="home"
                    label="Shops"
                    value="Open a branch, edit its address"
                    onPress={() => router.push('/shops')}
                  />
                  <View style={styles.divider} />
                </>
              ) : null}
              {seesReports ? (
                <>
                  <LinkRow
                    icon="bar-chart-2"
                    label="Analytics"
                    value="Sales and profit by branch and product"
                    onPress={() => router.push('/analytics')}
                  />
                  <View style={styles.divider} />
                  <LinkRow
                    icon="trending-up"
                    label="Product Sales"
                    value="What sells most, per shop and dates; below-cost sales"
                    onPress={() => router.push('/product-sales')}
                  />
                  <View style={styles.divider} />
                  <LinkRow
                    icon="clipboard"
                    label="Day Report by Shop"
                    value="Any shop's Z-report — pick a shop and a day"
                    onPress={() => router.push('/shop-day-report')}
                  />
                </>
              ) : null}
              {seesReports && (canViewStaff || canSettings) ? <View style={styles.divider} /> : null}
              {canViewStaff ? (
                <LinkRow
                  icon="users"
                  label="Staff"
                  value="Who can sign in, and where"
                  onPress={() => router.push('/users')}
                />
              ) : null}
              {canViewStaff ? (
                <>
                  <View style={styles.divider} />
                  <LinkRow
                    icon="smartphone"
                    label="Devices"
                    value="Which phone each account is signed in on"
                    onPress={() => router.push('/devices')}
                  />
                </>
              ) : null}
              {canViewStaff && (canHistory || canSettings) ? <View style={styles.divider} /> : null}
              {canHistory ? (
                <LinkRow
                  icon="clock"
                  label="History"
                  value="Every change, who made it and when"
                  onPress={() => router.push('/history')}
                />
              ) : null}
              {canHistory && canSettings ? <View style={styles.divider} /> : null}
              {canSettings ? (
                <LinkRow
                  icon="sliders"
                  label="Settings"
                  value="Organisation, VAT rate and currency"
                  onPress={() => router.push('/settings')}
                />
              ) : null}
              {canPublish ? (
                <>
                  <View style={styles.divider} />
                  <LinkRow
                    icon="download-cloud"
                    label="App Updates"
                    value="Publish a build for every device"
                    onPress={() => router.push('/app-releases')}
                  />
                </>
              ) : null}
            </View>
          </View>
        ) : null}

        <View>
          <SectionLabel>Configuration</SectionLabel>
          <View style={styles.card}>
            <LinkRow
              icon="home"
              label="Current Store"
              value={store?.name ?? 'None selected'}
              onPress={() => router.push('/store-picker')}
            />
            <View style={styles.divider} />
            <LinkRow
              icon="printer"
              label="Receipt Printer"
              value={printerName ?? 'Not set up'}
              onPress={() => router.push('/printer')}
            />
            <View style={styles.divider} />
            {/* Belongs to this handset and this person, like the printer above,
                so it is not behind the administrator-only Settings screen. */}
            <LinkRow
              icon="lock"
              label="Screen Lock"
              value={lockConfigured ? 'PIN on' : 'Off'}
              onPress={() => router.push('/screen-lock')}
            />
          </View>
        </View>

        <View>
          <SectionLabel>Sync</SectionLabel>
          <View style={styles.card}>
            <View style={styles.statRow}>
              <View style={styles.statLeft}>
                <Icon name={online ? 'wifi' : 'wifi-off'} size={16} color={colors.textMuted} />
                <Text style={styles.statLabel}>Connection</Text>
              </View>
              <Badge label={online ? 'Online' : 'Offline'} tone={online ? 'success' : 'warning'} dot />
            </View>

            <View style={styles.divider} />

            <View style={styles.statRow}>
              <View style={styles.statLeft}>
                <Icon name="upload-cloud" size={16} color={colors.textMuted} />
                <Text style={styles.statLabel}>Queued sales</Text>
              </View>
              <Text style={[styles.statValue, pendingCount > 0 && { color: colors.warning }]}>
                {pendingCount}
              </Text>
            </View>

            <View style={styles.divider} />

            <View style={styles.statRow}>
              <View style={styles.statLeft}>
                <Icon name="clock" size={16} color={colors.textMuted} />
                <Text style={styles.statLabel}>Last sync</Text>
              </View>
              <Text style={styles.statValue}>
                {lastSyncedAt ? new Date(lastSyncedAt).toLocaleString() : 'Never'}
              </Text>
            </View>

            <Button
              label={syncing || busy ? 'Syncing' : 'Sync Now'}
              icon="refresh-cw"
              onPress={runSync}
              loading={syncing || busy}
              disabled={!store || !online}
              variant="secondary"
              style={{ marginTop: spacing.md }}
            />
            {!online ? (
              <Text style={styles.note}>
                Queued sales send themselves as soon as the connection returns.
              </Text>
            ) : null}
          </View>
        </View>

        <Button label="Sign Out" variant="danger" icon="log-out" onPress={confirmSignOut} />

        {/* Which build this handset is running, in plain sight.
            It lived in Settings, which only an administrator can open — so the
            one question support always starts with ("what version are you on?")
            could not be answered by the person holding the phone. Tapping it
            asks the server whether there is a newer one. */}
        <BuildStamp />
      </ScrollView>
    </SafeAreaView>
  );
}

function LinkRow({
  icon,
  label,
  value,
  onPress,
}: {
  icon: IconName;
  label: string;
  value: string;
  onPress: () => void;
}) {
  return (
    <Pressable style={styles.linkRow} onPress={onPress}>
      <View style={styles.linkIcon}>
        <Icon name={icon} size={17} color={colors.primary} />
      </View>
      <View style={{ flex: 1 }}>
        <Text style={styles.linkLabel}>{label}</Text>
        <Text style={styles.linkValue} numberOfLines={1}>
          {value}
        </Text>
      </View>
      <Icon name="chevron-right" size={18} color={colors.textFaint} />
    </Pressable>
  );
}

/**
 * The version and build, at the foot of the screen everyone can reach.
 *
 * Tapping it asks the server whether there is a newer build — the same check
 * that runs on opening, forced past its throttle. If there is one, the update
 * screen comes up over the top by itself; there is nothing to navigate to.
 */
function BuildStamp() {
  const [checking, setChecking] = useState(false);

  async function check() {
    setChecking(true);
    try {
      await useAppUpdate.getState().check({ force: true });
      // `status` is read after the check, not from a render-time snapshot.
      if (useAppUpdate.getState().status === 'none') {
        Alert.alert('Up to date', 'This is the current build.');
      }
    } finally {
      setChecking(false);
    }
  }

  const build = installedBuild();

  return (
    <Pressable
      onPress={() => void check()}
      disabled={checking}
      style={({ pressed }) => [styles.stamp, pressed && styles.stampPressed]}
    >
      <View style={styles.stampRow}>
        <Icon name="tag" size={13} color={colors.textMuted} />
        <Text style={styles.stampVersion}>
          NG POS {installedVersion() || '—'}
          {build === null ? '' : ` · build ${build}`}
        </Text>
      </View>
      <Text style={styles.stampHint}>
        {checking ? 'Checking…' : 'Tap to check for updates'}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.canvas },

  profile: {
    alignItems: 'center',
    backgroundColor: colors.primaryDeep,
    borderRadius: radius.xl,
    paddingVertical: spacing.xl,
    paddingHorizontal: spacing.lg,
    overflow: 'hidden',
    ...shadow.raised,
  },
  profileGlow: {
    position: 'absolute',
    top: -80,
    left: -60,
    width: 220,
    height: 220,
    borderRadius: 110,
    backgroundColor: colors.primaryBright,
    opacity: 0.35,
  },
  avatar: {
    width: 68,
    height: 68,
    borderRadius: 34,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: { fontFamily: font.extrabold, fontSize: 24, color: colors.primaryDeep },
  name: {
    fontFamily: font.bold,
    fontSize: 20,
    color: colors.onDark,
    marginTop: spacing.md,
    letterSpacing: -0.3,
  },
  email: { fontFamily: font.regular, fontSize: 13, color: colors.onDarkMuted, marginTop: 2 },
  rolePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: 'rgba(255,255,255,0.13)',
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: radius.pill,
    marginTop: spacing.md,
  },
  roleText: {
    fontFamily: font.semibold,
    fontSize: 11,
    color: colors.onDark,
    textTransform: 'capitalize',
  },

  stamp: {
    alignItems: 'center',
    gap: 3,
    marginTop: spacing.md,
    paddingTop: spacing.lg,
    paddingBottom: spacing.sm,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  stampPressed: { opacity: 0.55 },
  stampRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  stampVersion: {
    fontFamily: font.semibold,
    fontSize: 13,
    color: colors.textMuted,
    letterSpacing: 0.3,
  },
  stampHint: { fontFamily: font.regular, fontSize: 11, color: colors.textFaint },

  card: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.lg,
    ...shadow.card,
  },
  divider: { height: 1, backgroundColor: colors.border, marginVertical: spacing.md },

  linkRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  linkIcon: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: colors.primarySoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  linkLabel: { fontFamily: font.regular, fontSize: 12, color: colors.textMuted },
  linkValue: { fontFamily: font.semibold, fontSize: 15, color: colors.text, marginTop: 1 },

  statRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  statLeft: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  statLabel: { fontFamily: font.medium, fontSize: 14, color: colors.textMuted },
  statValue: { fontFamily: font.semibold, fontSize: 13, color: colors.text },

  note: {
    fontFamily: font.regular,
    fontSize: 12,
    color: colors.textMuted,
    textAlign: 'center',
    marginTop: spacing.sm,
  },
});
