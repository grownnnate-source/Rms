import { useEffect, useEffectEvent, useRef, useState } from "react";
import { CheckCircle2, X } from "lucide-react";
import { fetchOrder, initializePayment, verifyPayment } from "../lib/axios";

export const ChapaPaymentModal = ({ order, onClose, onOrderChange, onOpenReceipt }) => {
  const dialog = useRef(null);
  const request = useRef(null);
  const [checkout, setCheckout] = useState(null);
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  const paid = order.status === "PAID";

  useEffect(() => {
    const panel = dialog.current;
    panel.showModal();
    return () => panel.close();
  }, []);

  useEffect(() => {
    if (paid) return;
    let active = true;
    // Reuse the request if StrictMode replays the effect.
    request.current ??= initializePayment(order.id);
    request.current.then((result) => {
      if (!result.txRef || (!result.demo && (!result.qrCode ||
          !result.checkoutUrl?.startsWith("https://checkout.chapa.co/checkout/payment/")))) {
        throw new Error("Invalid checkout");
      }
      if (active) setCheckout(result);
    }).catch((err) => {
      if (active) setError(err.response?.data?.message || "Checkout unavailable. Close this window and try again.");
    });
    return () => { active = false; };
  }, [order.id, paid]);

  // Socket updates normally open the receipt immediately. Re-read this one
  // ticket as a fallback if the cashier lost the event or just reconnected.
  const receiveOrder = useEffectEvent(onOrderChange);
  const [notified, setNotified] = useState(false);
  useEffect(() => {
    if (paid || checkout?.demo) return;
    let active = true;
    let timer;
    async function refresh() {
      try {
        const current = await fetchOrder(order.id);
        if (!active || current?._id !== order.id) return;
        if (current.status === "PAID" && current.payment?.status === "SUCCESS") {
          receiveOrder(current);
          return;
        }
        if (current.payment?.notificationReceivedAt && current.payment.txRef === checkout?.txRef) {
          setNotified(true);
        }
      } catch {
        // Transient connection errors should not interrupt a payment on the phone.
      }
      if (active) timer = setTimeout(refresh, 5000);
    }
    timer = setTimeout(refresh, 5000);
    return () => { active = false; clearTimeout(timer); };
  }, [order.id, paid, checkout?.demo, checkout?.txRef]);

  const confirmPayment = async () => {
    if (!checkout || checking || paid) return;
    setChecking(true);
    setError("");
    try {
      const result = await verifyPayment(checkout.txRef, checkout.demo === true);
      if (!result.success || result.order?.status !== "PAID" || result.order._id !== order.id) throw new Error();
      onOrderChange({ ...result.order, payment: result.payment });
    } catch (err) {
      setError(err.response?.data?.message || "Payment not confirmed. Check the payment status before trying again.");
    } finally {
      setChecking(false);
    }
  };

  return (
    <dialog ref={dialog} aria-labelledby="payment-heading" onCancel={onClose}
      className="m-auto w-[calc(100%-2rem)] max-w-md rounded-2xl bg-white text-[#5A3E36] shadow-2xl backdrop:bg-stone-900/60">
      <header className="flex items-center justify-between bg-[#FFF9F2] px-5 py-4 border-b border-stone-200">
        <h2 id="payment-heading" className="font-bold text-lg">Payment for order #{order.orderNumber}</h2>
        <button type="button" aria-label="Close payment" onClick={onClose} className="p-2 rounded-full hover:bg-stone-200"><X size={20} /></button>
      </header>
      <div className="p-6 space-y-4 text-center">
        <p className="font-bold text-3xl">{order.total} ETB</p>
        {paid ? (
          <div role="status" className="space-y-3">
            <CheckCircle2 className="mx-auto text-emerald-700" size={42} />
            <p className="font-semibold">{order.paymentMethod === "DEMO" ? "Demo payment recorded" : "Payment recorded"}</p>
            <p className="text-sm">The manager can review this order in Orders Archive.</p>
            <button type="button" onClick={() => onOpenReceipt(order)} className="w-full rounded-xl bg-[#5A3E36] p-3 font-bold text-white">View receipt</button>
          </div>
        ) : (
          <>
            {!checkout && !error && <p role="status">Preparing checkout…</p>}
            {checkout && (checkout.demo ? (
              <p className="p-4 bg-amber-50 text-amber-950 rounded-xl text-sm">
                <strong>Classroom simulation</strong><br />This records a test payment. No money will move.
              </p>
            ) : (
              <>
                <a href={checkout.checkoutUrl} target="_blank" rel="noopener noreferrer"
                  className="block w-fit max-w-full mx-auto text-sm underline" title="Open Chapa checkout in a new tab">
                  <img src={checkout.qrCode} alt="Chapa checkout QR code" className="mx-auto max-w-full [image-rendering:pixelated]" />
                  Open Chapa checkout
                </a>
                <p role="status" className="text-sm">{notified
                  ? "Payment notice received. Waiting for verification. Do not pay again."
                  : "Scan or open the link to pay. Your ticket opens automatically after verification."}</p>
              </>
            ))}
            {error && <p role="alert" className="text-sm text-rose-800">{error}</p>}
            {checkout && (
              <button type="button" disabled={checking} onClick={confirmPayment}
                className="w-full rounded-xl bg-[#5A3E36] p-3 font-bold text-white disabled:opacity-60">
                {checking ? "Checking…" : checkout.demo ? "Simulate payment" : "Check payment status"}
              </button>
            )}
          </>
        )}
        <button type="button" onClick={onClose} className="p-2 underline font-medium text-sm">Back to queue</button>
      </div>
    </dialog>
  );
};

export default ChapaPaymentModal;
