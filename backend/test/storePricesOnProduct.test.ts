import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

import { api, seedWorld, type World } from './fixtures.js';

/** Client request 2026-12-02: set every shop's price on the product screen; download shows it. */
describe('per-shop prices on the product screen', () => {
  let app: Express;
  let world: World;

  beforeEach(async () => {
    app = api();
    world = await seedWorld(app);
  });

  const auth = () => `Bearer ${world.tokens.admin}`;
  const shopPrice = async (productId: string) => {
    const res = await request(app).get(`/api/products/with-stock/${world.storeId}`).set('Authorization', auth());
    return res.body.find((p: { id: string }) => p.id === productId).selling_price;
  };

  it('creates with shop prices, clears one back to the main price, and the download shows both', async () => {
    const created = await request(app)
      .post('/api/products')
      .set('Authorization', auth())
      .send({
        name: 'Grid Product',
        sku: 'GRID-1',
        cost_price: 40,
        selling_price: 50,
        store_prices: [{ store_id: world.storeId, price: 55 }],
      });
    expect(created.status).toBe(201);
    const id = created.body.id;
    expect(await shopPrice(id)).toBe(55);

    const csv = await request(app).get('/api/inventory/export').set('Authorization', auth());
    expect(csv.text.split('\r\n').find((l) => l.startsWith('GRID-1'))).toContain('55.00');

    const cleared = await request(app)
      .put(`/api/products/${id}`)
      .set('Authorization', auth())
      .send({ store_prices: [{ store_id: world.storeId, price: null }] });
    expect(cleared.status).toBe(200);
    expect(await shopPrice(id)).toBe(50);

    // No shop override left: the download falls back to the main price instead of a blank.
    const csv2 = await request(app).get('/api/inventory/export').set('Authorization', auth());
    expect(csv2.text.split('\r\n').find((l) => l.startsWith('GRID-1'))).toContain('50.00');
  });

  it('refuses a shop from outside the organisation', async () => {
    const res = await request(app)
      .post('/api/products')
      .set('Authorization', auth())
      .send({
        name: 'Bad',
        sku: 'BAD-1',
        selling_price: 1,
        store_prices: [{ store_id: '00000000-0000-4000-8000-000000000000', price: 2 }],
      });
    expect(res.status).toBe(400);
  });
});
