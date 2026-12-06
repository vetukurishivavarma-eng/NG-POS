import { Router } from 'express';
import { z } from 'zod';

import { prisma } from '../prisma.js';
import { asyncHandler } from '../middleware/error.js';
import { assertStoreAccess, authenticate, currentUser, requireCapability } from '../middleware/auth.js';
import { serializeTransaction } from '../lib/serialize.js';
import { badRequest, notFound } from '../lib/errors.js';
import { nextAuditAction } from '../lib/auditContext.js';
import { dateKeyIn, dayRangeIn } from '../lib/time.js';
import { Prisma } from '@prisma/client';
import { mayViewCosts } from '../lib/capabilities.js';
import { env } from '../env.js';
import { correctSale, createSale } from '../services/sales.js';
import {
  ALL_STORES_ID,
  computeAllStoresDailyFigures,
  readDailyReport,
  snapshotStoreDay,
  todayKey,
} from '../services/dailyReport.js';

export const transactionsRouter = Router();
transactionsRouter.use(authenticate);

const include = { items: true, payments: true } as const;

const listQuery = z.object({
  store_id: z.string().uuid().optional(),
  type: z.enum(['sale', 'refund', 'credit_note']).optional(),
  status: z.enum(['pending', 'completed', 'refunded', 'voided']).optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  limit: z.coerce.number().min(1).max(200).default(50),
  offset: z.coerce.number().min(0).default(0),
});

transactionsRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const q = listQuery.parse(req.query);
    const user = currentUser(req);
    if (q.store_id) await assertStoreAccess(user, q.store_id);

    const rows = await prisma.transaction.findMany({
      where: {
        organizationId: user.organizationId,
        ...(q.store_id ? { storeId: q.store_id } : {}),
        ...(q.type ? { transactionType: q.type } : {}),
        ...(q.status ? { status: q.status } : {}),
        ...(q.from || q.to
          ? {
              createdAt: {
                ...(q.from ? { gte: new Date(q.from) } : {}),
                ...(q.to ? { lte: new Date(q.to) } : {}),
              },
            }
          : {}),
      },
      include,
      orderBy: { createdAt: 'desc' },
      take: q.limit,
      skip: q.offset,
    });

    res.json(rows.map(serializeTransaction));
  })
);

/** A shop login only sees its own shops; an admin or unassigned user sees all. */
function storeScope(user: ReturnType<typeof currentUser>) {
  return user.role !== 'ORG_ADMIN' && user.assignedStores.length > 0
    ? { storeId: { in: user.assignedStores } }
    : {};
}

/**
 * There is no customer table — a customer is whatever name the till typed on
 * the sale. This lists those names (with phone), most recent first, for the
 * statement picker. Registered before `/:id`.
 */
transactionsRouter.get(
  '/customers',
  asyncHandler(async (req, res) => {
    const q = z.object({ search: z.string().trim().optional() }).parse(req.query);
    const user = currentUser(req);

    const groups = await prisma.transaction.groupBy({
      by: ['customerName', 'customerPhone'],
      where: {
        organizationId: user.organizationId,
        ...storeScope(user),
        customerName: q.search ? { contains: q.search, mode: 'insensitive' } : { not: '' },
      },
      _count: { _all: true },
      _sum: { total: true },
      _max: { createdAt: true },
      orderBy: { _max: { createdAt: 'desc' } },
      take: 50,
    });

    // The statement matches names case-insensitively, so "John Banda" and
    // "john banda" are one customer here too. Groups arrive newest first, so
    // the first spelling seen is the most recent one.
    const merged = new Map<
      string,
      { name: string; phone: string; transaction_count: number; total: number; last_at: Date | null }
    >();
    for (const g of groups) {
      const name = g.customerName?.trim();
      if (!name) continue;
      const phone = g.customerPhone ?? '';
      const key = `${name.toLowerCase()}|${phone}`;
      const entry = merged.get(key) ?? { name, phone, transaction_count: 0, total: 0, last_at: g._max.createdAt };
      entry.transaction_count += g._count._all;
      entry.total += Number(g._sum.total ?? 0);
      merged.set(key, entry);
    }
    res.json([...merged.values()]);
  })
);

/** Every sale/refund to one customer, with how each was paid — the statement. */
transactionsRouter.get(
  '/customers/statement',
  asyncHandler(async (req, res) => {
    const q = z
      .object({ name: z.string().trim().min(1), phone: z.string().trim().optional() })
      .parse(req.query);
    const user = currentUser(req);

    const rows = await prisma.transaction.findMany({
      where: {
        organizationId: user.organizationId,
        ...storeScope(user),
        customerName: { equals: q.name, mode: 'insensitive' },
        ...(q.phone ? { customerPhone: q.phone } : {}),
      },
      include: { payments: true, store: { select: { name: true } } },
      orderBy: { createdAt: 'asc' },
      // ponytail: hard cap; page it if one customer ever passes this.
      take: 2000,
    });

    res.json(
      rows.map((t) => ({
        id: t.id,
        receipt_number: t.receiptNumber,
        transaction_type: t.transactionType,
        status: t.status,
        store_name: t.store.name,
        total: Number(t.total),
        created_at: t.createdAt,
        payments: t.payments.map((p) => ({ method: p.method, amount: Number(p.amount) })),
      }))
    );
  })
);

transactionsRouter.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const tx = await prisma.transaction.findFirst({
      where: { id: req.params.id, organizationId: currentUser(req).organizationId },
      include,
    });
    if (!tx) throw notFound('Transaction not found.');
    res.json(serializeTransaction(tx));
  })
);

/**
 * What a till may post.
 *
 * Deliberately narrower than `SaleInput`:
 *
 *  - **`unit_price` is allowed only from an administrator, and floored at the
 *    product's cost price.** The client asked for the till price to be locked:
 *    a cashier or shop login who sends a `unit_price` that differs from the
 *    shop/catalogue price is refused (`PRICE_LOCKED`) and told to discount
 *    instead. A `unit_price` equal to the resolved price is ignored, so the
 *    current app — which sends it on every line — keeps working. `persist_price`
 *    alongside an accepted override also updates that shop's standing price.
 *  - **`discount_amount`** is how everyone else sells cheaper: capped for a
 *    cashier at `MAX_CASHIER_DISCOUNT_PERCENT`, uncapped for a manager/admin,
 *    and always printed on the receipt without changing the stored price.
 *  - **`sale` only.** A client posting `transaction_type: "refund"` walked
 *    straight past the manager approval on `POST /:id/refund`, minting negative
 *    money and stock out of nothing. Reversals go through that route.
 *  - **No `reverses_id`.** Only the refund route may link a reversal.
 */
const saleSchema = z.object({
  store_id: z.string().uuid(),
  transaction_type: z.literal('sale').optional(),
  items: z
    .array(
      z.object({
        product_id: z.string().uuid(),
        quantity: z.number().positive(),
        unit_price: z.number().positive().optional(),
        persist_price: z.boolean().optional(),
        discount_amount: z.number().min(0).optional(),
      })
    )
    .min(1),
  payments: z
    .array(
      z.object({
        method: z.enum(['cash', 'card', 'mobile']),
        amount: z.number(),
        reference: z.string().nullable().optional(),
      })
    )
    .min(1),
  customer_name: z.string().nullable().optional(),
  customer_phone: z.string().nullable().optional(),
  notes: z.string().optional(),
  /**
   * Idempotency key generated on the device. Replaying a queued offline sale
   * with the same key returns the original transaction instead of duplicating it.
   */
  client_reference: z.string().min(8).max(64).nullable().optional(),
});

transactionsRouter.post(
  '/',
  asyncHandler(async (req, res) => {
    const body = saleSchema.parse(req.body);
    const user = currentUser(req);
    await assertStoreAccess(user, body.store_id);

    const { transaction, duplicate } = await createSale(user, body, req.session?.deviceName ?? null);

    // 200 rather than 201 on a replay, so a client can tell the difference.
    res.status(duplicate ? 200 : 201).json(serializeTransaction(transaction));
  })
);

const refundSchema = z.object({
  reason: z.string().optional(),
  /** Omit to refund the whole sale. */
  items: z
    .array(z.object({ product_id: z.string().uuid(), quantity: z.number().positive() }))
    .optional(),
  client_reference: z.string().min(8).max(64).nullable().optional(),
});

/**
 * Reverses a sale, in full or in part. Creates a linked refund transaction and
 * returns the stock — the original is preserved for the audit trail rather than
 * being edited.
 */
transactionsRouter.post(
  '/:id/refund',
  requireCapability('refunds.issue'),
  asyncHandler(async (req, res) => {
    const body = refundSchema.parse(req.body);
    const user = currentUser(req);

    const original = await prisma.transaction.findFirst({
      where: { id: req.params.id, organizationId: user.organizationId },
      include,
    });
    if (!original) throw notFound('Transaction not found.');
    if (original.transactionType !== 'sale') throw badRequest('Only a sale can be refunded.');
    if (original.voidedAt) throw badRequest('This sale has been voided.');

    await assertStoreAccess(user, original.storeId);

    // What the sale actually contained, one entry per product: the same product
    // can appear on two lines, and matching per line would refund the requested
    // quantity once for each of them.
    const sold = new Map<string, { quantity: number; unitPrice: number }>();
    for (const line of original.items) {
      if (!line.productId) continue;
      const entry = sold.get(line.productId) ?? { quantity: 0, unitPrice: line.unitPrice.toNumber() };
      entry.quantity += Math.abs(line.quantity.toNumber());
      sold.set(line.productId, entry);
    }

    // Earlier partial refunds of this same sale. Without this, a sale of 3 could
    // be refunded one unit at a time indefinitely.
    const priorRefunds = await prisma.transaction.findMany({
      where: { reversesId: original.id, voidedAt: null },
      include: { items: true },
    });
    const alreadyRefunded = new Map<string, number>();
    for (const refund of priorRefunds) {
      for (const line of refund.items) {
        if (!line.productId) continue;
        alreadyRefunded.set(
          line.productId,
          (alreadyRefunded.get(line.productId) ?? 0) + Math.abs(line.quantity.toNumber())
        );
      }
    }

    const remaining = new Map<string, number>();
    for (const [productId, entry] of sold) {
      remaining.set(productId, entry.quantity - (alreadyRefunded.get(productId) ?? 0));
    }

    // Aggregate the request too: a caller may send the same product twice.
    const asked = new Map<string, number>();
    if (body.items) {
      for (const r of body.items) {
        asked.set(r.product_id, (asked.get(r.product_id) ?? 0) + r.quantity);
      }
    } else {
      // No list means everything still outstanding.
      for (const [productId, quantity] of remaining) {
        if (quantity > 0) asked.set(productId, quantity);
      }
    }

    for (const [productId, quantity] of asked) {
      if (!sold.has(productId)) throw badRequest('That product was not on this sale.');

      const left = remaining.get(productId) ?? 0;
      if (quantity > left) {
        const name =
          original.items.find((i) => i.productId === productId)?.productName ?? 'that product';
        throw badRequest(
          left <= 0
            ? `${name} has already been refunded in full.`
            : `Cannot refund ${quantity} of ${name} — only ${left} left on this sale.`
        );
      }
      remaining.set(productId, left - quantity);
    }

    const items = [...asked]
      .filter(([, quantity]) => quantity > 0)
      .map(([product_id, quantity]) => ({
        product_id,
        quantity,
        unit_price: sold.get(product_id)?.unitPrice ?? 0,
      }));

    if (items.length === 0) throw badRequest('This sale has already been refunded in full.');

    const { transaction } = await createSale(user, {
      store_id: original.storeId,
      transaction_type: 'refund',
      items,
      // Money goes back on the tender it came in on. A single row, because
      // `createSale` sets its amount to the refund total — negative, so the
      // day's payment split shows the drawer actually being paid out of.
      // A sale split across tenders is refunded to whichever came first.
      payments: [
        { method: original.payments[0]?.method ?? 'cash', amount: 0, reference: body.reason ?? null },
      ],
      customer_name: original.customerName,
      customer_phone: original.customerPhone,
      notes: body.reason ?? `Refund of ${original.receiptNumber}`,
      client_reference: body.client_reference ?? null,
      reverses_id: original.id,
    }, req.session?.deviceName ?? null);

    // Only call the sale refunded once nothing is left on it. Flagging it after
    // the first partial refund made the other units unreturnable.
    const fullyRefunded = [...remaining.values()].every((quantity) => quantity <= 0);
    if (fullyRefunded) {
      await prisma.transaction.update({
        where: { id: original.id },
        data: { status: 'refunded' },
      });
    }

    res.status(201).json(serializeTransaction(transaction));
  })
);

transactionsRouter.post(
  '/:id/void',
  requireCapability('transactions.void'),
  asyncHandler(async (req, res) => {
    const { reason } = z.object({ reason: z.string().min(1) }).parse(req.body);
    const user = currentUser(req);

    const original = await prisma.transaction.findFirst({
      where: { id: req.params.id, organizationId: user.organizationId },
      include,
    });
    if (!original) throw notFound('Transaction not found.');
    if (original.voidedAt) throw badRequest('Already voided.');

    // A void is a status column moving, and to the shop it is the cancellation
    // of a sale. Name it, or the history reads as somebody editing a field.
    nextAuditAction('void');
    const updated = await prisma.transaction.update({
      where: { id: original.id },
      data: { status: 'voided', voidedAt: new Date(), voidReason: reason },
      include,
    });

    res.json(serializeTransaction(updated));
  })
);

/**
 * Admin correction of a sale without a refund: same receipt, lines/prices/
 * tender/customer rewritten, stock moved by the difference (see `correctSale`).
 * A day report already sealed for that shop-day is rebuilt so it agrees.
 */
transactionsRouter.post(
  '/:id/correct',
  requireCapability('transactions.correct'),
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        items: z
          .array(
            z.object({
              product_id: z.string().uuid(),
              quantity: z.number().positive(),
              unit_price: z.number().min(0),
              discount_amount: z.number().min(0).optional(),
            })
          )
          .min(1),
        payments: z
          .array(
            z.object({
              method: z.enum(['cash', 'card', 'mobile']),
              amount: z.number(),
              reference: z.string().nullable().optional(),
            })
          )
          .min(1),
        customer_name: z.string().nullable().optional(),
        customer_phone: z.string().nullable().optional(),
        reason: z.string().trim().min(1, 'Say why the invoice is being corrected.'),
      })
      .parse(req.body);
    const user = currentUser(req);

    const found = await prisma.transaction.findFirst({
      where: { id: req.params.id, organizationId: user.organizationId },
      select: { storeId: true },
    });
    if (!found) throw notFound('Transaction not found.');
    await assertStoreAccess(user, found.storeId);

    const updated = await correctSale(user, req.params.id as string, body);

    const day = dateKeyIn(updated.createdAt, env.REPORT_TIMEZONE);
    const sealed = await prisma.dailyReport.findUnique({
      where: { storeId_date: { storeId: updated.storeId, date: day } },
      select: { finalized: true },
    });
    if (sealed?.finalized) {
      await prisma.dailyReport.update({
        where: { storeId_date: { storeId: updated.storeId, date: day } },
        data: { finalized: false },
      });
      await snapshotStoreDay(updated.storeId, day, { finalize: true });
    }

    res.json(serializeTransaction(updated));
  })
);

const dateKey = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD');

/**
 * Z-report: the day's takings for a store, broken down by payment method.
 * Mirrors the web app's "Daily Report" / "End Session".
 *
 * Serves the sealed snapshot written by the nightly job when there is one, and
 * live figures otherwise — so a report printed months ago still prints the same.
 */
transactionsRouter.get(
  '/reports/daily',
  asyncHandler(async (req, res) => {
    const q = z
      .object({
        store_id: z.union([z.string().uuid(), z.literal(ALL_STORES_ID)]),
        date: dateKey.optional(),
      })
      .parse(req.query);

    const user = currentUser(req);
    const date = q.date ?? todayKey();

    if (q.store_id === ALL_STORES_ID) {
      // Same store set the "All shops" picker itself is built from (see GET /stores):
      // every active store the caller is assigned to, or every store in the
      // organisation if they carry no assignment (including every org admin).
      const stores = await prisma.store.findMany({
        where: {
          organizationId: user.organizationId,
          isActive: true,
          ...(user.role !== 'ORG_ADMIN' && user.assignedStores.length > 0
            ? { id: { in: user.assignedStores } }
            : {}),
        },
        select: { id: true, name: true },
      });
      const all = await computeAllStoresDailyFigures(stores, date);
      res.json(
        (await mayViewCosts(user))
          ? { ...all, ...(await closingStockValue(stores.map((s) => s.id), date)) }
          : all
      );
      return;
    }

    await assertStoreAccess(user, q.store_id);
    const report = await readDailyReport(q.store_id, date);
    res.json(
      (await mayViewCosts(user))
        ? { ...report, ...(await closingStockValue([q.store_id], date)) }
        : report
    );
  })
);

/**
 * Stock at landed cost as it stood at the end of `date`: today's shelf minus
 * every movement since that day closed. Admin-only (it is a cost figure).
 * ponytail: today's cost price, not the cost on the day; and a bulk import that
 * left no movement row (accepted 2026-09-20) is invisible to the rewind.
 */
async function closingStockValue(
  storeIds: string[],
  date: string
): Promise<{ closing_stock_value: number; closing_stock_sale_value: number }> {
  if (!storeIds.length) return { closing_stock_value: 0, closing_stock_sale_value: 0 };
  const end = dayRangeIn(date, env.REPORT_TIMEZONE).end;
  // ponytail: valued at today's cost/sale price, not the price on that day.
  const [row] = await prisma.$queryRaw<{ value: number; sale_value: number }[]>`
    SELECT COALESCE(SUM(GREATEST(i.quantity - COALESCE(m.after_qty, 0), 0) * p.cost_price), 0)::float8 AS value,
           COALESCE(SUM(GREATEST(i.quantity - COALESCE(m.after_qty, 0), 0) * COALESCE(sp.price, p.selling_price)), 0)::float8 AS sale_value
    FROM inventory i
    JOIN products p ON p.id = i.product_id AND p.is_active
    LEFT JOIN store_prices sp ON sp.store_id = i.store_id AND sp.product_id = i.product_id
    LEFT JOIN (
      SELECT store_id, product_id, SUM(quantity) AS after_qty FROM stock_movements
      WHERE created_at >= ${end} AND store_id IN (${Prisma.join(storeIds)})
      GROUP BY store_id, product_id
    ) m ON m.store_id = i.store_id AND m.product_id = i.product_id
    WHERE i.store_id IN (${Prisma.join(storeIds)})`;
  const r2 = (n: number | undefined) => Math.round((n ?? 0) * 100) / 100;
  return { closing_stock_value: r2(row?.value), closing_stock_sale_value: r2(row?.sale_value) };
}

/** The last N sealed days for a store — the month-end view for a manager. */
transactionsRouter.get(
  '/reports/daily/history',
  asyncHandler(async (req, res) => {
    const q = z
      .object({
        store_id: z.string().uuid(),
        limit: z.coerce.number().min(1).max(120).default(30),
      })
      .parse(req.query);

    const user = currentUser(req);
    await assertStoreAccess(user, q.store_id);

    const rows = await prisma.dailyReport.findMany({
      where: { storeId: q.store_id, organizationId: user.organizationId },
      orderBy: { date: 'desc' },
      take: q.limit,
    });

    res.json(
      rows.map((r) => ({
        store_id: r.storeId,
        date: r.date,
        transaction_count: r.transactionCount,
        gross_total: r.grossTotal.toNumber(),
        tax_total: r.taxTotal.toNumber(),
        refund_total: r.refundTotal.toNumber(),
        by_payment_method: {
          cash: r.cashTotal.toNumber(),
          card: r.cardTotal.toNumber(),
          mobile: r.mobileTotal.toNumber(),
        },
        top_items: Array.isArray(r.topItems) ? r.topItems : [],
        finalized: r.finalized,
        generated_at: r.generatedAt.toISOString(),
      }))
    );
  })
);

/**
 * Re-runs the snapshot for one store-day by hand — for when the cron was down.
 * Sealed days stay sealed unless `force` is set, so this can't quietly rewrite
 * a report that has already been signed off.
 */
transactionsRouter.post(
  '/reports/daily/rebuild',
  requireCapability('reports.rebuild'),
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        store_id: z.string().uuid(),
        date: dateKey,
        finalize: z.boolean().default(true),
        force: z.boolean().default(false),
      })
      .parse(req.body);

    await assertStoreAccess(currentUser(req), body.store_id);

    if (body.force) {
      await prisma.dailyReport.updateMany({
        where: { storeId: body.store_id, date: body.date },
        data: { finalized: false },
      });
    }

    res.json(
      await snapshotStoreDay(body.store_id, body.date, { finalize: body.finalize })
    );
  })
);
