import axios from 'axios';
import Order from '../models/Order.js';
import Payment from '../models/Payment.js';

// The provider can return an unpaid checkout as an HTTP error. Only treat
// explicit transaction responses as unpaid, never an outage or key failure.
export function chapaHeaders() {
  return {
    Authorization: `Bearer ${process.env.CHAPA_SECRET_KEY?.trim()}`,
    Accept: 'application/json',
    'Content-Type': 'application/json'
  };
}

function verificationError(error) {
  const { status, data } = error.response || {};
  const message = typeof data?.message === 'string' ? data.message : '';
  if ([400, 404, 422].includes(status) &&
      /not paid yet|payment (?:is )?pending|transaction (?:is )?not found|invalid transaction|transaction (?:does not|doesn't) exist/i.test(message)) {
    return { code: 202, reason: 'awaiting_payment' };
  }
  // Expose only categories to authenticated staff. Provider bodies can contain private data.
  const reason = [401, 403].includes(status) && /^CHAPUBK/i.test(process.env.CHAPA_SECRET_KEY?.trim())
    ? 'secret_key_required'
    : /test.*live|live.*test/i.test(message) ? 'mode_mismatch'
    : /public key|public api key/i.test(message) ? 'secret_key_required'
    : /ip address|whitelist|allowlist/i.test(message) ? 'ip_restricted'
    : /permission|privilege|scope|not allowed|access to/i.test(message) ? 'permission_required'
    : /regenerat|rotat|renew|re-?issue|new (?:api |secret )?key|outdated|legacy|old (?:api |secret )?key/i.test(message) ? 'key_rotation_required'
    : /revoked|expir|deactivat|disabled|suspend/i.test(message) ? 'key_inactive'
    : /invalid|incorrect|not valid|unauthori[sz]ed/i.test(message) ? 'invalid_credentials'
    : /not match|does not belong|different|mismatch|another account/i.test(message) ? 'merchant_mismatch'
    : /api key|secret key|credential/i.test(message) ? 'key_rejected'
    : typeof data === 'string' && /<html|<!doctype/i.test(data) ? 'gateway_response'
    : [401, 403].includes(status) ? 'access_denied'
    : status === 429 ? 'rate_limited'
    : !status ? 'connection_failed'
    : typeof data === 'string' ? 'unexpected_response' : 'verification_failed';
  return { code: 503, reason, providerStatus: status };
}

export const CHAPA_API_URL = 'https://api.chapa.co/v1';
const inFlight = new Map();
const watched = new Set();

// A callback, webhook and cashier check can arrive together. Only Chapa's
// authenticated verification response is evidence for a Chapa payment.
export async function confirmPayment(txRef, io, simulate = false) {
  const payment = await Payment.findOne({ txRef });
  if (!payment) return { code: 404 };
  if (payment.provider === 'demo') {
    if (!simulate || process.env.RMS_DEMO_PAYMENTS !== 'true' || process.env.NODE_ENV === 'production') {
      return { code: 400 };
    }
  } else if (payment.provider !== 'chapa') {
    return { code: 400 };
  }

  if (!inFlight.has(txRef)) {
    const work = verifyAndRecord(payment, io).finally(() => inFlight.delete(txRef));
    inFlight.set(txRef, work);
  }
  return inFlight.get(txRef);
}

async function verifyAndRecord(payment, io) {
  const { txRef, amount, currency, provider } = payment;
  const match = { _id: payment.order, payment: payment._id, totalAmount: amount };
  const current = await Order.findOne(match).select('status');
  if (!current || !['PAYMENT_PENDING', 'PAID', 'COMPLETED'].includes(current.status)) {
    return { code: 409 };
  }
  if (payment.status !== 'SUCCESS') {
    if (current.status !== 'PAYMENT_PENDING') return { code: 409 };
    let reference;
    const demo = provider === 'demo';
    if (demo) {
      reference = `DEMO-${Date.now()}`;
    } else {
      let result;
      try {
        result = await axios.get(`${CHAPA_API_URL}/transaction/verify/${encodeURIComponent(txRef)}`, {
          headers: chapaHeaders(),
          timeout: 8000
        });
      } catch (error) {
        return verificationError(error);
      }
      const details = result.data?.data;
      if (details?.status === 'pending' || details?.status === 'processing') {
        return { code: 202, reason: 'processing' };
      }
      if (details?.status === 'failed' || details?.status === 'expired') {
        return { code: 202, reason: 'retry_checkout' };
      }
      if (result.data?.status !== 'success' || details?.status !== 'success') {
        return { code: 503, reason: 'unexpected_response' };
      }
      if (details.tx_ref !== txRef || details.currency !== currency ||
          !['number', 'string'].includes(typeof details.amount) ||
          Number(details.amount) !== amount || !(amount > 0)) {
        return { code: 409 };
      }
      reference = details.reference || '';
    }

    await Payment.updateOne({ _id: payment._id, status: { $ne: 'SUCCESS' } }, {
      $set: { status: 'SUCCESS', confirmedAt: new Date(), chapaReference: reference,
        rawResponse: demo ? { simulated: true } : { reference, tx_ref: txRef, amount, currency } }
    });
  }

  // Even across processes, only the winner publishes the transition. Replaying
  // a verified payment also repairs an interrupted write between documents.
  const updated = await Order.findOneAndUpdate(
    { ...match, status: 'PAYMENT_PENDING' }, { $set: { status: 'PAID' } }, { new: true }
  );
  if (updated) {
    io?.emit('order:paid', {
      orderId: updated._id, orderNumber: updated.orderNumber, totalAmount: updated.totalAmount,
      status: updated.status, paymentId: payment._id
    });
  }
  const order = updated || await Order.findOne({ ...match, status: { $in: ['PAID', 'COMPLETED'] } });
  if (!order) return { code: 409 };
  await order.populate('attendant', 'name role');
  return { code: 200, order, payment: await Payment.findById(payment._id).select('-rawResponse') };
}

// Short, bounded fallback for lost notifications. Never applies to cash or demo.
export function watchCheckout(txRef, io) {
  if (watched.has(txRef)) return;
  watched.add(txRef);
  const delays = [7000, 10000, 15000, 20000, 30000, 45000, 60000, 90000];
  function schedule() {
    const delay = delays.shift();
    if (!delay) return watched.delete(txRef);
    setTimeout(async () => {
      try {
        const { code } = await confirmPayment(txRef, io);
        if (code !== 202 && code !== 503) return watched.delete(txRef);
      } catch {
        console.warn('Could not check pending checkout. Retrying if time remains.');
      }
      schedule();
    }, delay).unref();
  }
  schedule();
}
