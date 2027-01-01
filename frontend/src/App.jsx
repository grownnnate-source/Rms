import { useState, useEffect, useMemo, useCallback } from "react";
import { Routes, Route, useLocation, useNavigate, Navigate } from "react-router";
import { IceCream } from "lucide-react";
import * as api from "./lib/axios";
import { socket } from "./lib/axios";
import { normalizeProduct, normalizeOrder, upsertOrder, computeChartData, addToCart, updateCartQty, formatOrderItems } from "./lib/dataUtils";
import { Navbar } from "./components/Navbar";
import { HomePage } from "./pages/HomePage";
import { CashierPage } from "./pages/CashierPage";
import { ManagerPage } from "./pages/ManagerPage";
import { LoginPage } from "./pages/LoginPage";

function ProtectedRoute({ user, allowedRoles, children }) {
  const activeUser = user;
  if (!activeUser) return <Navigate to="/login" replace />;
  if (allowedRoles && !allowedRoles.includes(activeUser.role)) return <Navigate to={`/${activeUser.role}`} replace />;
  return children;
}

export default function App() {
  const [products, setProducts] = useState([]);
  const [orders, setOrders] = useState([]);
  const [expenses, setExpenses] = useState([]);
  const [staff, setStaff] = useState([]);
  const [currentOrderItems, setCurrentOrderItems] = useState([]);
  const location = useLocation();
  const navigate = useNavigate();

  const [currentUser, setCurrentUser] = useState(() => {
    try {
      const t = sessionStorage.getItem("rms_jwt_token"), u = sessionStorage.getItem("rms_user");
      return t && u ? JSON.parse(u) : null;
    } catch { return null; }
  });

  const [isAuthChecking, setIsAuthChecking] = useState(() => Boolean(sessionStorage.getItem("rms_jwt_token")) && !sessionStorage.getItem("rms_user"));

  const [connected, setConnected] = useState(false);
  const [syncError, setSyncError] = useState(false);
  const [reload, setReload] = useState(0);
  const handleLogout = useCallback(() => {
    setOrders([]);
    setCurrentOrderItems([]);
    setProducts([]);
    setStaff([]);
    setExpenses([]);
    setSyncError(false);
    setConnected(false);
    sessionStorage.removeItem("rms_jwt_token");
    sessionStorage.removeItem("rms_user");
    setCurrentUser(null);
    navigate("/login", { replace: true });
  }, [navigate]);

  useEffect(() => {
    let active = true;
    async function init() {
      if (!sessionStorage.getItem("rms_jwt_token")) return;
      try {
        const { user } = await api.fetchCurrentStaff();
        if (active && user) {
          setCurrentUser(user);
          sessionStorage.setItem("rms_user", JSON.stringify(user));
        }
      } catch (error) {
        if (active && error.response?.status === 401) handleLogout();
      } finally {
        if (active) setIsAuthChecking(false);
      }
    }
    init();
    return () => { active = false; };
  }, [handleLogout]);

  useEffect(() => {
    if (!currentUser?.id) return;
    let active = true;
    let revision = 0;
    let loading = false;
    const sync = async () => {
      loading = true;
      const start = ++revision;
      try {
        const [products, orders] = await Promise.all([api.fetchProducts(), api.fetchOrders()]);
        if (!active) return;
        // An event during the request may be newer than the fetched snapshot.
        if (start !== revision) return;
        setProducts(products.map(normalizeProduct));
        setOrders(orders.map(normalizeOrder));
        setSyncError(false);
      } catch (error) {
        if (!active || start !== revision) return;
        if (error.response?.status === 401) handleLogout();
        else setSyncError(true);
      } finally {
        if (start === revision) loading = false;
      }
    };
    const connected = () => { setConnected(true); sync(); };
    const disconnected = () => setConnected(false);
    const receive = (order) => {
      if (loading) sync();
      setOrders((prev) => upsertOrder(prev, order));
    };
    socket.on("connect", connected);
    socket.on("disconnect", disconnected);
    socket.on("order:created", receive);
    socket.on("order:updated", receive);
    socket.on("order:paid", sync);
    socket.on("order:statusUpdated", sync);
    socket.connect();
    sync();
    return () => {
      active = false;
      socket.off("connect", connected);
      socket.off("disconnect", disconnected);
      socket.off("order:created", receive);
      socket.off("order:updated", receive);
      socket.off("order:paid", sync);
      socket.off("order:statusUpdated", sync);
      socket.disconnect();
    };
  }, [currentUser?.id, handleLogout, reload]);

  useEffect(() => {
    if (currentUser?.role === "manager") {
      api.fetchStaff().then((d) => Array.isArray(d) && setStaff(d)).catch(() => {});
      api.fetchExpenses().then((d) => Array.isArray(d) && setExpenses(d)).catch(() => {});
    }
  }, [currentUser?.role]);

  const nextOrderNumber = orders.length > 0 ? Math.max(...orders.map((o) => o.orderNumber || 0)) + 1 : 101;

  const handleAddToCart = (item) => setCurrentOrderItems((prev) => addToCart(prev, item));
  const handleUpdateCartItemQty = (id, delta) => setCurrentOrderItems((prev) => updateCartQty(prev, id, delta));
  const handleRemoveCartItem = (id) => setCurrentOrderItems((prev) => prev.filter((item) => item.id !== id));
  const handleClearCart = () => setCurrentOrderItems([]);

  const handleSubmitOrder = async (note = "") => {
    if (currentOrderItems.length === 0) return null;
    const created = await api.createOrder(formatOrderItems(currentOrderItems), note);
    if (!created?._id) throw new Error("Missing order confirmation");
    setOrders((prev) => upsertOrder(prev, created));
    setCurrentOrderItems([]);
    return normalizeOrder(created);
  };

  const handleOrderChange = (order) => setOrders((prev) => upsertOrder(prev, order));
  const handleReview = async (id) => {
    const reviewed = await api.reviewOrder(id);
    handleOrderChange(reviewed);
  };

  const handleAddProduct = async (p) => {
    const c = await api.createProduct({ ...p, category: p.category === "ice_cream" ? "Ice Cream" : p.category, isAvailable: true }).catch(console.warn);
    setProducts((prev) => [c ? normalizeProduct(c) : p, ...prev]);
  };
  const handleUpdateProduct = (u) => setProducts((prev) => prev.map((p) => (p.id === u.id ? u : p)));
  const handleDeleteProduct = (id) => setProducts((prev) => prev.filter((p) => p.id !== id));
  const handleToggleProductAvailability = (id) => {
    const next = !products.find((p) => p.id === id)?.available;
    if (/^[0-9a-fA-F]{24}$/.test(id)) api.toggleProductAvailability(id, next).catch(console.warn);
    setProducts((prev) => prev.map((p) => (p.id === id ? { ...p, available: next } : p)));
  };

  const handleAddExpense = async (e) => {
    const c = await api.createExpense(e).catch(console.warn);
    setExpenses((prev) => [c || e, ...prev]);
  };
  const handleDeleteExpense = (id) => {
    if (/^[0-9a-fA-F]{24}$/.test(id)) api.deleteExpense(id).catch(console.warn);
    setExpenses((prev) => prev.filter((e) => (e._id || e.id) !== id));
  };

  const handleUpdateStaffPin = async (id, pin) => {
    try {
      await api.updateStaffPinApi(id, pin);
      setStaff((prev) => prev.map((s) => (s.id === id ? { ...s, pin } : s)));
    } catch (e) { alert(e.response?.data?.message || "Failed to update PIN"); }
  };

  const paidOrders = useMemo(() => orders.filter((o) => o.status === "PAID"), [orders]);
  const dailySales = useMemo(() => computeChartData(paidOrders, "Daily"), [paidOrders]);
  const monthlySales = useMemo(() => computeChartData(paidOrders, "Monthly"), [paidOrders]);
  const yearlySales = useMemo(() => computeChartData(paidOrders, "Yearly"), [paidOrders]);

  if (isAuthChecking) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center bg-[#FFF9F2] text-[#5A3E36]">
        <div className="w-14 h-14 rounded-2xl bg-[#5A3E36] text-[#FFF9F2] flex items-center justify-center shadow-md animate-pulse mb-3">
          <IceCream className="w-7 h-7 text-[#F58FA3]" />
        </div>
        <p className="font-bold text-sm tracking-wide text-[#5A3E36]">Campus Scoop POS</p>
        <p className="text-xs text-[#78716C] mt-1">Verifying staff terminal session...</p>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col bg-[#FFF9F2] text-[#292524] font-sans antialiased selection:bg-[#E85D75] selection:text-white">
      {currentUser && location.pathname !== "/login" && (
        <Navbar connected={connected && !syncError} activeStaffName={currentUser.name ? `${currentUser.name} (${currentUser.role})` : "Staff User"} currentUser={currentUser} onLogout={handleLogout} />
      )}

      {currentUser && (syncError || !connected) && (
        <div role="status" className="no-print bg-amber-100 px-4 py-2 text-sm text-center text-amber-950">
          {syncError ? "Could not refresh orders." : "Connecting to live orders…"} The queue may be out of date.{" "}
          <button className="font-bold underline" onClick={() => setReload((n) => n + 1)}>Refresh queue</button>
        </div>
      )}
      <main className="flex-1">
        <Routes>
          <Route path="/login" element={currentUser ? <Navigate to={`/${currentUser.role}`} replace /> : <LoginPage onLoginSuccess={setCurrentUser} />} />
          <Route path="/" element={<Navigate to={currentUser ? `/${currentUser.role}` : "/login"} replace />} />
          <Route path="/server" element={<Navigate to="/attendant" replace />} />
          <Route path="/attendant" element={<ProtectedRoute user={currentUser} allowedRoles={["attendant", "manager"]}><HomePage products={products} currentOrderItems={currentOrderItems} onAddToCart={handleAddToCart} onUpdateCartItemQty={handleUpdateCartItemQty} onRemoveCartItem={handleRemoveCartItem} onClearCart={handleClearCart} onSubmitOrder={handleSubmitOrder} recentOrders={orders} nextOrderNumber={nextOrderNumber} /></ProtectedRoute>} />
          <Route path="/cashier" element={<ProtectedRoute user={currentUser} allowedRoles={["cashier", "manager"]}><CashierPage orders={orders} onOrderChange={handleOrderChange} /></ProtectedRoute>} />
          <Route path="/manager" element={<ProtectedRoute user={currentUser} allowedRoles={["manager"]}><ManagerPage onReview={handleReview} products={products} orders={orders} expenses={expenses} staff={staff} dailySales={dailySales} monthlySales={monthlySales} yearlySales={yearlySales} onAddProduct={handleAddProduct} onUpdateProduct={handleUpdateProduct} onDeleteProduct={handleDeleteProduct} onToggleProductAvailability={handleToggleProductAvailability} onAddExpense={handleAddExpense} onDeleteExpense={handleDeleteExpense} onUpdateStaffPin={handleUpdateStaffPin} /></ProtectedRoute>} />
          <Route path="*" element={<Navigate to={currentUser ? `/${currentUser.role}` : "/login"} replace />} />
        </Routes>
      </main>
    </div>
  );
}
