import { randomBytes } from 'node:crypto';
import axios from 'axios';
import QRCode from 'qrcode';
import Order from '../models/Order.js';
import Payment from '../models/Payment.js';
import { CHAPA_API_URL, chapaHeaders, confirmPayment, watchCheckout } from './confirmPayment.js';

function callbackUrl(txRef) {
  const base = process.env.PUBLIC_BACKEND_URL || process.env.RENDER_EXTERNAL_URL ||
    (process.env.NODE_ENV !== 'production' && `http://localhost:${process.env.PORT || 3000}`);
  if (!base) throw new Error('Set PUBLIC_BACKEND_URL for Chapa callbacks');
  const url = new URL(`/api/payments/callback/${encodeURIComponent(txRef)}`, base);
  if (process.env.NODE_ENV === 'production' && url.protocol !== 'https:') {
    throw new Error('Chapa callbacks require HTTPS');
  }
  return url.href;
}

function checkoutLink(value) {
  if (typeof value !== 'string') return null;
  const link = value.trim();
  // Keep Chapa's token and query string byte-for-byte, including case.
  if (!/^https:\/\/checkout\.chapa\.co\/checkout\/payment\/[A-Za-z0-9_-]+(?:\?[^\s#]*)?$/.test(link)) return null;
  return link;
}

// Integer pixels per module and a full four-module quiet zone for phone cameras.
const qr = (url) => QRCode.toDataURL(url, {
  scale: 5, margin: 4, errorCorrectionLevel: 'M'
});

/**
 * @description Initialize Chapa transaction and generate scannable payment QR code
 * @route POST /api/payments/initialize/:orderId
 * @access Protected (Cashier, Manager)
 */
export async function initializePayment(req, res) {
  try {
    res.set('Cache-Control', 'no-store');
    const order = await Order.findById(req.params.orderId);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    if (!['CREATED', 'PAYMENT_PENDING'].includes(order.status)) {
      return res.status(400).json({
        success: false,
        message: `Order is already ${order.status}`
      });
    }

    const cleanOrderNum = order.orderNumber.replace(/[^0-9]/g, '') || '101';
    const txRef = `RMS-${cleanOrderNum}-${randomBytes(12).toString('hex')}`;

    let checkoutUrl = '';
    let rawResponse = {};

    const demo = process.env.RMS_DEMO_PAYMENTS === 'true' && process.env.NODE_ENV !== 'production';
    // Reopening a recent QR must not invalidate the transaction on the phone.
    if (!demo && order.status === 'PAYMENT_PENDING' && order.payment) {
      const existing = await Payment.findById(order.payment);
      // Early classroom builds saved a placeholder when initialization failed.
      // No Chapa checkout was issued for those records.
      if (existing?.provider === 'chapa' && existing.rawResponse?.note !== 'Defense test fallback') {
        if (existing.amount !== order.totalAmount) {
          return res.status(409).json({ success: false, message: 'The order amount changed. Review the previous payment.' });
        }
        const link = checkoutLink(existing.rawResponse?.checkoutUrl ?? existing.rawResponse?.data?.checkout_url);
        const age = Date.now() - existing.createdAt.getTime();
        const resume = async () => {
          watchCheckout(existing.txRef, req.io);
          return res.json({ success: true, txRef: existing.txRef, demo: false,
            checkoutUrl: link, qrCode: await qr(link) });
        };
        // Collapse immediate reopens, then check for missed payments before retrying.
        const pendingLink = link && existing.status === 'PENDING';
        if (pendingLink && age < 30000) return await resume();

        const prior = await confirmPayment(existing.txRef, req.io);
        if (prior.code === 200) {
          return res.status(409).json({ success: false, message: 'Order already paid' });
        }
        // A verification outage must never create a second transaction. The
        // original hosted page can still be opened during its retry window.
        if (pendingLink && age < 60 * 60 * 1000 && (prior.code === 503 ||
            prior.reason === 'processing' || (prior.reason === 'awaiting_payment' && age < 5 * 60 * 1000))) {
          return await resume();
        }
        if (prior.reason === 'processing') {
          return res.status(409).json({ success: false, message: 'Chapa is processing this payment. Check again shortly.' });
        }
        if (prior.code !== 202) {
          return res.status(prior.code).json({ success: false,
            message: 'Cannot verify the previous Chapa checkout. Review it before taking another payment.' });
        }
      }
    }
    if (demo) {
      rawResponse = { simulated: true };
    } else {
      try {
        const chapaRes = await axios.post(
          `${CHAPA_API_URL}/transaction/initialize`,
          {
            amount: order.totalAmount,
            currency: 'ETB',
            tx_ref: txRef,
            // Server notification only. Leave the customer on Chapa's receipt.
            callback_url: callbackUrl(txRef),
            customization: {
              title: 'Frostline',
              description: `Order ${cleanOrderNum}`
            },
            email: req.body?.email || 'customer@gmail.com',
            phone_number: req.body?.phone_number || '0911223344',
            first_name: 'Walk-in',
            last_name: 'Customer'
          },
          {
            headers: chapaHeaders(),
            timeout: 12000
          }
        );

        if (chapaRes.data && chapaRes.data.status === 'success') {
          checkoutUrl = checkoutLink(chapaRes.data.data?.checkout_url);
          rawResponse = { checkoutUrl };
        }
      } catch (chapaError) {
        console.warn('Chapa checkout initialization failed', chapaError.response?.status || chapaError.code);
        return res.status(502).json({ success: false, message: 'Could not start Chapa checkout. Try again.' });
      }
    }

    if (!demo && !checkoutUrl) {
      return res.status(502).json({ success: false, message: 'Chapa did not return a valid checkout link. Please try again.' });
    }

    // Generate scannable QR Code as Data URI for instant display on Cashier screen
    const qrCodeDataUrl = demo ? null : await qr(checkoutUrl);

    // Create payment record
    const payment = await Payment.create({
      order: order._id,
      amount: order.totalAmount,
      currency: 'ETB',
      provider: demo ? 'demo' : 'chapa',
      txRef,
      status: 'PENDING',
      rawResponse
    });

    const linked = await Order.findOneAndUpdate(
      { _id: order._id, status: order.status, totalAmount: order.totalAmount, payment: order.payment || null },
      { $set: { status: 'PAYMENT_PENDING', payment: payment._id } },
      { new: true }
    );
    if (!linked) return res.status(409).json({ success: false, message: 'Order changed. Refresh the queue.' });
    if (!demo) watchCheckout(txRef, req.io);

    if (req.io) {
      req.io.emit('order:paymentPending', {
        orderId: order._id,
        orderNumber: order.orderNumber,
        txRef,
        amount: order.totalAmount
      });
    }

    res.status(200).json({
      success: true,
      message: 'Chapa payment initialized',
      txRef,
      demo,
      checkoutUrl,
      qrCode: qrCodeDataUrl,
      order: {
        id: order._id,
        orderNumber: order.orderNumber,
        totalAmount: order.totalAmount,
        status: linked.status
      },
      payment
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to initialize payment',
      error: error.message
    });
  }
}

/**
 * @description Verify Chapa transaction status and mark order as PAID
 * @route GET /api/payments/verify/:txRef
 * @access Protected (Cashier, Manager)
 */
export async function verifyPayment(req, res) {
  res.set('Cache-Control', 'no-store');
  const { code, order, payment, reason, providerStatus } = await confirmPayment(req.params.txRef, req.io, req.query.simulate === 'true');
  if (code !== 200) {
    const message = reason === 'key_rotation_required'
      ? 'Chapa requires the manager to replace the API key. Do not pay again.'
      : providerStatus === 401 || providerStatus === 403
      ? 'Chapa denied verification. Ask the manager to check the payment key before taking another payment.'
      : code === 503
        ? 'Chapa verification is unavailable. Check again before taking another payment.'
        : 'Payment has not been confirmed.';
    return res.status(code).json({ success: false, message, reason, providerStatus });
  }
  return res.json({ success: true, order, payment });
}

/**
 * @description Record in-person Cash Payment and immediately confirm order
 * @route POST /api/payments/cash/:orderId
 * @access Protected (Cashier, Manager)
 */
export async function processCashPayment(req, res) {
  try {
    const order = await Order.findById(req.params.orderId).populate('attendant', 'name');

    if (!order) {
      return res.status(404).json({
        success: false,
        message: 'Order not found'
      });
    }

    if (order.status === 'PAID' || order.status === 'COMPLETED') {
      return res.status(400).json({
        success: false,
        message: `Order is already ${order.status}`
      });
    }

    const cleanOrderNum = order.orderNumber.replace(/[^0-9]/g, '') || '101';
    const txRef = `CASH-${cleanOrderNum}-${Date.now()}`;

    const payment = await Payment.create({
      order: order._id,
      amount: order.totalAmount,
      currency: 'ETB',
      provider: 'cash',
      txRef,
      status: 'SUCCESS',
      confirmedAt: new Date()
    });

    order.status = 'PAID';
    order.payment = payment._id;
    await order.save();

    if (req.io) {
      req.io.emit('order:paid', {
        orderId: order._id,
        orderNumber: order.orderNumber,
        totalAmount: order.totalAmount,
        status: order.status,
        paymentId: payment._id
      });
    }

    res.status(200).json({
      success: true,
      message: 'Cash payment processed successfully. Order marked as PAID.',
      order,
      payment
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to process cash payment',
      error: error.message
    });
  }
}

// Public notifications are hints only. Do not trust the status, amount or
// reference supplied by the caller, and never return order or customer data.
export async function chapaNotification(req, res) {
  res.set('Cache-Control', 'no-store');
  const refs = [req.params.txRef, req.query.trx_ref, req.query.tx_ref,
    req.body?.trx_ref, req.body?.tx_ref, req.body?.data?.tx_ref, req.body?.data?.trx_ref]
    .filter((value) => value !== undefined);
  const [txRef] = refs;
  if (typeof txRef !== 'string' || !/^RMS-[0-9]+-[a-zA-Z0-9]+$/.test(txRef) ||
      txRef.length > 100 || refs.some((value) => value !== txRef)) {
    return res.status(400).json({ success: false, message: 'A matching transaction reference is required.' });
  }
  // Record delivery separately from authorization. Only verification can mark an order paid.
  const payment = await Payment.findOneAndUpdate(
    { txRef, provider: 'chapa' }, { $set: { notificationReceivedAt: new Date() } },
    { new: true, timestamps: false }
  ).select('status');
  if (!payment) return res.status(404).json({ success: false });
  const { code } = await confirmPayment(txRef, req.io);
  if (code === 202 || code === 503) watchCheckout(txRef, req.io);
  return res.status(code).json({ success: code === 200 });
}
