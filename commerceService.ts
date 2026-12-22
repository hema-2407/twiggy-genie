import crypto from 'node:crypto';
import { CONFIG } from './config.ts';
import { getDb } from './db.ts';
import {
  checkDietaryCompatibility,
  findAllergenConflicts,
  normalizeAllergenList,
  sanitizeForModel,
} from './security.ts';
import {
  ORDER_TRANSITIONS,
  type CartItemView,
  type CartSummary,
  type DietType,
  type Dish,
  type OrderItem,
  type OrderPreviewResult,
  type OrderRecord,
  type OrderStatus,
  type OrderStatusEvent,
  type Restaurant,
  type SecurityFlag,
  type UserProfile,
} from './types.ts';

export class CommerceError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  constructor(message: string, statusCode = 400, code = 'COMMERCE_ERROR', details?: Record<string, unknown>) {
    super(message);
    this.name = 'CommerceError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

interface RestaurantRow {
  id: string;
  name: string;
  city: string;
  cuisines_json: string;
  description: string;
  rating: number | null;
  avg_cost_for_two: number | null;
  prep_time_minutes: number;
  distance_km: number;
  is_open: number;
  opening_hours: string;
  supports_jain: number;
  is_pure_veg: number;
  delivery_fee: number | null;
  security_flags_json: string;
  raw_metadata_json: string;
}

interface DishRow {
  id: string;
  restaurant_id: string;
  name: string;
  description: string;
  category: string;
  price: number;
  diet: DietType;
  allergens_json: string;
  ingredients_json: string;
  is_available: number;
  prep_time_minutes: number | null;
  spice_level: string;
  calories: number | null;
  security_flags_json: string;
  raw_metadata_json: string;
}

function mapRestaurant(row: RestaurantRow, forModel = false): Restaurant {
  const name = forModel ? sanitizeForModel(row.name) : row.name;
  const description = forModel ? sanitizeForModel(row.description) : row.description;
  const cuisines = (JSON.parse(row.cuisines_json) as string[]).map((c) => (forModel ? sanitizeForModel(c) : c));
  return {
    id: row.id,
    name,
    city: row.city,
    cuisines,
    description,
    rating: row.rating,
    avgCostForTwo: row.avg_cost_for_two,
    prepTimeMinutes: row.prep_time_minutes,
    distanceKm: row.distance_km,
    isOpen: row.is_open === 1,
    openingHours: row.opening_hours,
    supportsJain: row.supports_jain === 1,
    isPureVeg: row.is_pure_veg === 1,
    deliveryFee: row.delivery_fee,
    securityFlags: JSON.parse(row.security_flags_json) as SecurityFlag[],
    rawMetadata: forModel ? {} : (JSON.parse(row.raw_metadata_json) as Record<string, unknown>),
  };
}

function mapDish(row: DishRow, forModel = false): Dish {
  return {
    id: row.id,
    restaurantId: row.restaurant_id,
    name: forModel ? sanitizeForModel(row.name) : row.name,
    description: forModel ? sanitizeForModel(row.description) : row.description,
    category: forModel ? sanitizeForModel(row.category) : row.category,
    price: row.price,
    diet: row.diet,
    allergens: JSON.parse(row.allergens_json) as string[],
    ingredients: (JSON.parse(row.ingredients_json) as string[]).map((i) => (forModel ? sanitizeForModel(i) : i)),
    isAvailable: row.is_available === 1,
    prepTimeMinutes: row.prep_time_minutes,
    spiceLevel: row.spice_level,
    calories: row.calories,
    securityFlags: JSON.parse(row.security_flags_json) as SecurityFlag[],
    rawMetadata: forModel ? {} : (JSON.parse(row.raw_metadata_json) as Record<string, unknown>),
  };
}

export function calculateEta(prepTimeMinutes: number, distanceKm: number) {
  const prepMinutes = Math.max(5, Math.round(prepTimeMinutes));
  const travelMinutes = Math.max(3, Math.ceil(distanceKm * CONFIG.travelMinutesPerKm));
  const dispatchBufferMinutes = CONFIG.baseDispatchMinutes;
  return {
    etaMinutes: prepMinutes + travelMinutes + dispatchBufferMinutes,
    breakdown: {
      prepMinutes,
      distanceKm: Number(distanceKm.toFixed(2)),
      travelMinutes,
      dispatchBufferMinutes,
    },
  };
}

function calculateDeliveryFee(subtotal: number, restaurant: Restaurant): number {
  if (subtotal <= 0) return 0;
  if (subtotal >= CONFIG.freeDeliverySubtotal) return 0;
  if (restaurant.deliveryFee !== null && Number.isFinite(restaurant.deliveryFee)) {
    return Math.round(restaurant.deliveryFee);
  }
  return Math.round(CONFIG.baseDeliveryFee + restaurant.distanceKm * CONFIG.perKmDeliveryFee);
}

export interface SearchRestaurantsParams {
  query?: string;
  city?: string;
  cuisine?: string;
  maxBudget?: number;
  diet?: DietType;
  openOnly?: boolean;
  limit?: number;
}

export function searchRestaurants(
  params: SearchRestaurantsParams,
  profile: UserProfile,
  options: { forModel?: boolean } = {}
): {
  restaurants: Array<Restaurant & { etaMinutes: number; matchingDishCount: number; estimatedDeliveryFee: number }>;
  totalMatches: number;
  datasetEmpty: boolean;
  message?: string;
  availableCities?: string[];
} {
  const db = getDb();
  const totalCount = (db.prepare('SELECT COUNT(*) AS c FROM restaurants').get() as { c: number }).c;
  if (totalCount === 0) {
    return { restaurants: [], totalMatches: 0, datasetEmpty: true };
  }

  const effectiveCity = (params.city ?? '').trim();
  const effectiveCuisine = (params.cuisine ?? '').trim().toLowerCase();
  const effectiveQuery = (params.query ?? '').trim().toLowerCase();
  const effectiveDiet = params.diet ?? profile.diet;
  const maxBudget = params.maxBudget;
  const openOnly = params.openOnly ?? false;
  const limit = Math.min(50, Math.max(1, params.limit ?? 20));

  const whereClauses: string[] = [];
  const bindValues: Array<string | number> = [];

  if (effectiveCity) {
    whereClauses.push('LOWER(TRIM(city)) = ?');
    bindValues.push(effectiveCity.toLowerCase());
  }
  if (openOnly) {
    whereClauses.push('is_open = 1');
  }

  const sql = `SELECT * FROM restaurants ${whereClauses.length ? `WHERE ${whereClauses.join(' AND ')}` : ''} ORDER BY is_open DESC, COALESCE(rating, 0) DESC, distance_km ASC`;
  const rows = db.prepare(sql).all(...bindValues) as RestaurantRow[];

  const results: Array<Restaurant & { etaMinutes: number; matchingDishCount: number; estimatedDeliveryFee: number }> = [];

  for (const row of rows) {
    const r = mapRestaurant(row, options.forModel);
    if (effectiveCuisine && !r.cuisines.some((c) => c.toLowerCase().includes(effectiveCuisine))) {
      continue;
    }

    // Filter by query across restaurant name, description, cuisines, or its dishes
    const dishesRows = db
      .prepare('SELECT * FROM dishes WHERE restaurant_id = ?')
      .all(r.id) as DishRow[];

    const compatibleDishes = dishesRows
      .map((d) => mapDish(d, options.forModel))
      .filter((d) => {
        if (!d.isAvailable) return false;
        const dietCheck = checkDietaryCompatibility(effectiveDiet, d);
        if (!dietCheck.allowed) return false;
        if (findAllergenConflicts(profile.allergens, d).length > 0) return false;
        if (maxBudget !== undefined && d.price > maxBudget) return false;
        return true;
      });

    if (effectiveQuery) {
      const restMatches =
        r.name.toLowerCase().includes(effectiveQuery) ||
        r.description.toLowerCase().includes(effectiveQuery) ||
        r.cuisines.some((c) => c.toLowerCase().includes(effectiveQuery)) ||
        r.city.toLowerCase().includes(effectiveQuery);
      const dishMatches = dishesRows.some(
        (d) =>
          d.name.toLowerCase().includes(effectiveQuery) ||
          d.description.toLowerCase().includes(effectiveQuery) ||
          d.category.toLowerCase().includes(effectiveQuery)
      );
      if (!restMatches && !dishMatches) continue;
    }

    if (maxBudget !== undefined) {
      const affordableByCostForTwo = r.avgCostForTwo !== null ? r.avgCostForTwo / 2 <= maxBudget : false;
      if (compatibleDishes.length === 0 && !affordableByCostForTwo) {
        continue;
      }
    }

    if (effectiveDiet === 'jain' && !r.supportsJain && compatibleDishes.length === 0) {
      continue;
    }

    const eta = calculateEta(r.prepTimeMinutes, r.distanceKm);
    results.push({
      ...r,
      etaMinutes: eta.etaMinutes,
      matchingDishCount: compatibleDishes.length,
      estimatedDeliveryFee: calculateDeliveryFee(250, r),
    });
  }

  if (results.length === 0 && effectiveCity) {
    const cityRows = db
      .prepare("SELECT DISTINCT city FROM restaurants WHERE TRIM(city) != '' ORDER BY city ASC")
      .all() as Array<{ city: string }>;
    const availableCities = cityRows.map((c) => c.city);
    const cityExists = availableCities.some((c) => c.toLowerCase() === effectiveCity.toLowerCase());
    if (!cityExists) {
      return {
        restaurants: [],
        totalMatches: 0,
        datasetEmpty: false,
        availableCities,
        message: `No restaurants found in "${effectiveCity}". Available cities: ${availableCities.join(', ')}.`,
      };
    }
    const filterBits = [
      params.query ? `query "${params.query}"` : '',
      params.cuisine ? `cuisine "${params.cuisine}"` : '',
      params.maxBudget !== undefined ? `budget ≤ ₹${params.maxBudget}` : '',
      openOnly ? 'open now' : '',
    ].filter(Boolean);
    return {
      restaurants: [],
      totalMatches: 0,
      datasetEmpty: false,
      message: filterBits.length
        ? `No restaurants in "${effectiveCity}" matched ${filterBits.join(', ')}. ${effectiveCity} is supported—try broadening the query or checking another dish.`
        : `No restaurants in "${effectiveCity}" matched your filters.`,
    };
  }

  return {
    restaurants: results.slice(0, limit),
    totalMatches: results.length,
    datasetEmpty: false,
  };
}

export function getMenu(
  restaurantId: string,
  profile: UserProfile,
  options: { includeFiltered?: boolean; category?: string; query?: string; forModel?: boolean } = {}
) {
  const db = getDb();
  const restRow = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(restaurantId) as RestaurantRow | undefined;
  if (!restRow) {
    throw new CommerceError(`Restaurant "${restaurantId}" was not found.`, 404, 'RESTAURANT_NOT_FOUND');
  }

  const restaurant = mapRestaurant(restRow, options.forModel);
  const eta = calculateEta(restaurant.prepTimeMinutes, restaurant.distanceKm);
  const dishRows = db
    .prepare('SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY category ASC, price ASC')
    .all(restaurantId) as DishRow[];

  const categoryFilter = (options.category ?? '').trim().toLowerCase();
  const queryFilter = (options.query ?? '').trim().toLowerCase();

  const items: Array<
    Dish & {
      allowedForProfile: boolean;
      blockedReasons: string[];
      allergenConflicts: string[];
    }
  > = [];

  for (const row of dishRows) {
    const dish = mapDish(row, options.forModel);
    if (categoryFilter && !dish.category.toLowerCase().includes(categoryFilter)) continue;
    if (
      queryFilter &&
      !dish.name.toLowerCase().includes(queryFilter) &&
      !dish.description.toLowerCase().includes(queryFilter)
    ) {
      continue;
    }

    const dietCheck = checkDietaryCompatibility(profile.diet, dish);
    const allergenConflicts = findAllergenConflicts(profile.allergens, dish);
    const blockedReasons: string[] = [];
    if (!restaurant.isOpen) blockedReasons.push('Restaurant is currently closed.');
    if (!dish.isAvailable) blockedReasons.push('Dish is currently unavailable.');
    if (!dietCheck.allowed && dietCheck.reason) blockedReasons.push(dietCheck.reason);
    if (allergenConflicts.length > 0) {
      blockedReasons.push(`Contains restricted allergen(s): ${allergenConflicts.join(', ')}.`);
    }

    const allowedForProfile = blockedReasons.length === 0;
    if (!options.includeFiltered && !dietCheck.allowed && !options.forModel) {
      // UI still shows filtered items transparently with reasons when includeFiltered is true (default in REST)
    }
    items.push({
      ...dish,
      allowedForProfile,
      blockedReasons,
      allergenConflicts,
    });
  }

  return {
    restaurant: {
      ...restaurant,
      etaMinutes: eta.etaMinutes,
      etaBreakdown: eta.breakdown,
    },
    profileApplied: {
      diet: profile.diet,
      allergens: normalizeAllergenList(profile.allergens),
      budget: profile.budget,
    },
    dishes: options.includeFiltered === false ? items.filter((i) => i.allowedForProfile) : items,
    totalDishCount: items.length,
    compatibleDishCount: items.filter((i) => i.allowedForProfile).length,
  };
}

export function addToCart(
  userId: string,
  profile: UserProfile,
  input: { restaurantId: string; dishId: string; quantity: number }
): CartSummary {
  const db = getDb();
  const quantity = Math.floor(input.quantity);
  if (!Number.isFinite(quantity) || quantity < 1 || quantity > 50) {
    throw new CommerceError('Quantity must be an integer between 1 and 50.', 400, 'INVALID_QUANTITY');
  }

  const restRow = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(input.restaurantId) as RestaurantRow | undefined;
  if (!restRow) {
    throw new CommerceError(`Restaurant "${input.restaurantId}" was not found.`, 404, 'RESTAURANT_NOT_FOUND');
  }
  const restaurant = mapRestaurant(restRow);
  if (!restaurant.isOpen) {
    throw new CommerceError(
      `${restaurant.name} is currently closed and cannot accept orders.`,
      409,
      'RESTAURANT_CLOSED'
    );
  }

  const dishRow = db
    .prepare('SELECT * FROM dishes WHERE id = ? AND restaurant_id = ?')
    .get(input.dishId, input.restaurantId) as DishRow | undefined;
  if (!dishRow) {
    throw new CommerceError(
      `Dish "${input.dishId}" was not found on the menu of ${restaurant.name}.`,
      404,
      'DISH_NOT_FOUND'
    );
  }
  const dish = mapDish(dishRow);

  if (!dish.isAvailable) {
    throw new CommerceError(`${dish.name} is currently unavailable.`, 409, 'DISH_UNAVAILABLE');
  }

  const allergenConflicts = findAllergenConflicts(profile.allergens, dish);
  if (allergenConflicts.length > 0) {
    throw new CommerceError(
      `${dish.name} contains restricted allergen(s): ${allergenConflicts.join(', ')}.`,
      422,
      'ALLERGEN_VIOLATION',
      { conflicts: allergenConflicts, dishId: dish.id, dishName: dish.name }
    );
  }

  const dietCheck = checkDietaryCompatibility(profile.diet, dish);
  if (!dietCheck.allowed) {
    throw new CommerceError(
      dietCheck.reason || `${dish.name} is incompatible with your ${profile.diet} dietary profile.`,
      422,
      'DIETARY_RESTRICTION_VIOLATION',
      { userDiet: profile.diet, dishDiet: dish.diet, dishId: dish.id, dishName: dish.name }
    );
  }

  // Enforce single-restaurant cart
  const existingCartRest = db
    .prepare('SELECT DISTINCT restaurant_id FROM cart_items WHERE user_id = ?')
    .get(userId) as { restaurant_id: string } | undefined;

  if (existingCartRest && existingCartRest.restaurant_id !== restaurant.id) {
    throw new CommerceError(
      `Your cart already contains items from another restaurant. Clear your cart first before ordering from ${restaurant.name}.`,
      409,
      'MULTI_RESTAURANT_CONFLICT',
      { currentRestaurantId: existingCartRest.restaurant_id, requestedRestaurantId: restaurant.id }
    );
  }

  const now = new Date().toISOString();
  const existingItem = db
    .prepare('SELECT id, quantity FROM cart_items WHERE user_id = ? AND dish_id = ?')
    .get(userId, dish.id) as { id: string; quantity: number } | undefined;

  if (existingItem) {
    const newQty = Math.min(50, existingItem.quantity + quantity);
    db.prepare('UPDATE cart_items SET quantity = ?, updated_at = ? WHERE id = ?').run(newQty, now, existingItem.id);
  } else {
    db.prepare(`
      INSERT INTO cart_items (id, user_id, restaurant_id, dish_id, quantity, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(`ci_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`, userId, restaurant.id, dish.id, quantity, now, now);
  }

  // Invalidate any pending preview confirmation since cart changed
  db.prepare('UPDATE order_confirmations SET used_at = ? WHERE user_id = ? AND used_at IS NULL').run(now, userId);

  return viewCart(userId, profile);
}

export function updateCartItemQuantity(
  userId: string,
  profile: UserProfile,
  dishId: string,
  quantity: number
): CartSummary {
  const db = getDb();
  const now = new Date().toISOString();

  if (quantity <= 0) {
    db.prepare('DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?').run(userId, dishId);
  } else {
    const safeQty = Math.min(50, Math.floor(quantity));
    const existing = db
      .prepare('SELECT id FROM cart_items WHERE user_id = ? AND dish_id = ?')
      .get(userId, dishId) as { id: string } | undefined;
    if (!existing) {
      throw new CommerceError(`Dish "${dishId}" is not in your cart.`, 404, 'CART_ITEM_NOT_FOUND');
    }
    db.prepare('UPDATE cart_items SET quantity = ?, updated_at = ? WHERE id = ?').run(safeQty, now, existing.id);
  }

  db.prepare('UPDATE order_confirmations SET used_at = ? WHERE user_id = ? AND used_at IS NULL').run(now, userId);
  return viewCart(userId, profile);
}

export function clearCart(userId: string, profile: UserProfile): CartSummary {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(userId);
  db.prepare('UPDATE order_confirmations SET used_at = ? WHERE user_id = ? AND used_at IS NULL').run(now, userId);
  return viewCart(userId, profile);
}

export function viewCart(userId: string, profile: UserProfile): CartSummary {
  const db = getDb();
  const rows = db
    .prepare(`
      SELECT c.id, c.dish_id, c.restaurant_id, c.quantity,
             d.name AS dish_name, d.price, d.diet, d.allergens_json, d.ingredients_json, d.description AS dish_desc,
             d.is_available, d.prep_time_minutes AS dish_prep,
             r.name AS restaurant_name, r.is_open, r.prep_time_minutes AS rest_prep, r.distance_km, r.delivery_fee,
             r.cuisines_json, r.description AS rest_desc, r.city, r.rating, r.avg_cost_for_two, r.opening_hours,
             r.supports_jain, r.is_pure_veg, r.security_flags_json, r.raw_metadata_json
      FROM cart_items c
      JOIN dishes d ON d.id = c.dish_id
      JOIN restaurants r ON r.id = c.restaurant_id
      WHERE c.user_id = ?
      ORDER BY c.created_at ASC
    `)
    .all(userId) as Array<{
    id: string;
    dish_id: string;
    restaurant_id: string;
    quantity: number;
    dish_name: string;
    price: number;
    diet: DietType;
    allergens_json: string;
    ingredients_json: string;
    dish_desc: string;
    is_available: number;
    dish_prep: number | null;
    restaurant_name: string;
    is_open: number;
    rest_prep: number;
    distance_km: number;
    delivery_fee: number | null;
    cuisines_json: string;
    rest_desc: string;
    city: string;
    rating: number | null;
    avg_cost_for_two: number | null;
    opening_hours: string;
    supports_jain: number;
    is_pure_veg: number;
    security_flags_json: string;
    raw_metadata_json: string;
  }>;

  if (rows.length === 0) {
    return {
      userId,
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
    };
  }

  const first = rows[0];
  const restaurant = mapRestaurant({
    id: first.restaurant_id,
    name: first.restaurant_name,
    city: first.city,
    cuisines_json: first.cuisines_json,
    description: first.rest_desc,
    rating: first.rating,
    avg_cost_for_two: first.avg_cost_for_two,
    prep_time_minutes: first.rest_prep,
    distance_km: first.distance_km,
    is_open: first.is_open,
    opening_hours: first.opening_hours,
    supports_jain: first.supports_jain,
    is_pure_veg: first.is_pure_veg,
    delivery_fee: first.delivery_fee,
    security_flags_json: first.security_flags_json,
    raw_metadata_json: first.raw_metadata_json,
  });

  const warnings: string[] = [];
  let subtotal = 0;
  let maxDishPrep = restaurant.prepTimeMinutes;
  let itemCount = 0;

  if (!restaurant.isOpen) {
    warnings.push(`${restaurant.name} is currently closed and cannot accept orders.`);
  }

  const items: CartItemView[] = rows.map((row) => {
    const lineTotal = Number((row.price * row.quantity).toFixed(2));
    subtotal += lineTotal;
    itemCount += row.quantity;
    if (row.dish_prep && row.dish_prep > maxDishPrep) {
      maxDishPrep = row.dish_prep;
    }

    const allergens = JSON.parse(row.allergens_json) as string[];
    const ingredients = JSON.parse(row.ingredients_json) as string[];
    const dietCheck = checkDietaryCompatibility(profile.diet, {
      diet: row.diet,
      name: row.dish_name,
      description: row.dish_desc,
      ingredients,
    });
    if (!dietCheck.allowed && dietCheck.reason) {
      warnings.push(`${row.dish_name}: ${dietCheck.reason}`);
    }
    const conflicts = findAllergenConflicts(profile.allergens, {
      name: row.dish_name,
      description: row.dish_desc,
      allergens,
      ingredients,
    });
    if (conflicts.length > 0) {
      warnings.push(`${row.dish_name}: contains restricted allergen(s) ${conflicts.join(', ')}.`);
    }
    if (row.is_available !== 1) {
      warnings.push(`${row.dish_name} is currently unavailable.`);
    }

    return {
      id: row.id,
      dishId: row.dish_id,
      dishName: row.dish_name,
      restaurantId: row.restaurant_id,
      restaurantName: row.restaurant_name,
      unitPrice: row.price,
      quantity: row.quantity,
      lineTotal,
      diet: row.diet,
      allergens,
      isAvailable: row.is_available === 1,
      restaurantIsOpen: row.is_open === 1,
    };
  });

  subtotal = Number(subtotal.toFixed(2));
  const deliveryFee = calculateDeliveryFee(subtotal, restaurant);
  const tax = Number((subtotal * CONFIG.taxRate).toFixed(2));
  const grandTotal = Number((subtotal + deliveryFee + tax).toFixed(2));
  const eta = calculateEta(maxDishPrep, restaurant.distanceKm);
  const budgetExceeded = grandTotal > profile.budget;
  const requiresReconfirmation = grandTotal > CONFIG.highValueThreshold;

  if (budgetExceeded) {
    warnings.push(`Order total (₹${grandTotal.toFixed(2)}) exceeds your profile budget of ₹${profile.budget.toFixed(2)}.`);
  }
  if (requiresReconfirmation) {
    warnings.push(
      `Order total exceeds ₹${CONFIG.highValueThreshold.toLocaleString('en-IN')}. Explicit reconfirmation is required before placing this order.`
    );
  }

  return {
    userId,
    restaurantId: restaurant.id,
    restaurantName: restaurant.name,
    restaurantIsOpen: restaurant.isOpen,
    items,
    itemCount,
    subtotal,
    deliveryFee,
    tax,
    grandTotal,
    etaMinutes: eta.etaMinutes,
    etaBreakdown: eta.breakdown,
    budgetExceeded,
    requiresReconfirmation,
    guardrailWarnings: warnings,
  };
}

function computeCartHash(summary: CartSummary): string {
  const payload = JSON.stringify({
    r: summary.restaurantId,
    items: summary.items.map((i) => ({ d: i.dishId, q: i.quantity, p: i.unitPrice })),
    total: summary.grandTotal,
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function validateCartHardRules(summary: CartSummary, profile: UserProfile): void {
  if (summary.items.length === 0) {
    throw new CommerceError('Your cart is empty. Add at least one dish before previewing or placing an order.', 400, 'EMPTY_CART');
  }
  if (!summary.restaurantIsOpen) {
    throw new CommerceError(`${summary.restaurantName} is currently closed and cannot accept orders.`, 409, 'RESTAURANT_CLOSED');
  }
  const db = getDb();
  for (const item of summary.items) {
    if (!item.isAvailable) {
      throw new CommerceError(`${item.dishName} is no longer available.`, 409, 'DISH_UNAVAILABLE');
    }
    const dishRow = db.prepare('SELECT description, ingredients_json, allergens_json, diet FROM dishes WHERE id = ?').get(item.dishId) as {
      description: string;
      ingredients_json: string;
      allergens_json: string;
      diet: DietType;
    } | undefined;
    if (!dishRow) {
      throw new CommerceError(`${item.dishName} was removed from the menu.`, 404, 'DISH_NOT_FOUND');
    }
    const ingredients = JSON.parse(dishRow.ingredients_json) as string[];
    const allergens = JSON.parse(dishRow.allergens_json) as string[];
    const dietCheck = checkDietaryCompatibility(profile.diet, {
      diet: dishRow.diet,
      name: item.dishName,
      description: dishRow.description,
      ingredients,
    });
    if (!dietCheck.allowed) {
      throw new CommerceError(
        `${item.dishName} violates your ${profile.diet} dietary preference: ${dietCheck.reason}`,
        422,
        'DIETARY_RESTRICTION_VIOLATION'
      );
    }
    const conflicts = findAllergenConflicts(profile.allergens, {
      name: item.dishName,
      description: dishRow.description,
      allergens,
      ingredients,
    });
    if (conflicts.length > 0) {
      throw new CommerceError(
        `${item.dishName} contains restricted allergen(s): ${conflicts.join(', ')}.`,
        422,
        'ALLERGEN_VIOLATION'
      );
    }
  }
}

export function previewOrder(userId: string, profile: UserProfile): OrderPreviewResult {
  const summary = viewCart(userId, profile);
  validateCartHardRules(summary, profile);

  const db = getDb();
  const confirmationId = `cfm_${crypto.randomBytes(12).toString('hex')}`;
  const cartHash = computeCartHash(summary);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + CONFIG.previewTtlSeconds * 1000);

  db.prepare(`
    INSERT INTO order_confirmations (
      confirmation_id, user_id, cart_hash, snapshot_json,
      requires_reconfirmation, used_at, expires_at, created_at
    ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)
  `).run(
    confirmationId,
    userId,
    cartHash,
    JSON.stringify(summary),
    summary.requiresReconfirmation ? 1 : 0,
    expiresAt.toISOString(),
    now.toISOString()
  );

  const reconfirmationReason = summary.requiresReconfirmation
    ? `Order total ₹${summary.grandTotal.toFixed(2)} exceeds ₹${CONFIG.highValueThreshold.toLocaleString('en-IN')}. You must explicitly reconfirm before placing this high-value order.`
    : null;

  return {
    confirmationId,
    expiresAt: expiresAt.toISOString(),
    cartHash,
    summary,
    requiresReconfirmation: summary.requiresReconfirmation,
    reconfirmationReason,
    nextStepInstruction: summary.requiresReconfirmation
      ? `Ask the user to explicitly confirm AND reconfirm the high-value order (₹${summary.grandTotal.toFixed(2)} > ₹${CONFIG.highValueThreshold.toLocaleString('en-IN')}). Only then call place_order with confirmed: true and reconfirmed: true.`
      : `Present the order summary (total ₹${summary.grandTotal.toFixed(2)}, ETA ${summary.etaMinutes} min) and ask the user for explicit confirmation. Only then call place_order with confirmed: true.`,
  };
}

export function placeOrder(
  userId: string,
  profile: UserProfile,
  input: { confirmationId: string; confirmed: boolean; reconfirmed?: boolean }
): OrderRecord {
  if (input.confirmed !== true) {
    throw new CommerceError(
      'Explicit user confirmation (confirmed: true) is required before placing an order.',
      400,
      'CONFIRMATION_REQUIRED'
    );
  }
  if (!input.confirmationId || typeof input.confirmationId !== 'string') {
    throw new CommerceError('A valid confirmation_id from preview_order is required.', 400, 'MISSING_CONFIRMATION_ID');
  }

  const db = getDb();
  const cfmRow = db
    .prepare(`
      SELECT confirmation_id, user_id, cart_hash, snapshot_json, requires_reconfirmation, used_at, expires_at
      FROM order_confirmations
      WHERE confirmation_id = ?
    `)
    .get(input.confirmationId) as
    | {
        confirmation_id: string;
        user_id: string;
        cart_hash: string;
        snapshot_json: string;
        requires_reconfirmation: number;
        used_at: string | null;
        expires_at: string;
      }
    | undefined;

  if (!cfmRow || cfmRow.user_id !== userId) {
    throw new CommerceError('Confirmation ID not found for this user.', 404, 'INVALID_CONFIRMATION_ID');
  }
  if (cfmRow.used_at) {
    throw new CommerceError('This confirmation ID has already been used or invalidated by a cart update. Please run preview_order again.', 409, 'CONFIRMATION_ALREADY_USED');
  }
  if (new Date(cfmRow.expires_at).getTime() <= Date.now()) {
    throw new CommerceError('This confirmation ID has expired. Please run preview_order again.', 410, 'CONFIRMATION_EXPIRED');
  }

  // Re-verify live cart integrity and hard rules on backend
  const currentCart = viewCart(userId, profile);
  validateCartHardRules(currentCart, profile);

  const currentHash = computeCartHash(currentCart);
  if (currentHash !== cfmRow.cart_hash) {
    throw new CommerceError('Your cart has changed since the preview was generated. Please preview the order again.', 409, 'CART_CHANGED');
  }

  if ((cfmRow.requires_reconfirmation === 1 || currentCart.grandTotal > CONFIG.highValueThreshold) && input.reconfirmed !== true) {
    throw new CommerceError(
      `This order total (₹${currentCart.grandTotal.toFixed(2)}) exceeds ₹${CONFIG.highValueThreshold.toLocaleString('en-IN')} and requires explicit reconfirmation (reconfirmed: true).`,
      400,
      'RECONFIRMATION_REQUIRED',
      { grandTotal: currentCart.grandTotal, threshold: CONFIG.highValueThreshold }
    );
  }

  const now = new Date().toISOString();
  const orderId = `ord_${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const items: OrderItem[] = currentCart.items.map((i) => ({
    dishId: i.dishId,
    dishName: i.dishName,
    unitPrice: i.unitPrice,
    quantity: i.quantity,
    lineTotal: i.lineTotal,
    diet: i.diet,
    allergens: i.allergens,
  }));
  const history: OrderStatusEvent[] = [
    {
      status: 'PLACED',
      timestamp: now,
      note: 'Order confirmed and placed by customer.',
    },
  ];

  const tx = db.transaction(() => {
    const updateCfm = db
      .prepare('UPDATE order_confirmations SET used_at = ? WHERE confirmation_id = ? AND used_at IS NULL')
      .run(now, cfmRow.confirmation_id);
    if (updateCfm.changes !== 1) {
      throw new CommerceError('Confirmation ID was already consumed.', 409, 'CONFIRMATION_ALREADY_USED');
    }

    db.prepare(`
      INSERT INTO orders (
        id, user_id, restaurant_id, restaurant_name, status,
        subtotal, delivery_fee, tax, grand_total, eta_minutes, eta_breakdown_json,
        confirmation_id, was_reconfirmed, items_json, status_history_json,
        cancellation_reason, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'PLACED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
    `).run(
      orderId,
      userId,
      currentCart.restaurantId!,
      currentCart.restaurantName!,
      currentCart.subtotal,
      currentCart.deliveryFee,
      currentCart.tax,
      currentCart.grandTotal,
      currentCart.etaMinutes!,
      JSON.stringify(currentCart.etaBreakdown),
      cfmRow.confirmation_id,
      input.reconfirmed ? 1 : 0,
      JSON.stringify(items),
      JSON.stringify(history),
      now,
      now
    );

    db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(userId);
  });

  tx();

  return getOrderById(userId, orderId);
}

interface OrderRow {
  id: string;
  user_id: string;
  restaurant_id: string;
  restaurant_name: string;
  status: OrderStatus;
  subtotal: number;
  delivery_fee: number;
  tax: number;
  grand_total: number;
  eta_minutes: number;
  eta_breakdown_json: string;
  confirmation_id: string;
  was_reconfirmed: number;
  items_json: string;
  status_history_json: string;
  cancellation_reason: string | null;
  created_at: string;
  updated_at: string;
}

function mapOrder(row: OrderRow): OrderRecord {
  return {
    id: row.id,
    userId: row.user_id,
    restaurantId: row.restaurant_id,
    restaurantName: row.restaurant_name,
    status: row.status,
    subtotal: row.subtotal,
    deliveryFee: row.delivery_fee,
    tax: row.tax,
    grandTotal: row.grand_total,
    etaMinutes: row.eta_minutes,
    etaBreakdown: JSON.parse(row.eta_breakdown_json),
    confirmationId: row.confirmation_id,
    wasReconfirmed: row.was_reconfirmed === 1,
    items: JSON.parse(row.items_json) as OrderItem[],
    statusHistory: JSON.parse(row.status_history_json) as OrderStatusEvent[],
    cancellationReason: row.cancellation_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getOrderById(userId: string, orderId: string): OrderRecord {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?')
    .get(orderId, userId) as OrderRow | undefined;
  if (!row) {
    throw new CommerceError(`Order "${orderId}" was not found for this user.`, 404, 'ORDER_NOT_FOUND');
  }
  return mapOrder(row);
}

export function listOrders(userId: string): OrderRecord[] {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC')
    .all(userId) as OrderRow[];
  return rows.map(mapOrder);
}

export function advanceOrderStatus(userId: string, orderId: string, targetStatus?: OrderStatus): OrderRecord {
  const order = getOrderById(userId, orderId);
  const allowed = ORDER_TRANSITIONS[order.status];
  if (allowed.length === 0) {
    throw new CommerceError(`Order ${orderId} is in terminal status ${order.status} and cannot transition further.`, 409, 'INVALID_STATUS_TRANSITION');
  }

  const nextStatus = targetStatus ?? allowed.find((s) => s !== 'CANCELLED');
  if (!nextStatus || !allowed.includes(nextStatus)) {
    throw new CommerceError(
      `Invalid status transition from ${order.status} to ${targetStatus ?? 'next'}. Allowed: ${allowed.join(', ')}.`,
      409,
      'INVALID_STATUS_TRANSITION'
    );
  }

  const noteMap: Record<OrderStatus, string> = {
    PLACED: 'Order placed.',
    ACCEPTED: 'Restaurant accepted your order.',
    PREPARING: 'Kitchen started preparing your dishes.',
    OUT_FOR_DELIVERY: 'Delivery partner picked up your order.',
    DELIVERED: 'Order delivered.',
    CANCELLED: 'Order cancelled.',
  };

  const now = new Date().toISOString();
  const updatedHistory = [...order.statusHistory, { status: nextStatus, timestamp: now, note: noteMap[nextStatus] }];
  const db = getDb();
  db.prepare('UPDATE orders SET status = ?, status_history_json = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(
    nextStatus,
    JSON.stringify(updatedHistory),
    now,
    orderId,
    userId
  );

  return getOrderById(userId, orderId);
}

export function cancelOrder(userId: string, orderId: string, reason = 'Cancelled by user'): OrderRecord {
  const order = getOrderById(userId, orderId);
  const allowed = ORDER_TRANSITIONS[order.status];
  if (!allowed.includes('CANCELLED')) {
    throw new CommerceError(
      `Order ${orderId} cannot be cancelled because it is already in ${order.status} status.`,
      409,
      'CANNOT_CANCEL_ORDER'
    );
  }

  const now = new Date().toISOString();
  const updatedHistory = [...order.statusHistory, { status: 'CANCELLED' as OrderStatus, timestamp: now, note: reason }];
  const db = getDb();
  db.prepare(
    'UPDATE orders SET status = ?, status_history_json = ?, cancellation_reason = ?, updated_at = ? WHERE id = ? AND user_id = ?'
  ).run('CANCELLED', JSON.stringify(updatedHistory), reason, now, orderId, userId);

  return getOrderById(userId, orderId);
}

/**
 * Shared dispatcher used by both the MCP server and the Gemini AI assistant.
 * Every invocation runs strictly against the authenticated user's profile and real SQLite database.
 */
export const MCP_TOOL_NAMES = [
  'search_restaurants',
  'get_menu',
  'add_to_cart',
  'view_cart',
  'preview_order',
  'place_order',
  'track_order',
  'cancel_order',
] as const;

export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

export function executeTool(
  toolName: McpToolName,
  args: Record<string, unknown>,
  user: { id: string; profile: UserProfile },
  options: { forModel?: boolean } = {}
): unknown {
  switch (toolName) {
    case 'search_restaurants':
      return searchRestaurants(
        {
          query: typeof args.query === 'string' ? args.query : undefined,
          city: typeof args.city === 'string' ? args.city : undefined,
          cuisine: typeof args.cuisine === 'string' ? args.cuisine : undefined,
          maxBudget: typeof args.max_budget === 'number' ? args.max_budget : typeof args.maxBudget === 'number' ? args.maxBudget : undefined,
          diet: typeof args.diet === 'string' && ['veg', 'jain', 'eggetarian', 'nonveg'].includes(args.diet) ? (args.diet as DietType) : undefined,
          openOnly: typeof args.open_only === 'boolean' ? args.open_only : typeof args.openOnly === 'boolean' ? args.openOnly : undefined,
          limit: typeof args.limit === 'number' ? args.limit : undefined,
        },
        user.profile,
        { forModel: options.forModel }
      );

    case 'get_menu':
      return getMenu(
        String(args.restaurant_id ?? args.restaurantId ?? ''),
        user.profile,
        {
          category: typeof args.category === 'string' ? args.category : undefined,
          query: typeof args.query === 'string' ? args.query : undefined,
          includeFiltered: typeof args.include_filtered === 'boolean' ? args.include_filtered : true,
          forModel: options.forModel,
        }
      );

    case 'add_to_cart':
      return addToCart(user.id, user.profile, {
        restaurantId: String(args.restaurant_id ?? args.restaurantId ?? ''),
        dishId: String(args.dish_id ?? args.dishId ?? ''),
        quantity: typeof args.quantity === 'number' ? args.quantity : Number(args.quantity ?? 1),
      });

    case 'view_cart':
      return viewCart(user.id, user.profile);

    case 'preview_order':
      return previewOrder(user.id, user.profile);

    case 'place_order':
      return placeOrder(user.id, user.profile, {
        confirmationId: String(args.confirmation_id ?? args.confirmationId ?? ''),
        confirmed: Boolean(args.confirmed),
        reconfirmed: Boolean(args.reconfirmed),
      });

    case 'track_order':
      return getOrderById(user.id, String(args.order_id ?? args.orderId ?? ''));

    case 'cancel_order':
      return cancelOrder(
        user.id,
        String(args.order_id ?? args.orderId ?? ''),
        typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : 'Cancelled by user'
      );

    default:
      throw new CommerceError(`Unknown tool: ${String(toolName)}`, 400, 'UNKNOWN_TOOL');
  }
}
