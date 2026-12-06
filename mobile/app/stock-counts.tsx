import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useQuery } from '@tanstack/react-query';
import { useLocalSearchParams } from 'expo-router';

import { stockCounts } from '../src/api/endpoints';
import { errorMessage } from '../src/api/client';
import { useCan } from '../src/store/auth';
import { useLayout } from '../src/ui/responsive';
import { colors, font, formatKwacha, spacing } from '../src/theme';
import { Badge, Button, Card, EmptyState, Loading, Select, Toggle } from '../src/ui/components';
import { shareStatement } from '../src/printing/csv';
import type { StockCountDetail, StockCountSummary } from '../src/api/types';

const q3 = (n: number) => String(Math.round(n * 1000) / 1000);

/**
 * Every shelf count, newest first: who counted, short/over lines and quantity,
 * and for admins (costs.view) the kwacha value. Tap a count for its lines.
 */
export default function StockCountsScreen() {
  const layout = useLayout();
  const params = useLocalSearchParams<{ open?: string }>();
  const [open, setOpen] = useState<string | null>(params.open ?? null);
  const [shop, setShop] = useState<string>('all');

  const list = useQuery({ queryKey: ['stock-counts'], queryFn: () => stockCounts.list({}) });
  const shops = [...new Map((list.data ?? []).map((c) => [c.store_id, c.store_name])).entries()];
  const rows = (list.data ?? []).filter((c) => shop === 'all' || c.store_id === shop);

  return (
    <SafeAreaView style={styles.safe} edges={['bottom']}>
      <ScrollView contentContainerStyle={{ padding: layout.gutter, gap: spacing.md }}>
        {shops.length > 1 ? (
          <Select
            label="Shop"
            value={shop}
            options={[{ value: 'all', label: 'All shops' }, ...shops.map(([value, label]) => ({ value, label }))]}
            onChange={setShop}
          />
        ) : null}
        {list.isLoading ? <Loading label="Loading counts" /> : null}
        {list.error ? <Text style={styles.err}>{errorMessage(list.error)}</Text> : null}
        {list.data && rows.length === 0 ? (
          <EmptyState icon="check-square" title="No counts yet" hint="Counts entered on More → Stock Count show here." />
        ) : null}
        {rows.map((c) => (
          <CountCard key={c.id} count={c} open={open === c.id} onToggle={() => setOpen(open === c.id ? null : c.id)} />
        ))}
      </ScrollView>
    </SafeAreaView>
  );
}

function CountCard({ count: c, open, onToggle }: { count: StockCountSummary; open: boolean; onToggle: () => void }) {
  const showCosts = useCan('costs.view');
  return (
    <Card>
      <Pressable onPress={onToggle}>
        <View style={styles.head}>
          <Text style={styles.shop}>{c.store_name}</Text>
          <Badge label={c.blind ? 'Independent' : 'Shop count'} tone={c.blind ? 'info' : 'neutral'} />
        </View>
        <Text style={styles.meta}>
          {new Date(c.created_at).toLocaleString()} · {c.user_name}
          {c.device_name ? ` · ${c.device_name}` : ''}
        </Text>
        <Text style={styles.meta}>{c.lines} products counted</Text>
        {c.short_qty == null ? (
          <Text style={[styles.line, { color: c.short_lines + c.over_lines ? colors.danger : colors.textMuted }]}>
            {c.short_lines + c.over_lines ? `${c.short_lines + c.over_lines} products did not match` : 'Everything matched'}
          </Text>
        ) : (
          <>
            <Text style={[styles.line, { color: c.short_lines ? colors.danger : colors.textMuted }]}>
              Short: {c.short_lines} lines, {q3(c.short_qty)} units
              {showCosts && c.short_value != null ? ` · sale ${formatKwacha(c.short_value)} · cost ${formatKwacha(c.short_cost_value ?? 0)}` : ''}
            </Text>
            <Text style={[styles.line, { color: c.over_lines ? colors.success : colors.textMuted }]}>
              Over: {c.over_lines} lines, {q3(c.over_qty ?? 0)} units
              {showCosts && c.over_value != null ? ` · sale ${formatKwacha(c.over_value)} · cost ${formatKwacha(c.over_cost_value ?? 0)}` : ''}
            </Text>
          </>
        )}
      </Pressable>
      {open ? <CountLines id={c.id} /> : null}
    </Card>
  );
}

function CountLines({ id }: { id: string }) {
  const showCosts = useCan('costs.view');
  const [all, setAll] = useState(false);
  const detail = useQuery({ queryKey: ['stock-count', id], queryFn: () => stockCounts.get(id) });
  if (detail.isLoading) return <Loading label="Loading lines" />;
  if (detail.error || !detail.data) return <Text style={styles.err}>{errorMessage(detail.error)}</Text>;
  const items = detail.data.items.filter((i) => all || !i.matched);

  return (
    <View style={{ marginTop: spacing.md, gap: spacing.sm }}>
      <Toggle label="Show matching lines too" value={all} onChange={setAll} />
      {items.length === 0 ? <Text style={styles.meta}>Every counted line matched.</Text> : null}
      {items.map((i) => (
        <View key={i.product_id} style={styles.item}>
          <Text style={styles.itemName}>{i.product_name}</Text>
          {i.expected == null || i.difference == null ? (
            <Text style={[styles.meta, !i.matched && { color: colors.danger }]}>
              Counted {q3(i.counted)}{i.matched ? '' : ' · does not match'}
            </Text>
          ) : (
          <>
          <Text style={styles.meta}>
            Opening {q3(i.opening ?? 0)}
            {i.since ? ` (${new Date(i.since).toLocaleDateString()})` : ''}
            {i.received ? ` + received ${q3(i.received)}` : ''}
            {i.sold ? ` − sold ${q3(i.sold)}` : ''}
            {i.sent ? ` − sent ${q3(i.sent)}` : ''}
            {i.adjusted ? ` ${i.adjusted < 0 ? '−' : '+'} adjusted ${q3(Math.abs(i.adjusted))}` : ''}
          </Text>
          <Text style={styles.meta}>
            = should be {q3(i.expected)} · counted {q3(i.counted)}
          </Text>
          {i.difference !== 0 ? (
            <Text style={[styles.line, { color: i.difference < 0 ? colors.danger : colors.success }]}>
              {i.difference < 0 ? `${q3(-i.difference)} short` : `${q3(i.difference)} over`}
              {showCosts && i.value != null ? ` · sale ${formatKwacha(Math.abs(i.value))} · cost ${formatKwacha(Math.abs(i.cost_value ?? 0))}` : ''}
            </Text>
          ) : null}
          </>
          )}
        </View>
      ))}
      <View style={styles.buttons}>
        <Button label="PDF" icon="file-text" variant="secondary" onPress={() => void exportCount('pdf', detail.data!, showCosts)} />
        <Button label="Excel" icon="grid" variant="secondary" onPress={() => void exportCount('csv', detail.data!, showCosts)} />
      </View>
    </View>
  );
}

function exportCount(format: 'pdf' | 'csv', d: StockCountDetail, showCosts: boolean) {
  const cols = showCosts
    ? ['Product', 'Opening', 'Received', 'Sold', 'Sent', 'Adjusted', 'Should be', 'Counted', 'Difference', 'Sale value', 'Cost value']
    : ['Product', 'Counted', 'Matches'];
  const n = (v: number | null) => q3(v ?? 0);
  const short = d.items.reduce((n, i) => n + Math.min(i.value ?? 0, 0), 0);
  const over = d.items.reduce((n, i) => n + Math.max(i.value ?? 0, 0), 0);
  const shortCost = d.items.reduce((n, i) => n + Math.min(i.cost_value ?? 0, 0), 0);
  const overCost = d.items.reduce((n, i) => n + Math.max(i.cost_value ?? 0, 0), 0);
  return shareStatement(
    format,
    {
      title: 'Stock count',
      subject: `${d.store_name} — ${new Date(d.created_at).toLocaleDateString()}`,
      meta: [
        `Counted by ${d.user_name}${d.device_name ? ` on ${d.device_name}` : ''}`,
        d.blind ? 'Independent count' : 'Shop count',
        ...(showCosts
          ? [`Short at sale: ${formatKwacha(-short)}  Over at sale: ${formatKwacha(over)}`,
             `Short at cost: ${formatKwacha(-shortCost)}  Over at cost: ${formatKwacha(overCost)}`]
          : []),
      ],
      columns: cols.map((label) => ({ label })),
      rows: d.items.map((i) =>
        showCosts
          ? [i.product_name, n(i.opening), n(i.received), n(i.sold), n(i.sent), n(i.adjusted), n(i.expected),
             q3(i.counted), n(i.difference), formatKwacha(i.value ?? 0), formatKwacha(i.cost_value ?? 0)]
          : [i.product_name, q3(i.counted), i.matched ? 'Yes' : 'No']
      ),
      empty: 'Nothing counted.',
    },
    `Stock-Count-${d.store_name}-${d.created_at.slice(0, 10)}`
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.canvas },
  err: { color: colors.danger },
  head: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 },
  shop: { fontFamily: font.semibold, fontSize: 16, color: colors.text },
  meta: { fontSize: 13, color: colors.textMuted },
  line: { fontSize: 14, fontFamily: font.medium, marginTop: 2 },
  item: { borderTopWidth: 1, borderTopColor: colors.border, paddingTop: spacing.sm },
  itemName: { fontSize: 15, color: colors.text, fontFamily: font.medium },
  buttons: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.sm },
});
