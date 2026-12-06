import { useEffect } from 'react';
import { AppState, Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import * as Notifications from 'expo-notifications';

import { analytics, stockCounts } from '../api/endpoints';
import { useAuth, useCan } from '../store/auth';
import { formatKwacha } from '../theme';
import { ensureNotificationPermission } from './reminder';

const SEEN_KEY = 'below_cost_seen';
const CHANNEL = 'below-cost';
const EVERY_MS = 60_000;
const OVERSOLD_SEEN_KEY = 'oversold_seen';
const OVERSOLD_CHANNEL = 'oversold-after-count';
const MISMATCH_SEEN_KEY = 'count_mismatch_seen';

/** A shop posted closing stock that does not match opening + received − sold. */
async function checkCountMismatch() {
  const seen = await SecureStore.getItemAsync(MISMATCH_SEEN_KEY);
  if (!seen) {
    await SecureStore.setItemAsync(MISMATCH_SEEN_KEY, new Date().toISOString());
    return;
  }
  const rows = await stockCounts.list({ since: seen });
  if (!rows.length) return;
  if (await ensureNotificationPermission()) {
    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync(OVERSOLD_CHANNEL, {
        name: 'Stock count problems',
        importance: Notifications.AndroidImportance.HIGH,
      });
    }
    for (const c of rows.slice(0, 5)) {
      const value = c.short_value != null ? ` (${formatKwacha(c.short_value)} short)` : '';
      await Notifications.scheduleNotificationAsync({
        content: {
          title: `Closing stock mismatch · ${c.store_name}`,
          body: `${c.short_lines} short, ${c.over_lines} over${value} — counted by ${c.user_name}`,
          data: { route: `/stock-counts?open=${c.id}` },
          ...(Platform.OS === 'android' ? { channelId: OVERSOLD_CHANNEL } : {}),
        },
        trigger: null,
      });
    }
  }
  const newest = Math.max(...rows.map((r) => new Date(r.created_at).getTime()));
  await SecureStore.setItemAsync(MISMATCH_SEEN_KEY, new Date(newest + 1).toISOString());
}

async function checkBelowCost() {
  const seen = await SecureStore.getItemAsync(SEEN_KEY);
  if (!seen) {
    // First run on this phone: start from now, don't replay history.
    await SecureStore.setItemAsync(SEEN_KEY, new Date().toISOString());
    return;
  }
  const rows = await analytics.belowCostSales({ since: seen });
  if (!rows.length) return;
  if (await ensureNotificationPermission()) {
    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync(CHANNEL, {
        name: 'Below-cost sales',
        importance: Notifications.AndroidImportance.HIGH,
      });
    }
    for (const r of rows.slice(0, 5)) {
      await Notifications.scheduleNotificationAsync({
        content: {
          title: 'Sold below cost',
          body: `${r.product_name} × ${r.quantity} at ${r.store_name} by ${r.cashier_name || 'unknown'} — loss ${formatKwacha(r.loss)}`,
          data: { route: `/transaction/${r.transaction_id}` },
          ...(Platform.OS === 'android' ? { channelId: CHANNEL } : {}),
        },
        trigger: null,
      });
    }
  }
  const newest = Math.max(...rows.map((r) => new Date(r.created_at).getTime()));
  await SecureStore.setItemAsync(SEEN_KEY, new Date(newest + 1).toISOString());
}

/**
 * A sale that took a product below zero at a shop after it was counted there:
 * the till sold what the count says is not on the shelf (client 2026-12-06).
 */
async function checkOversold() {
  const seen = await SecureStore.getItemAsync(OVERSOLD_SEEN_KEY);
  if (!seen) {
    await SecureStore.setItemAsync(OVERSOLD_SEEN_KEY, new Date().toISOString());
    return;
  }
  const rows = await stockCounts.oversold(seen);
  if (!rows.length) return;
  if (await ensureNotificationPermission()) {
    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync(OVERSOLD_CHANNEL, {
        name: 'Sold more than counted',
        importance: Notifications.AndroidImportance.HIGH,
      });
    }
    for (const r of rows.slice(0, 5)) {
      await Notifications.scheduleNotificationAsync({
        content: {
          title: 'Sold more than the count',
          body: `${r.product_name} × ${r.quantity} at ${r.store_name} — stock now ${r.balance} (below the last count)`,
          data: r.transaction_id ? { route: `/transaction/${r.transaction_id}` } : {},
          ...(Platform.OS === 'android' ? { channelId: OVERSOLD_CHANNEL } : {}),
        },
        trigger: null,
      });
    }
  }
  const newest = Math.max(...rows.map((r) => new Date(r.created_at).getTime()));
  await SecureStore.setItemAsync(OVERSOLD_SEEN_KEY, new Date(newest + 1).toISOString());
}

/**
 * Tells an owner when a sale goes out below cost: asks the server once a
 * minute (while the app is open or recently backgrounded) for sales since the
 * last one it told about, and raises a local notification for each.
 * ponytail: polling, so nothing arrives while the app is fully closed. Real
 * push needs Firebase (FCM) set up for the app; add it if that matters.
 */
export function useBelowCostAlerts() {
  const user = useAuth((s) => s.user);
  const allowed = useCan('costs.view');

  useEffect(() => {
    if (!user || !allowed) return;
    let busy = false;

    const check = async () => {
      if (busy || AppState.currentState !== 'active') return;
      busy = true;
      // Independent: one failing (offline, server hiccup) never blocks the other.
      await checkBelowCost().catch(() => undefined);
      await checkOversold().catch(() => undefined);
      await checkCountMismatch().catch(() => undefined);
      busy = false;
    };

    void check();
    const timer = setInterval(check, EVERY_MS);
    const sub = AppState.addEventListener('change', (s) => s === 'active' && void check());
    return () => {
      clearInterval(timer);
      sub.remove();
    };
  }, [user, allowed]);
}
