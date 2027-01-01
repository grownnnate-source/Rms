import axios from 'axios';
import QRCode from 'qrcode';
import Order from '../models/Order.js';
import Payment from '../models/Payment.js';

const CHAPA_API_URL = 'https://api.chapa.co/v1';

/**
 * @description Initialize Chapa transaction and generate scannable payment QR code
 * @route POST /api/payments/initialize/:orderId
 * @access Protected (Cashier, Manager)
 */
export async function initializePayment(req, res) {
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
    const txRef = `RMS-${cleanOrderNum}-${Date.now()}`;

    let checkoutUrl = '';
    let rawResponse = {};

    const demo = process.env.RMS_DEMO_PAYMENTS === 'true' && process.env.NODE_ENV !== 'production';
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
            callback_url: `${process.env.CLIENT_URL || 'http://localhost:5173'}/payment-callback`,
            return_url: `${process.env.CLIENT_URL || 'http://localhost:5173'}/cashier?tx_ref=${txRef}`,
            customization: {
              title: 'Campus Scoop',
              description: `Order ${cleanOrderNum}`
            },
            email: req.body?.email || 'customer@gmail.com',
            phone_number: req.body?.phone_number || '0911223344',
            first_name: 'Walk-in',
            last_name: 'Customer'
          },
          {
            headers: {
              Authorization: `Bearer ${process.env.CHAPA_SECRET_KEY}`
            },
            timeout: 8000
          }
        );

        if (chapaRes.data && chapaRes.data.status === 'success') {
          checkoutUrl = chapaRes.data.data.checkout_url;
          rawResponse = chapaRes.data;
          console.log(`Chapa live checkout generated for ${order.orderNumber}:`, checkoutUrl);
        }
      } catch (chapaError) {
        console.warn(
          'Chapa API call issue:',
          chapaError.response?.data || chapaError.message
        );
        return res.status(502).json({ success: false, message: 'Could not start Chapa checkout. Try again.' });
      }
    }

    if (!demo && !checkoutUrl) {
      return res.status(502).json({ success: false, message: 'Chapa did not return a checkout link.' });
    }

    // Generate scannable QR Code as Data URI for instant display on Cashier screen
    const qrCodeDataUrl = demo ? null : await QRCode.toDataURL(checkoutUrl, {
      width: 280,
      margin: 2,
      color: {
        dark: '#292524',
        light: '#FFFFFF'
      }
    });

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

    order.status = 'PAYMENT_PENDING';
    order.payment = payment._id;
    await order.save();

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
        status: order.status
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
  try {
    const { txRef } = req.params;
    const payment = await Payment.findOne({ txRef });

    if (!payment) {
      return res.status(404).json({
        success: false,
        message: 'Payment record not found'
      });
    }

    let isSuccess = false;
    let chapaReference = '';
    let responseData = {};

    if (payment.provider === 'demo') {
      if (process.env.RMS_DEMO_PAYMENTS !== 'true' || process.env.NODE_ENV === 'production' || req.query.simulate !== 'true') {
        return res.status(400).json({ success: false, message: 'Demo payments are disabled.' });
      }
      isSuccess = true;
      chapaReference = `DEMO-${Date.now()}`;
      responseData = { simulated: true };
    } else {
      try {
        const result = await axios.get(`${CHAPA_API_URL}/transaction/verify/${txRef}`, {
          headers: { Authorization: `Bearer ${process.env.CHAPA_SECRET_KEY}` },
          timeout: 8000
        });
        responseData = result.data;
        const details = responseData?.data;
        isSuccess = responseData?.status === 'success' && details?.status === 'success' &&
          details.tx_ref === txRef && Number(details.amount) === payment.amount && details.currency === payment.currency;
        chapaReference = details?.reference || '';
      } catch {
        return res.status(502).json({ success: false, message: 'Payment could not be verified. Check the payment before trying again.' });
      }
    }

    if (isSuccess) {
      payment.status = 'SUCCESS';
      payment.chapaReference = chapaReference;
      payment.confirmedAt = new Date();
      payment.rawResponse = responseData;
      await payment.save();

      const order = await Order.findById(payment.order).populate('attendant', 'name role');
      if (order) {
        order.status = 'PAID';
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
      }

      return res.status(200).json({
        success: true,
        message: 'Payment verified successfully. Order marked as PAID.',
        order,
        payment
      });
    } else {
      payment.status = 'FAILED';
      await payment.save();

      return res.status(400).json({
        success: false,
        message: 'Transaction was not successful'
      });
    }
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Server error during payment verification',
      error: error.message
    });
  }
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

/**
 * @description Chapa webhook listener for async payment confirmations
 * @route POST /api/payments/webhook
 * @access Public (Chapa server callback)
 */
export async function chapaWebhook(req, res) {
  try {
    const { tx_ref, status, reference } = req.body;

    if (!tx_ref) {
      return res.status(400).json({ success: false, message: 'tx_ref is required' });
    }

    const payment = await Payment.findOne({ txRef: tx_ref });
    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment record not found' });
    }

    if (status === 'success') {
      payment.status = 'SUCCESS';
      payment.chapaReference = reference || '';
      payment.confirmedAt = new Date();
      payment.rawResponse = req.body;
      await payment.save();

      const order = await Order.findById(payment.order);
      if (order) {
        order.status = 'PAID';
        await order.save();

        if (req.io) {
          req.io.emit('order:paid', {
            orderId: order._id,
            orderNumber: order.orderNumber,
            totalAmount: order.totalAmount,
            status: order.status
          });
        }
      }
    }

    res.status(200).json({ success: true, message: 'Webhook processed' });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Webhook processing error', error: error.message });
  }
}
