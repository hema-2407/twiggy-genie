import { useEffect, useState } from 'react';
import {
  fetchCart,
  fetchDatasetStatus,
  fetchHealth,
  fetchOrders,
  mintEvalToken,
} from './api';
import { AssistantView } from './components/AssistantView';
import { CartDrawer } from './components/CartDrawer';
import { DatasetView } from './components/DatasetView';
import { DeveloperDocsView } from './components/DeveloperDocsView';
import { DiscoverView } from './components/DiscoverView';
import { OrdersView } from './components/OrdersView';
import { ProfileModal } from './components/ProfileModal';
import { TopNav } from './components/TopNav';
import type {
  CartSummary,
  DatasetStatus,
  OrderRecord,
  TabKey,
  UserProfile,
} from './types';

const INITIAL_PROFILE: UserProfile = {
  diet: 'veg',
  allergens: [],
  city: '',
  budget: 1000,
};

export default function App() {
  const [activeTab, setActiveTab] = useState<TabKey>('discover');
  const [profile, setProfile] = useState<UserProfile>(INITIAL_PROFILE);
  const [tokenReady, setTokenReady] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);

  const [datasetStatus, setDatasetStatus] = useState<DatasetStatus | null>(null);
  const [aiConfigured, setAiConfigured] = useState(false);
  const [highValueThreshold, setHighValueThreshold] = useState(2000);

  const [cart, setCart] = useState<CartSummary | null>(null);
  const [orders, setOrders] = useState<OrderRecord[]>([]);
  const [cartOpen, setCartOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const showToast = (message: string) => {
    setToast(message);
    setTimeout(() => setToast((prev) => (prev === message ? null : prev)), 3500);
  };

  useEffect(() => {
    let active = true;
    async function boot() {
      try {
        const [health, ds, tokenRes] = await Promise.all([
          fetchHealth(),
          fetchDatasetStatus(),
          mintEvalToken(INITIAL_PROFILE),
        ]);
        if (!active) return;
        setAiConfigured(health.aiConfigured);
        setHighValueThreshold(health.highValueThreshold);
        setDatasetStatus(ds);
        setProfile(tokenRes.user.profile);
        setTokenReady(true);

        const [cartRes, orderRes] = await Promise.all([fetchCart(), fetchOrders()]);
        if (!active) return;
        setCart(cartRes);
        setOrders(orderRes.orders);
      } catch (err) {
        if (!active) return;
        setBootError(err instanceof Error ? err.message : 'Unable to connect to Twiggy Genie server.');
      }
    }
    void boot();
    return () => {
      active = false;
    };
  }, []);

  const handleSaveProfile = async (nextProfile: UserProfile) => {
    const res = await mintEvalToken(nextProfile);
    setProfile(res.user.profile);
    setTokenReady(true);
    const [cartRes, orderRes] = await Promise.all([fetchCart(), fetchOrders()]);
    setCart(cartRes);
    setOrders(orderRes.orders);
    showToast(`Fresh Bearer token issued for ${res.user.profile.diet} profile.`);
  };

  const handleDatasetUpdated = async (status: DatasetStatus) => {
    setDatasetStatus(status);
    if (tokenReady) {
      const [cartRes, orderRes] = await Promise.all([fetchCart(), fetchOrders()]);
      setCart(cartRes);
      setOrders(orderRes.orders);
    }
  };

  const handleOrderPlaced = (order: OrderRecord) => {
    setOrders((prev) => [order, ...prev]);
    setCart((prev) =>
      prev
        ? {
            ...prev,
            restaurantId: null,
            restaurantName: null,
            restaurantIsOpen: null,
            items: [],
            itemCount: 0,
            subtotal: 0,
            deliveryFee: 0,
            tax: 0,
            grandTotal: 0,
            etaMinutes: null,
            etaBreakdown: null,
            budgetExceeded: false,
            requiresReconfirmation: false,
            guardrailWarnings: [],
          }
        : prev
    );
    showToast(`Order ${order.id} placed with ${order.restaurantName}.`);
  };

  return (
    <div className="flex min-h-screen flex-col bg-neutral-50 text-neutral-900">
      <TopNav
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        cartCount={cart?.itemCount ?? 0}
        onOpenCart={() => setCartOpen(true)}
      />

      {toast ? (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-5 right-5 z-50 rounded-lg border border-neutral-800 bg-neutral-900 px-4 py-2.5 text-sm font-medium text-white shadow-lg"
        >
          {toast}
        </div>
      ) : null}

      <main className="mx-auto w-full max-w-[1280px] flex-1 px-4 pt-8 sm:px-6 lg:px-8">
        {bootError ? (
          <div className="mb-6 rounded-xl border border-red-200 bg-red-50 p-5 text-sm text-red-700">
            {bootError}
          </div>
        ) : null}

        {activeTab === 'discover' ? (
          <DiscoverView
            profile={profile}
            datasetStatus={datasetStatus}
            tokenReady={tokenReady}
            onNavigate={setActiveTab}
            onEditProfile={() => setProfileOpen(true)}
            onCartChange={setCart}
          />
        ) : null}

        {activeTab === 'assistant' ? (
          <AssistantView
            profile={profile}
            cart={cart}
            datasetStatus={datasetStatus}
            aiConfigured={aiConfigured}
            highValueThreshold={highValueThreshold}
            tokenReady={tokenReady}
            onCartChange={setCart}
            onOrderPlaced={handleOrderPlaced}
            onOpenCart={() => setCartOpen(true)}
            onEditProfile={() => setProfileOpen(true)}
          />
        ) : null}

        {activeTab === 'orders' ? (
          <OrdersView
            orders={orders}
            onOrdersChange={setOrders}
            onExplore={() => setActiveTab('discover')}
          />
        ) : null}

        {activeTab === 'dataset' ? (
          <DatasetView
            datasetStatus={datasetStatus}
            onDatasetUpdated={(st) => void handleDatasetUpdated(st)}
          />
        ) : null}

        {activeTab === 'developer' ? (
          <DeveloperDocsView
            profile={profile}
            onEditProfile={() => setProfileOpen(true)}
          />
        ) : null}
      </main>

      <footer className="border-t border-neutral-200 bg-white">
        <div className="mx-auto flex max-w-[1280px] flex-wrap items-center justify-between gap-4 px-4 py-6 text-xs text-neutral-500 sm:px-6 lg:px-8">
          <span>Twiggy Genie · Full-Stack AI Food Ordering Platform</span>
          <div className="flex items-center gap-5">
            <button type="button" onClick={() => setActiveTab('dataset')} className="hover:text-neutral-900">
              Dataset Importer
            </button>
            <button type="button" onClick={() => setActiveTab('developer')} className="hover:text-neutral-900">
              REST API &amp; MCP
            </button>
            <button type="button" onClick={() => setProfileOpen(true)} className="hover:text-neutral-900">
              Profile Settings
            </button>
          </div>
        </div>
      </footer>

      <CartDrawer
        open={cartOpen}
        cart={cart}
        highValueThreshold={highValueThreshold}
        onClose={() => setCartOpen(false)}
        onCartChange={setCart}
        onOrderPlaced={handleOrderPlaced}
      />

      <ProfileModal
        open={profileOpen}
        profile={profile}
        availableCities={datasetStatus?.cities ?? []}
        onClose={() => setProfileOpen(false)}
        onSave={handleSaveProfile}
      />
    </div>
  );
}
