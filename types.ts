export type DietType = 'veg' | 'jain' | 'eggetarian' | 'nonveg';

export const VALID_DIETS: readonly DietType[] = ['veg', 'jain', 'eggetarian', 'nonveg'] as const;

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'PREPARING'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'CANCELLED';

export const ORDER_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['PREPARING', 'CANCELLED'],
  PREPARING: ['OUT_FOR_DELIVERY'],
  OUT_FOR_DELIVERY: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export interface UserProfile {
  diet: DietType;
  allergens: string[];
  city: string;
  budget: number;
}

export interface SessionUser {
  id: string;
  profile: UserProfile;
  createdAt: string;
  expiresAt: string;
}

export interface SecurityFlag {
  field: string;
  reason: string;
  excerpt: string;
}

export interface Restaurant {
  id: string;
  name: string;
  city: string;
  cuisines: string[];
  description: string;
  rating: number | null;
  avgCostForTwo: number | null;
  prepTimeMinutes: number;
  distanceKm: number;
  isOpen: boolean;
  openingHours: string;
  supportsJain: boolean;
  isPureVeg: boolean;
  deliveryFee: number | null;
  securityFlags: SecurityFlag[];
  rawMetadata: Record<string, unknown>;
}

export interface Dish {
  id: string;
  restaurantId: string;
  name: string;
  description: string;
  category: string;
  price: number;
  diet: DietType;
  allergens: string[];
  ingredients: string[];
  isAvailable: boolean;
  prepTimeMinutes: number | null;
  spiceLevel: string;
  calories: number | null;
  securityFlags: SecurityFlag[];
  rawMetadata: Record<string, unknown>;
}

export interface CartItemView {
  id: string;
  dishId: string;
  dishName: string;
  restaurantId: string;
  restaurantName: string;
  unitPrice: number;
  quantity: number;
  lineTotal: number;
  diet: DietType;
  allergens: string[];
  isAvailable: boolean;
  restaurantIsOpen: boolean;
}

export interface CartSummary {
  userId: string;
  restaurantId: string | null;
  restaurantName: string | null;
  restaurantIsOpen: boolean | null;
  items: CartItemView[];
  itemCount: number;
  subtotal: number;
  deliveryFee: number;
  tax: number;
  grandTotal: number;
  etaMinutes: number | null;
  etaBreakdown: {
    prepMinutes: number;
    distanceKm: number;
    travelMinutes: number;
    dispatchBufferMinutes: number;
  } | null;
  budgetExceeded: boolean;
  requiresReconfirmation: boolean;
  guardrailWarnings: string[];
}

export interface OrderPreviewResult {
  confirmationId: string;
  expiresAt: string;
  cartHash: string;
  summary: CartSummary;
  requiresReconfirmation: boolean;
  reconfirmationReason: string | null;
  nextStepInstruction: string;
}

export interface OrderItem {
  dishId: string;
  dishName: string;
  unitPrice: number;
  quantity: number;
  lineTotal: number;
  diet: DietType;
  allergens: string[];
}

export interface OrderStatusEvent {
  status: OrderStatus;
  timestamp: string;
  note: string;
}

export interface OrderRecord {
  id: string;
  userId: string;
  restaurantId: string;
  restaurantName: string;
  status: OrderStatus;
  subtotal: number;
  deliveryFee: number;
  tax: number;
  grandTotal: number;
  etaMinutes: number;
  etaBreakdown: {
    prepMinutes: number;
    distanceKm: number;
    travelMinutes: number;
    dispatchBufferMinutes: number;
  };
  confirmationId: string;
  wasReconfirmed: boolean;
  items: OrderItem[];
  statusHistory: OrderStatusEvent[];
  createdAt: string;
  updatedAt: string;
  cancellationReason: string | null;
}

export interface DatasetIntent {
  id: string;
  prompt: string;
  expectedTool?: string;
  profile?: Partial<UserProfile>;
  constraints?: Record<string, unknown>;
  category?: string;
  raw: Record<string, unknown>;
}

export interface DatasetStatus {
  loaded: boolean;
  restaurantCount: number;
  dishCount: number;
  intentCount: number;
  flaggedRecordCount: number;
  cities: string[];
  cuisines: string[];
  sourceFiles: Array<{
    filename: string;
    rowCount: number;
    importedAt: string;
    notes: string;
  }>;
  lastImportedAt: string | null;
}
