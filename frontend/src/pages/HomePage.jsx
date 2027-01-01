import { useState } from "react";
import { CustomizationModal } from "../components/CustomizationModal";
import { HomeTopBar } from "../components/home/HomeTopBar";
import { CategoryTabs } from "../components/home/CategoryTabs";
import { ProductCard } from "../components/home/ProductCard";
import { CartSidebar } from "../components/home/CartSidebar";
import { RecentOrdersBar } from "../components/home/RecentOrdersBar";
import { Sparkles } from "lucide-react";

const makeItem = (p, { serving = "Standard", containerType = "", cupSize = "", price = Number(p.price) || 0, name = p.name, idSuffix = "" } = {}) => ({
  id: `item-${p.id}-${idSuffix || Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
  productId: p.id, name, category: p.category, scoops: 0, serving, containerType, cupSize, toppings: [],
  unitPrice: price, quantity: 1, totalItemPrice: price
});

export const HomePage = ({
  products, currentOrderItems, onAddToCart, onUpdateCartItemQty, onRemoveCartItem,
  onClearCart, onSubmitOrder, recentOrders, nextOrderNumber
}) => {
  const [selectedCategory, setSelectedCategory] = useState("ice_cream");
  const [searchQuery, setSearchQuery] = useState("");
  const [activeCustomizingProduct, setActiveCustomizingProduct] = useState(null);
  const [customerNote, setCustomerNote] = useState("");
  const [lastSubmittedOrder, setLastSubmittedOrder] = useState(null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState("");

  const filteredProducts = products.filter((p) => {
    const matchCat = selectedCategory === p.category;
    const matchSearch = !searchQuery || p.name.toLowerCase().includes(searchQuery.toLowerCase()) || p.description.toLowerCase().includes(searchQuery.toLowerCase());
    return matchCat && matchSearch;
  });

  const handleAddCupWithSize = (p, sizeObj) => {
    if (!p.available) return;
    const s = sizeObj.size;
    onAddToCart(makeItem(p, { name: `${p.name} (${s.toUpperCase()})`, serving: `Paper Cup (${s.toUpperCase()})`, containerType: "Cup", cupSize: s, price: Number(sizeObj.price) || 0, idSuffix: s }));
  };

  const handleProductCardClick = (p) => {
    if (!p.available) return;
    if (p.category === "ice_cream") setActiveCustomizingProduct(p);
    else if (p.category === "cups") handleAddCupWithSize(p, p.sizes?.[0] || { size: "sm", price: 20 });
    else if (p.category === "cones") onAddToCart(makeItem(p, { serving: "Regular Waffle Cone", containerType: "Cone", price: 0 }));
    else onAddToCart(makeItem(p));
  };

  const clearCart = () => {
    if (window.confirm("Clear all items and instructions from this order?")) {
      onClearCart();
      setCustomerNote("");
      setSendError("");
    }
  };

  const handleQuickSubmit = async () => {
    if (!currentOrderItems.length || sending) return;
    setSending(true);
    setLastSubmittedOrder(null);
    setSendError("");
    try {
      const submitted = await onSubmitOrder(customerNote);
      setLastSubmittedOrder(submitted);
      setCustomerNote("");
    } catch {
      setSendError("No confirmation received. Your cart is saved on this screen. Check the cashier queue before retrying to avoid a duplicate.");
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="max-w-7xl mx-auto p-3 sm:p-4 lg:p-6 pb-20">
      <div inert={sending}>
        <HomeTopBar
          nextOrderNumber={nextOrderNumber} searchQuery={searchQuery} setSearchQuery={setSearchQuery}
          onClearCart={clearCart} hasCartItems={currentOrderItems.length > 0} showSubmissionSuccess={!!lastSubmittedOrder}
          lastSubmittedOrder={lastSubmittedOrder} onDismissSuccess={() => setLastSubmittedOrder(null)}
        />
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        <div inert={sending} className="lg:col-span-7 xl:col-span-8 space-y-4">
          <RecentOrdersBar recentOrders={recentOrders} />
          <CategoryTabs selectedCategory={selectedCategory} onSelectCategory={setSelectedCategory} products={products} />
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3.5">
            {filteredProducts.map((p) => <ProductCard key={p.id} product={p} onProductClick={handleProductCardClick} onAddCupWithSize={handleAddCupWithSize} />)}
          </div>
          {filteredProducts.length === 0 && (
            <div className="bg-white rounded-2xl p-10 text-center border border-dashed border-[#5A3E36]/20">
              <Sparkles className="w-8 h-8 text-[#F58FA3] mx-auto mb-2 opacity-70" /><p className="text-sm font-bold text-[#5A3E36]">No items found</p><p className="text-xs text-[#78716C] mt-1">Try switching category tabs or clearing search.</p>
            </div>
          )}

        </div>

        <div className="lg:col-span-5 xl:col-span-4">
          <CartSidebar sending={sending} sendError={sendError}
            nextOrderNumber={nextOrderNumber} cartItems={currentOrderItems} onClearCart={clearCart}
            onUpdateQty={onUpdateCartItemQty} onRemoveItem={onRemoveCartItem} customerNote={customerNote}
            setCustomerNote={setCustomerNote} onSubmitOrder={handleQuickSubmit}
          />
        </div>
      </div>

      {activeCustomizingProduct && <CustomizationModal product={activeCustomizingProduct} products={products} onClose={() => setActiveCustomizingProduct(null)} onAddToCart={onAddToCart} />}
    </div>
  );
};

export default HomePage;
