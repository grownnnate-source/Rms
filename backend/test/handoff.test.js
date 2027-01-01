import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import dotenv from 'dotenv';
import express from 'express';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server-core';
import User from '../src/models/User.js';
import auth from '../src/routes/authRoutes.js';
import orders from '../src/routes/orderRoutes.js';
import payments from '../src/routes/paymentRoutes.js';

test('attendant sends, cashier simulates payment, manager reviews once', async (t) => {
  dotenv.config({ path: '.env.demo.local', quiet: true });
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = randomUUID();
  process.env.RMS_DEMO_PAYMENTS = 'true';
  const db = await MongoMemoryServer.create();
  t.after(async () => {
    await mongoose.disconnect();
    await db.stop();
  });
  await mongoose.connect(db.getUri('handoff_test'));
  const app = express();
  const events = [];
  app.use(express.json(), (req, res, next) => {
    req.io = { emit: (event, data) => events.push([event, data]) };
    next();
  });
  app.use('/auth', auth);
  app.use('/orders', orders);
  app.use('/payments', payments);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const tokens = {};
  async function call(role, method, path, expected, body) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens[role]}` },
      body: JSON.stringify(body)
    });
    const result = await response.json();
    assert.equal(response.status, expected, result.message);
    return result;
  }
  for (const [i, role] of ['attendant', 'cashier', 'manager'].entries()) {
    const pin = String(4710 + i);
    await User.create({ role, name: role, pin });
    tokens[role] = (await call(role, 'POST', '/auth/pin-login', 200, { pin })).token;
  }
  const { order } = await call('attendant', 'POST', '/orders', 201, {
    items: [{ product: new mongoose.Types.ObjectId(), name: 'Vanilla', quantity: 2, unitPrice: 290 }],
    note: 'Extra napkins'
  });
  assert.equal(order.totalAmount, 667);
  assert.equal(events.at(-1)[0], 'order:created');
  const review = `/orders/${order._id}/review`;
  await call('manager', 'PATCH', review, 409);
  const checkout = await call('cashier', 'POST', `/payments/initialize/${order._id}`, 200);
  assert.equal(checkout.demo, true);
  assert.equal(checkout.qrCode, null);
  const verify = `/payments/verify/${checkout.txRef}`;
  await call('cashier', 'GET', verify, 400);
  await call('cashier', 'GET', verify + '?simulate=true', 200);
  assert.equal(events.at(-1)[0], 'order:paid');
  await call('cashier', 'PATCH', review, 403);
  await call('attendant', 'PATCH', review, 403);
  await call('manager', 'PATCH', review, 200);
  assert.equal(events.at(-1)[0], 'order:updated');
  assert.ok(events.at(-1)[1].reviewedAt);
  await call('manager', 'PATCH', review, 409);
  for (const role of Object.keys(tokens)) {
    const { orders } = await call(role, 'GET', '/orders', 200);
    assert.equal(orders.length, 1);
    assert.equal(orders[0].status, 'PAID');
    assert.equal(orders[0].payment.provider, 'demo');
    assert.ok(orders[0].reviewedAt);
    assert.equal(orders[0].customerNote, 'Extra napkins');
  }
});
