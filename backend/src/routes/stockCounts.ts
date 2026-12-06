import { Router } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';

import { prisma } from '../prisma.js';
import { env } from '../env.js';
import { asyncHandler } from '../middleware/error.js';
import { assertStoreAccess, authenticate, currentUser, requireCapability } from '../middleware/auth.js';
import { mayViewCosts } from '../lib/capabilities.js';
import { num } from '../lib/serialize.js';
import { badRequest, notFound } from '../lib/errors.js';
import { dayRangeIn } from '../lib/time.js';

/**
 * Shelf counts (client request 2026-12-06): an independent counter, or the shop
 * itself at month-end, enters what is physically there. The app keeps what the
 * books said at that moment beside it, sets stock to the count, and reports the
 * differences. Only `costs.view` (admins) sees what the books said and the
 * kwacha values; staff learn only WHICH lines did not match, so their count
 * stays honest (client 2026-12-06).
 */
export const stockCountsRouter = Router();
stockCountsRouter.use(authenticate);

const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const countBody = z.object({
  store_id: z.string().uuid(),
  blind: z.boolean().default(false),
  note: z.string().max(500).optional(),
  lines: z
    .array(z.object({ product_id: z.string().uuid(), counted: z.number().min(0).max(1e8) }))
    .min(1)
    .max(5000),
});

stockCountsRouter.post(
  '/',
  requireCapability('stock.adjust'),
  asyncHandler(async (req, res) => {
    const body = countBody.parse(req.body);
    const user = currentUser(req);
    await assertStoreAccess(user, body.store_id);
    const showSystem = await mayViewCosts(user);

    const ids = [...new Set(body.lines.map((l) => l.product_id))];
    if (ids.length !== body.lines.length) throw badRequest('A product is listed twice in this count.');
    const products = await prisma.product.findMany({
      where: { id: { in: ids }, organizationId: user.organizationId },
      select: { id: true, name: true, costPrice: true, sellingPrice: true },
    });
    if (products.length !== ids.length) throw notFound('A product in this count was not found.');
    const productBy = new Map(products.map((p) => [p.id, p]));
    const shopPrices = await prisma.storePrice.findMany({
      where: { storeId: body.store_id, productId: { in: ids } },
      select: { productId: true, price: true },
    });
    const shopPriceBy = new Map(shopPrices.map((s) => [s.productId, s.price]));

    const count = await prisma.$transaction(
      async (tx) => {
        // Lock the shelf rows so a sale landing mid-count cannot slip between
        // "what the books said" and the write.
        const shelf = await tx.$queryRaw<{ product_id: string; quantity: number }[]>`
          SELECT product_id, quantity::float8 AS quantity FROM inventory
          WHERE store_id = ${body.store_id} AND product_id IN (${Prisma.join(ids)})
          FOR UPDATE`;
        const before = new Map(shelf.map((r) => [r.product_id, r.quantity]));

        const created = await tx.stockCount.create({
          data: {
            storeId: body.store_id,
            userId: user.id,
            userName: user.fullName || user.email,
            deviceName: req.session?.deviceName ?? null,
            blind: body.blind || !showSystem,
            note: body.note?.trim() || null,
            items: {
              create: body.lines.map((l) => {
                const p = productBy.get(l.product_id)!;
                return {
                  productId: p.id,
                  productName: p.name,
                  expected: new Prisma.Decimal(before.get(p.id) ?? 0),
                  counted: new Prisma.Decimal(l.counted),
                  costPrice: p.costPrice,
                  salePrice: shopPriceBy.get(p.id) ?? p.sellingPrice,
                };
              }),
            },
          },
        });

        const reference = `Stock count ${created.createdAt.toISOString().slice(0, 10)}`;
        for (const l of body.lines) {
          const diff = Math.round((l.counted - (before.get(l.product_id) ?? 0)) * 1000) / 1000;
          if (diff === 0) continue;
          await tx.inventory.upsert({
            where: { storeId_productId: { storeId: body.store_id, productId: l.product_id } },
            create: { storeId: body.store_id, productId: l.product_id, quantity: new Prisma.Decimal(l.counted) },
            update: { quantity: new Prisma.Decimal(l.counted) },
          });
          await tx.stockMovement.create({
            data: {
              storeId: body.store_id,
              productId: l.product_id,
              type: 'adjustment',
              quantity: new Prisma.Decimal(diff),
              balance: new Prisma.Decimal(l.counted),
              reference,
              note: created.id,
              userId: user.id,
            },
          });
        }
        return created;
      },
      { timeout: 60_000 }
    );

    res.status(201).json(await countDetail(count.id, user.organizationId, showSystem));
  })
);

/** Counts for one shop (or every shop the caller reaches), newest first, with totals. */
stockCountsRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const q = z
      .object({
        store_id: z.string().uuid().optional(),
        from: dateKey.optional(),
        to: dateKey.optional(),
        /** ISO time: only counts after it that did NOT match (the owner's mismatch alert). */
        since: z.string().datetime().optional(),
      })
      .parse(req.query);
    const user = currentUser(req);
    if (q.store_id) await assertStoreAccess(user, q.store_id);
    const showCosts = await mayViewCosts(user);

    const scope = q.store_id
      ? Prisma.sql`AND c.store_id = ${q.store_id}`
      : user.role !== 'ORG_ADMIN' && user.assignedStores.length > 0
        ? Prisma.sql`AND c.store_id IN (${Prisma.join(user.assignedStores)})`
        : Prisma.empty;
    const from = q.from ? Prisma.sql`AND c.created_at >= ${dayRangeIn(q.from, env.REPORT_TIMEZONE).start}` : Prisma.empty;
    const to = q.to ? Prisma.sql`AND c.created_at < ${dayRangeIn(q.to, env.REPORT_TIMEZONE).end}` : Prisma.empty;
    const since = q.since
      ? Prisma.sql`AND c.created_at > ${new Date(q.since)}
          AND EXISTS (SELECT 1 FROM stock_count_items x WHERE x.count_id = c.id AND x.counted <> x.expected)`
      : Prisma.empty;

    const rows = await prisma.$queryRaw<
      {
        id: string;
        store_id: string;
        store_name: string;
        created_at: Date;
        user_name: string;
        device_name: string | null;
        blind: boolean;
        note: string | null;
        lines: number;
        short_lines: number;
        over_lines: number;
        short_qty: number;
        over_qty: number;
        short_value: number;
        over_value: number;
        short_cost_value: number;
        over_cost_value: number;
      }[]
    >`
      SELECT c.id, c.store_id, s.name AS store_name, c.created_at, c.user_name, c.device_name, c.blind, c.note,
             COUNT(i.id)::int AS lines,
             COUNT(*) FILTER (WHERE i.counted < i.expected)::int AS short_lines,
             COUNT(*) FILTER (WHERE i.counted > i.expected)::int AS over_lines,
             COALESCE(SUM(GREATEST(i.expected - i.counted, 0)), 0)::float8 AS short_qty,
             COALESCE(SUM(GREATEST(i.counted - i.expected, 0)), 0)::float8 AS over_qty,
             COALESCE(SUM(GREATEST(i.expected - i.counted, 0) * i.sale_price), 0)::float8 AS short_value,
             COALESCE(SUM(GREATEST(i.counted - i.expected, 0) * i.sale_price), 0)::float8 AS over_value,
             COALESCE(SUM(GREATEST(i.expected - i.counted, 0) * i.cost_price), 0)::float8 AS short_cost_value,
             COALESCE(SUM(GREATEST(i.counted - i.expected, 0) * i.cost_price), 0)::float8 AS over_cost_value
      FROM stock_counts c
      JOIN stores s ON s.id = c.store_id
      LEFT JOIN stock_count_items i ON i.count_id = c.id
      WHERE s.organization_id = ${user.organizationId} ${scope} ${from} ${to} ${since}
      GROUP BY c.id, s.name
      ORDER BY c.created_at DESC
      LIMIT 500`;

    res.json(
      rows.map((r) =>
        showCosts ? r : { ...r, short_qty: null, over_qty: null, short_value: null, over_value: null, short_cost_value: null, over_cost_value: null }
      )
    );
  })
);

/**
 * Sales that took a product below zero at a shop AFTER it was counted there —
 * selling what the count says is not on the shelf. Owner alert, polled by the
 * app like the below-cost one.
 */
stockCountsRouter.get(
  '/oversold',
  requireCapability('costs.view'),
  asyncHandler(async (req, res) => {
    const q = z.object({ since: z.string().datetime() }).parse(req.query);
    const user = currentUser(req);
    const rows = await prisma.$queryRaw<
      {
        transaction_id: string | null;
        receipt_number: string | null;
        created_at: Date;
        store_name: string;
        product_name: string;
        quantity: number;
        balance: number;
      }[]
    >`
      SELECT t.id AS transaction_id, m.reference AS receipt_number, m.created_at, s.name AS store_name,
             p.name AS product_name, (-m.quantity)::float8 AS quantity, m.balance::float8 AS balance
      FROM stock_movements m
      JOIN stores s ON s.id = m.store_id
      JOIN products p ON p.id = m.product_id
      LEFT JOIN transactions t ON t.receipt_number = m.reference AND t.store_id = m.store_id
      WHERE s.organization_id = ${user.organizationId}
        AND m.type = 'sale' AND m.balance < 0 AND m.created_at > ${new Date(q.since)}
        AND EXISTS (
          SELECT 1 FROM stock_count_items i JOIN stock_counts c ON c.id = i.count_id
          WHERE c.store_id = m.store_id AND i.product_id = m.product_id AND c.created_at < m.created_at)
      ORDER BY m.created_at
      LIMIT 50`;
    res.json(rows);
  })
);

stockCountsRouter.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const user = currentUser(req);
    const detail = await countDetail(id, user.organizationId, await mayViewCosts(user));
    await assertStoreAccess(user, detail.store_id);
    res.json(detail);
  })
);

async function countDetail(id: string, organizationId: string, showCosts: boolean) {
  const c = await prisma.stockCount.findFirst({
    where: { id, store: { organizationId } },
    include: { store: { select: { name: true } }, items: { orderBy: { productName: 'asc' } } },
  });
  if (!c) throw notFound('Stock count not found.');

  // Where each line's expected figure came from, since the product's previous
  // count at this shop (or the 1st of the month): opening + received - sold
  // - sent + adjusted = expected. Count adjustments themselves are left out.
  const tz = env.REPORT_TIMEZONE;
  const flows = await prisma.$queryRaw<
    { product_id: string; since: Date; received: number; sold: number; sent: number; adjusted: number }[]
  >`
    SELECT i.product_id, w.since,
           COALESCE(SUM(m.quantity) FILTER (WHERE m.type IN ('purchase', 'transfer_in')), 0)::float8 AS received,
           COALESCE(-SUM(m.quantity) FILTER (WHERE m.type IN ('sale', 'refund')), 0)::float8 AS sold,
           COALESCE(-SUM(m.quantity) FILTER (WHERE m.type = 'transfer_out'), 0)::float8 AS sent,
           COALESCE(SUM(m.quantity) FILTER (WHERE m.type = 'adjustment'), 0)::float8 AS adjusted
    FROM stock_count_items i
    JOIN stock_counts c ON c.id = i.count_id
    CROSS JOIN LATERAL (
      SELECT COALESCE(
        (SELECT c2.created_at FROM stock_counts c2 JOIN stock_count_items i2 ON i2.count_id = c2.id
         WHERE c2.store_id = c.store_id AND i2.product_id = i.product_id AND c2.created_at < c.created_at
         ORDER BY c2.created_at DESC LIMIT 1),
        (date_trunc('month', (c.created_at AT TIME ZONE 'UTC') AT TIME ZONE ${tz}) AT TIME ZONE ${tz}) AT TIME ZONE 'UTC'
      ) AS since
    ) w
    LEFT JOIN stock_movements m
      ON m.store_id = c.store_id AND m.product_id = i.product_id
     AND m.created_at > w.since AND m.created_at < c.created_at
     AND (m.reference IS NULL OR m.reference NOT LIKE 'Stock count%')
    WHERE c.id = ${c.id}
    GROUP BY i.product_id, w.since`;
  const flowBy = new Map(flows.map((f) => [f.product_id, f]));
  const r3 = (n: number) => Math.round(n * 1000) / 1000;

  return {
    id: c.id,
    store_id: c.storeId,
    store_name: c.store.name,
    created_at: c.createdAt,
    user_name: c.userName,
    device_name: c.deviceName,
    blind: c.blind,
    note: c.note,
    items: c.items.map((i) => {
      const difference = r3(num(i.counted) - num(i.expected));
      const f = flowBy.get(i.productId);
      const received = r3(f?.received ?? 0);
      const sold = r3(f?.sold ?? 0);
      const sent = r3(f?.sent ?? 0);
      const adjusted = r3(f?.adjusted ?? 0);
      const line = {
        product_id: i.productId,
        product_name: i.productName,
        counted: num(i.counted),
        matched: difference === 0,
      };
      // Staff: no book figures at all, or the next count could be copied.
      if (!showCosts) {
        return { ...line, since: null, opening: null, received: null, sold: null, sent: null, adjusted: null,
          expected: null, difference: null, cost_price: null, sale_price: null, value: null, cost_value: null };
      }
      return {
        ...line,
        since: f?.since ?? null,
        opening: r3(num(i.expected) - received + sold + sent - adjusted),
        received,
        sold,
        sent,
        adjusted,
        expected: num(i.expected),
        difference,
        cost_price: num(i.costPrice),
        sale_price: num(i.salePrice),
        /** Difference at sale price (what the client holds staff to). */
        value: Math.round(difference * num(i.salePrice) * 100) / 100,
        cost_value: Math.round(difference * num(i.costPrice) * 100) / 100,
      };
    }),
  };
}
