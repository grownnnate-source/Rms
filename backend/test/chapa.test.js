import test from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import axios from 'axios';
import jsQR from 'jsqr';
import { PNG } from 'pngjs';
import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
import express from 'express';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server-core';
import User from '../src/models/User.js';
import Payment from '../src/models/Payment.js';
import Order from '../src/models/Order.js';
import payments from '../src/routes/paymentRoutes.js';

test('Chapa checkout and server confirmation with an isolated provider stub', async (t) => {
  dotenv.config({ path: '.env.demo.local', quiet: true });
  process.env.NODE_ENV = 'test';
  process.env.RMS_DEMO_PAYMENTS = 'false';
  process.env.JWT_SECRET = randomUUID();
  process.env.CHAPA_SECRET_KEY = randomUUID();
  process.env.RENDER_EXTERNAL_URL = 'https://api.example.test';
  delete process.env.PUBLIC_BACKEND_URL;

  const db = await MongoMemoryServer.create();
  t.after(async () => {
    await mongoose.disconnect();
    await db.stop();
  });
  await mongoose.connect(db.getUri('chapa_test'));
  const staff = await User.create({ role: 'cashier', name: 'Test cashier', pin: '4932' });
  const token = jwt.sign({ id: staff.id }, process.env.JWT_SECRET);
  const events = new EventEmitter();
  const paid = [];
  events.on('order:paid', (event) => paid.push(event));
  const app = express();
  app.use(express.json(), (req, res, next) => { req.io = events; next(); });
  app.use('/api/payments', payments);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/payments`;
  const init = new Map();
  const link = (ref) => 'https://checkout.chapa.co/checkout/payment/AbC123_' + ref + '?key=x%2Fy&v=2';
  let nextLink;
  const results = new Map();
  t.mock.method(axios, 'post', async (url, data) => {
    assert.equal(url, 'https://api.chapa.co/v1/transaction/initialize');
    init.set(data.tx_ref, data);
    const checkout_url = nextLink ?? ('  ' + link(data.tx_ref) + '  ');
    nextLink = undefined;
    return { data: { status: 'success', data: { checkout_url } } };
  });
  t.mock.method(axios, 'get', async (url, config) => {
    const ref = url.split('/').pop();
    assert.equal(url, 'https://api.chapa.co/v1/transaction/verify/' + ref);
    assert.equal(config.headers.Authorization, 'Bearer ' + process.env.CHAPA_SECRET_KEY);
    const details = results.get(ref);
    if (details instanceof Error) throw details;
    return { data: { status: 'success', data: {
      status: 'success', tx_ref: ref, amount: '656.00', currency: 'ETB', reference: 'verified',
      ...details
    } } };
  });
  function requestCheckout(order) {
    return fetch(base + '/initialize/' + order.id, {
      method: 'POST', headers: { authorization: 'Bearer ' + token }
    });
  }
  async function checkout(order) {
    const res = await requestCheckout(order);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.demo, false);
    assert.match(data.qrCode, /^data:image\/png/);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(data.checkoutUrl, link(data.txRef));
    const png = PNG.sync.read(Buffer.from(data.qrCode.split(',')[1], 'base64'));
    assert.equal(jsQR(png.data, png.width, png.height)?.data, data.checkoutUrl);
    return data.txRef;
  }
  async function start(number) {
    const order = await Order.create({ orderNumber: '#' + number, attendant: staff.id, totalAmount: 656 });
    const ref = await checkout(order);
    const payload = init.get(ref);
    assert.equal(payload.callback_url, 'https://api.example.test/api/payments/callback/' + ref);
    assert.ok(!('return_url' in payload));
    return { order, ref };
  }

  await t.test('a lost callback still causes automatic confirmation without a button press', async () => {
    const { order, ref } = await start(101);
    const [event] = await once(events, 'order:paid', { signal: AbortSignal.timeout(12000) });
    assert.equal(String(event.orderId), order.id);
    assert.equal((await Order.findById(order.id)).status, 'PAID');
    assert.equal((await Payment.findOne({ txRef: ref })).chapaReference, 'verified');
  });

  await t.test('Chapa callback, webhook and cashier verify converge on one paid notification', async () => {
    const { order, ref } = await start(102);
    assert.equal(await checkout(order), ref);
    const callback = base + '/callback/' + ref + '?trx_ref=' + ref + '&status=success';
    const responses = await Promise.all([
      fetch(callback),
      fetch(base + '/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tx_ref: ref, status: 'success' }) }),
      fetch(base + '/verify/' + ref, { headers: { authorization: 'Bearer ' + token } })
    ]);
    for (const response of responses) assert.equal(response.status, 200);
    assert.deepEqual(await responses[0].json(), { success: true });
    assert.equal((await responses[2].json()).order.status, 'PAID');
    assert.equal((await fetch(callback)).status, 200);
    assert.ok((await Payment.findOne({ txRef: ref })).notificationReceivedAt);
    assert.equal(paid.filter((e) => String(e.orderId) === order.id).length, 1);
  });

  await t.test('pending, timeout and mismatches remain unpaid until Chapa confirms the correct ticket', async () => {
    const { order, ref } = await start(103);
    const callback = base + '/callback?trx_ref=' + ref + '&status=success';
    for (const [answer, expected] of [
      [{ status: 'pending' }, 202], [new Error('timeout'), 503],
      [Object.assign(new Error(), { response: { status: 400, data: { message: 'Payment not paid yet' } } }), 202],
      [Object.assign(new Error(), { response: { status: 404, data: { message: 'Transaction not found' } } }), 202],
      [Object.assign(new Error(), { response: { status: 401, data: { message: 'Invalid API Key' } } }), 503],
      [{ amount: '600' }, 409], [{ currency: 'USD' }, 409], [{ tx_ref: 'other' }, 409]
    ]) {
      results.set(ref, answer);
      assert.equal((await fetch(callback)).status, expected);
      assert.equal((await Order.findById(order.id)).status, 'PAYMENT_PENDING');
      assert.equal((await Payment.findOne({ txRef: ref })).status, 'PENDING');
    }
    results.delete(ref);
    assert.equal((await fetch(callback)).status, 200);
    assert.equal((await Order.findById(order.id)).status, 'PAID');
  });

  await t.test('reopening an earlier paid QR reconciles it instead of creating a second charge', async () => {
    const { order, ref } = await start(105);
    await Payment.updateOne({ txRef: ref }, { $set: { rawResponse: { data: { checkout_url: 'legacy' } } } });
    const res = await fetch(base + '/initialize/' + order.id, {
      method: 'POST', headers: { authorization: 'Bearer ' + token }
    });
    assert.equal(res.status, 409);
    assert.equal((await Order.findById(order.id)).status, 'PAID');
    assert.equal(await Payment.countDocuments({ order: order.id }), 1);
  });

  await t.test('an unavailable verifier can reopen a recent legacy QR without creating another transaction', async () => {
    const { order, ref } = await start(106);
    const age = async (minutes) => Payment.collection.updateOne({ txRef: ref }, { $set: {
      rawResponse: { data: { checkout_url: link(ref) } },
      createdAt: new Date(Date.now() - minutes * 60000)
    } });
    await age(20);
    results.set(ref, Object.assign(new Error(), {
      response: { status: 403, data: { message: 'Insufficient permissions' } }
    }));
    assert.equal(await checkout(order), ref);
    await age(120);
    assert.equal((await requestCheckout(order)).status, 503);
    assert.equal((await Payment.countDocuments({ order: order.id })), 1);
    assert.equal((await Order.findById(order.id)).status, 'PAYMENT_PENDING');
    results.set(ref, { status: 'failed' });
    assert.notEqual(await checkout(order), ref);
  });

  await t.test('no QR is issued for a missing, fabricated or unrelated URL', async () => {
    const order = await Order.create({ orderNumber: '#107', attendant: staff.id, totalAmount: 656 });
    for (const url of ['', 'not a url', 'https://checkout.chapa.co/checkout/test-payment/abc',
        'https://checkout.chapa.co.example.org/checkout/payment/abc', 'http://checkout.chapa.co/checkout/payment/abc']) {
      nextLink = url;
      assert.equal((await requestCheckout(order)).status, 502);
    }
    assert.equal((await Order.findById(order.id)).status, 'CREATED');
    assert.equal(await Payment.countDocuments({ order: order.id }), 0);
  });

  await t.test('a previous simulated placeholder is replaced by a real hosted checkout', async () => {
    const { order, ref } = await start(108);
    await Payment.updateOne({ txRef: ref }, { $set: { rawResponse: { note: 'Defense test fallback' } } });
    assert.notEqual(await checkout(order), ref);
  });

  await t.test('a rejected public key is diagnosed without exposing credentials or replacing the order', async () => {
    const { order, ref } = await start(109);
    const original = process.env.CHAPA_SECRET_KEY;
    try {
      process.env.CHAPA_SECRET_KEY = 'CHAPUBK_TEST-' + randomUUID();
      results.set(ref, Object.assign(new Error(), {
        response: { status: 403, data: { message: 'Denied ' + process.env.CHAPA_SECRET_KEY } }
      }));
      assert.equal((await fetch(base + '/callback/' + ref + '?status=success')).status, 503);
      assert.ok((await Payment.findOne({ txRef: ref })).notificationReceivedAt);
      const response = await fetch(base + '/verify/' + ref, { headers: { authorization: 'Bearer ' + token } });
      assert.equal(response.status, 503);
      const detail = await response.json();
      assert.equal(detail.reason, 'secret_key_required');
      assert.ok(!JSON.stringify(detail).includes(process.env.CHAPA_SECRET_KEY));
      assert.equal((await Order.findById(order.id)).status, 'PAYMENT_PENDING');
    } finally {
      process.env.CHAPA_SECRET_KEY = original;
    }
  });

  await t.test('rotation requests are distinct from rejected credentials and never confirm payment', async () => {
    const { order, ref } = await start(110);
    for (const [message, reason] of [
      ['Please regenerate your API keys', 'key_rotation_required'],
      ['Invalid API key', 'invalid_credentials']
    ]) {
      results.set(ref, Object.assign(new Error(), { response: { status: 403, data: { message } } }));
      const check = await fetch(base + '/verify/' + ref, { headers: { authorization: 'Bearer ' + token } });
      assert.equal(check.status, 503);
      assert.equal((await check.json()).reason, reason);
      assert.equal((await Order.findById(order.id)).status, 'PAYMENT_PENDING');
    }
  });

  await t.test('a late notification cannot pay a cancelled order', async () => {
    const { order, ref } = await start(104);
    await Order.updateOne({ _id: order.id }, { status: 'CANCELLED' });
    assert.equal((await fetch(base + '/callback/' + ref)).status, 409);
    assert.equal((await Order.findById(order.id)).status, 'CANCELLED');
  });
});
