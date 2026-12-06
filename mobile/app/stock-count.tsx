import React, { useMemo, useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { FlashList } from '@shopify/flash-list';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { useQueryClient } from '@tanstack/react-query';

import { stockCounts } from '../src/api/endpoints';
import { errorMessage } from '../src/api/client';
import { useCan } from '../src/store/auth';
import { useStoreSelection } from '../src/store/storeSelection';
import { filterCatalogue, useCatalogue } from '../src/hooks/useCatalogue';
import { useLayout } from '../src/ui/responsive';
import { colors, font, radius, spacing } from '../src/theme';
import { Button, EmptyState, Icon, Loading, Toggle } from '../src/ui/components';

/**
 * Shelf count (client request 2026-12-06). Type what is physically on the shelf
 * for the products you counted; untouched products are left as they are. Saving
 * sets the shop's stock to the counts and keeps "should be vs found" for the
 * Count Differences report. Staff never see the system stock (client
 * 2026-12-06: keep the count honest); admins can choose "Independent count"
 * to hide it on their own phone too.
 */
export default function StockCountScreen() {
  const store = useStoreSelection((s) => s.selected);
  const canCount = useCan('stock.adjust');
  const seesSystem = useCan('costs.view');
  const layout = useLayout();
  const queryClient = useQueryClient();
  const storeId = store?.id ?? null;
  const catalogue = useCatalogue(storeId);

  const [blindChoice, setBlind] = useState(false);
  const blind = blindChoice || !seesSystem;
  const [search, setSearch] = useState('');
  const [counts, setCounts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const results = useMemo(
    () => filterCatalogue(catalogue.data?.items ?? [], search, null),
    [catalogue.data, search]
  );
  const entered = Object.entries(counts).filter(([, v]) => v.trim() !== '');
  const invalid = entered.some(([, v]) => !/^\d+(\.\d{1,3})?$/.test(v.trim()));

  function confirmSave() {
    if (!entered.length || invalid || !store) return;
    Alert.alert(
      'Save this count?',
      `${entered.length} product${entered.length === 1 ? '' : 's'} at ${store.name}. Stock is set to what you typed; anything different is recorded as short or over.`,
      [
        { text: 'Keep counting', style: 'cancel' },
        { text: 'Save', onPress: () => void save() },
      ]
    );
  }

  async function save() {
    if (!storeId) return;
    setBusy(true);
    try {
      const saved = await stockCounts.save({
        store_id: storeId,
        blind,
        lines: entered.map(([product_id, v]) => ({ product_id, counted: Number(v.trim()) })),
      });
      void queryClient.invalidateQueries({ queryKey: ['catalogue', storeId] });
      void queryClient.invalidateQueries({ queryKey: ['stock-counts'] });
      setCounts({});
      const off = saved.items.filter((i) => !i.matched);
      const go = () => router.replace({ pathname: '/stock-counts', params: { open: saved.id } });
      if (!off.length) {
        Alert.alert('Count saved', 'Every product matched opening + received − sold.', [{ text: 'OK', onPress: go }]);
        return;
      }
      // The client's ask: tell the shop straight away that it does not add up
      // (the owner is told too, by the mismatch alert on their phone).
      // Staff get names only — no book figure to copy on a recount.
      const shown = off.slice(0, 6).map((i) =>
        i.expected == null || i.difference == null
          ? `• ${i.product_name}: counted ${i.counted}`
          : `• ${i.product_name}: should be ${i.expected}, counted ${i.counted} (${i.difference < 0 ? `${-i.difference} short` : `${i.difference} over`})`
      );
      Alert.alert(
        `Closing stock does not match — ${off.length} product${off.length === 1 ? '' : 's'}`,
        [
          'These do not match opening + received − sold:',
          '',
          ...shown,
          ...(off.length > 6 ? [`…and ${off.length - 6} more`] : []),
          '',
          'The owner has been notified.',
        ].join('\n'),
        [{ text: 'See details', onPress: go }]
      );
    } catch (err) {
      Alert.alert("Couldn't save the count", errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (!store) {
    return (
      <SafeAreaView style={styles.safe} edges={['bottom']}>
        <EmptyState icon="home" title="No store selected" hint="Choose a store from the Sell tab." />
      </SafeAreaView>
    );
  }
  if (!canCount) {
    return (
      <SafeAreaView style={styles.safe} edges={['bottom']}>
        <EmptyState icon="lock" title="Not available for your role" hint="Ask a manager or an administrator." />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safe} edges={['bottom']}>
      <View style={{ paddingHorizontal: layout.gutter, paddingTop: spacing.md, gap: spacing.sm }}>
        <Text style={styles.title}>Counting {store.name}</Text>
        {seesSystem ? (
          <Toggle
            label="Independent count"
            hint="Hides what the system expects, so the count is honest."
            value={blindChoice}
            onChange={setBlind}
          />
        ) : (
          <Text style={styles.expected}>Count what is on the shelf. The system figure is hidden.</Text>
        )}
        <View style={styles.searchBox}>
          <Icon name="search" size={16} color={colors.textFaint} />
          <TextInput
            value={search}
            onChangeText={setSearch}
            placeholder="Find a product"
            placeholderTextColor={colors.textFaint}
            style={styles.searchInput}
            autoCorrect={false}
            autoCapitalize="none"
          />
          {search ? (
            <Pressable onPress={() => setSearch('')} hitSlop={10}>
              <Icon name="x" size={16} color={colors.textFaint} />
            </Pressable>
          ) : null}
        </View>
      </View>

      {catalogue.isLoading ? (
        <Loading label="Loading the catalogue" />
      ) : (
        <FlashList
          data={results}
          keyExtractor={(p) => p.id}
          extraData={{ counts, blind }}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingHorizontal: layout.gutter, paddingBottom: spacing.xxl }}
          ListEmptyComponent={<EmptyState icon="search" title="No products match" />}
          renderItem={({ item }) => {
            const v = counts[item.id] ?? '';
            const bad = v.trim() !== '' && !/^\d+(\.\d{1,3})?$/.test(v.trim());
            const diff = !blind && v.trim() !== '' && !bad ? Number(v) - item.quantity : 0;
            return (
              <View style={styles.row}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.name} numberOfLines={2}>{item.name}</Text>
                  {!blind ? (
                    <Text style={styles.expected}>
                      Should be {item.quantity}
                      {diff !== 0 ? (
                        <Text style={{ color: diff < 0 ? colors.danger : colors.success }}>
                          {'  '}{diff < 0 ? `${Math.round(-diff * 1000) / 1000} short` : `${Math.round(diff * 1000) / 1000} over`}
                        </Text>
                      ) : null}
                    </Text>
                  ) : null}
                </View>
                <TextInput
                  value={v}
                  onChangeText={(t) => setCounts((c) => ({ ...c, [item.id]: t }))}
                  placeholder="Count"
                  placeholderTextColor={colors.textFaint}
                  keyboardType="decimal-pad"
                  style={[styles.input, bad && { borderColor: colors.danger }]}
                />
              </View>
            );
          }}
        />
      )}

      <View style={[styles.footer, { paddingHorizontal: layout.gutter }]}>
        <Text style={styles.footerText}>
          {invalid ? 'Fix the counts marked red' : `${entered.length} counted · the rest stay as they are`}
        </Text>
        <Button
          label={busy ? 'Saving…' : 'Save count'}
          icon="check"
          size="lg"
          disabled={!entered.length || invalid || busy}
          onPress={confirmSave}
        />
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.canvas },
  title: { fontFamily: font.semibold, fontSize: 18, color: colors.text },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    height: 48,
    marginBottom: spacing.sm,
  },
  searchInput: { flex: 1, fontFamily: font.medium, fontSize: 15, color: colors.text, padding: 0 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    marginBottom: spacing.sm,
  },
  name: { fontFamily: font.medium, fontSize: 15, color: colors.text },
  expected: { fontFamily: font.regular, fontSize: 13, color: colors.textMuted, marginTop: 2 },
  input: {
    width: 90,
    height: 44,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: radius.md,
    paddingHorizontal: spacing.sm,
    fontFamily: font.semibold,
    fontSize: 16,
    color: colors.text,
    textAlign: 'right',
    backgroundColor: colors.surface,
  },
  footer: {
    gap: spacing.sm,
    paddingVertical: spacing.md,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    backgroundColor: colors.surface,
  },
  footerText: { fontFamily: font.medium, fontSize: 13, color: colors.textMuted },
});
