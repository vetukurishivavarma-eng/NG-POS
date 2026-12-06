import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

import { api, clientRef, seedWorld, stockOf, type World } from './fixtures.js';

/** Client request 2026-12-06: shelf counts, differences report, oversold-after-count alert. */
describe('stock counts', () => {
  let app: Express;
  let world: World;

  beforeEach(async () => {
    app = api();
    world = await seedWorld(app);
  });

  const as = (who: keyof World['tokens']) => `Bearer ${world.tokens[who]}`;

  it('sets stock to the count, reports differences, values for admins only, and alerts on overselling', async () => {
    const [a, b, c] = world.products; // 100 each on the shelf; cost = price / 2
    const since = new Date(Date.now() - 1000).toISOString();

    const saved = await request(app)
      .post('/api/stock-counts')
      .set('Authorization', as('cashier'))
      .send({
        store_id: world.storeId,
        blind: true,
        lines: [
          { product_id: a!.id, counted: 90 },
          { product_id: b!.id, counted: 100 },
          { product_id: c!.id, counted: 105 },
        ],
      });
    expect(saved.status).toBe(201);
    const byName = Object.fromEntries(saved.body.items.map((i: { product_name: string }) => [i.product_name, i]));
    // Staff never see the book figure (honest counts): only that it did not match.
    expect(byName[a!.name]).toMatchObject({ expected: null, opening: null, sold: null, difference: null, counted: 90, matched: false, value: null });
    expect(byName[b!.name]).toMatchObject({ matched: true, expected: null });
    const adminView = await request(app).get(`/api/stock-counts/${saved.body.id}`).set('Authorization', as('admin'));
    expect(adminView.body.items.find((i: { product_id: string }) => i.product_id === a!.id)).toMatchObject({ expected: 100, difference: -10, value: -850, cost_value: -425 });
    expect(await stockOf(world.storeId, a!.id)).toBe(90);
    expect(await stockOf(world.storeId, c!.id)).toBe(105);

    const staffList = await request(app).get('/api/stock-counts').set('Authorization', as('cashier'));
    expect(staffList.body[0]).toMatchObject({ short_lines: 1, over_lines: 1, short_qty: null, over_qty: null, short_value: null });

    const adminList = await request(app).get('/api/stock-counts').set('Authorization', as('admin'));
    expect(adminList.body[0]).toMatchObject({ short_value: 850, over_value: 4750, short_cost_value: 425, over_cost_value: 2375, blind: true });

    // Sell 95 of A when the count left 90: the owner is told.
    const sale = await request(app)
      .post('/api/transactions')
      .set('Authorization', as('cashier'))
      .send({
        store_id: world.storeId,
        client_reference: clientRef('sale'),
        items: [{ product_id: a!.id, quantity: 95 }],
        payments: [{ method: 'cash', amount: 0 }],
      });
    expect(sale.status).toBe(201);

    const alerts = await request(app).get('/api/stock-counts/oversold').query({ since }).set('Authorization', as('admin'));
    expect(alerts.body).toHaveLength(1);
    expect(alerts.body[0]).toMatchObject({ product_name: a!.name, balance: -5, transaction_id: sale.body.id });
    const staffAlerts = await request(app).get('/api/stock-counts/oversold').query({ since }).set('Authorization', as('cashier'));
    expect(staffAlerts.status).toBe(403);

    // Closing stock value on the day report: admin only; a negative shelf counts as nothing.
    const adminDay = await request(app).get('/api/transactions/reports/daily').query({ store_id: world.storeId }).set('Authorization', as('admin'));
    expect(adminDay.body.closing_stock_value).toBe(100 * 87.5 + 105 * 475);
    expect(adminDay.body.closing_stock_sale_value).toBe(100 * 175 + 105 * 950);
    const staffDay = await request(app).get('/api/transactions/reports/daily').query({ store_id: world.storeId }).set('Authorization', as('cashier'));
    expect(staffDay.body.closing_stock_value).toBeUndefined();
    expect(staffDay.body.closing_stock_sale_value).toBeUndefined();

    // Next count: the line explains itself — opening (last count) + received - sold = expected.
    const since2 = new Date(Date.now() - 1).toISOString();
    const second = await request(app)
      .post('/api/stock-counts')
      .set('Authorization', as('cashier'))
      .send({ store_id: world.storeId, lines: [{ product_id: a!.id, counted: 0 }] });
    expect(second.status).toBe(201);
    expect(second.body.blind).toBe(true); // staff counts are always blind
    const secondAdmin = await request(app).get(`/api/stock-counts/${second.body.id}`).set('Authorization', as('admin'));
    expect(secondAdmin.body.items[0]).toMatchObject({ opening: 90, received: 0, sold: 95, expected: -5, counted: 0, difference: 5 });

    // The owner's mismatch feed: only counts after `since` that did not match.
    const mismatches = await request(app).get('/api/stock-counts').query({ since: since2 }).set('Authorization', as('admin'));
    expect(mismatches.body.map((c: { id: string }) => c.id)).toEqual([second.body.id]);

    // Analytics custom dates: today has the sale, a past range has nothing.
    const today = await request(app).get('/api/analytics/sales-summary').query({ from: '2000-01-01', to: '2099-12-31' }).set('Authorization', as('admin'));
    const past = await request(app).get('/api/analytics/sales-summary').query({ from: '2000-01-01', to: '2000-01-31' }).set('Authorization', as('admin'));
    expect(today.body.transactions).toBe(1);
    expect(past.body.transactions).toBe(0);
  });

  it('refuses a product listed twice', async () => {
    const [a] = world.products;
    const res = await request(app)
      .post('/api/stock-counts')
      .set('Authorization', as('admin'))
      .send({ store_id: world.storeId, lines: [{ product_id: a!.id, counted: 1 }, { product_id: a!.id, counted: 2 }] });
    expect(res.status).toBe(400);
  });
});
