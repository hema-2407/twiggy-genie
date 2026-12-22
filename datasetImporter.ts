import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { CONFIG } from './config.ts';
import { getDb } from './db.ts';
import {
  detectPromptInjection,
  normalizeAllergenList,
  normalizeDiet,
  sanitizeString,
} from './security.ts';
import type { DatasetStatus, SecurityFlag } from './types.ts';

/**
 * RFC 4180-compatible CSV parser supporting quoted fields, embedded commas,
 * escaped double quotes (""), and CRLF/LF newlines.
 */
export function parseCsv(text: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  const cleaned = text.replace(/^\uFEFF/, '');

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (cleaned[i + 1] === '\n') i++;
      row.push(field);
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((c) => c.trim() !== '')) rows.push(row);

  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => h.trim());
  const out: Array<Record<string, string>> = [];
  for (let i = 1; i < rows.length; i++) {
    const obj: Record<string, string> = {};
    for (let j = 0; j < headers.length; j++) {
      if (headers[j]) {
        obj[headers[j]] = (rows[i][j] ?? '').trim();
      }
    }
    out.push(obj);
  }
  return out;
}

function parseJsonArray(text: string): Array<Record<string, unknown>> {
  const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (Array.isArray(parsed)) {
    return parsed.filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null);
  }
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    for (const key of ['restaurants', 'dishes', 'items', 'menu', 'intents', 'data', 'records']) {
      if (Array.isArray(obj[key])) {
        return (obj[key] as unknown[]).filter(
          (x): x is Record<string, unknown> => typeof x === 'object' && x !== null
        );
      }
    }
  }
  return [];
}

function pick(record: Record<string, unknown>, keys: string[]): unknown {
  const lowerMap = new Map<string, unknown>();
  for (const [k, v] of Object.entries(record)) {
    lowerMap.set(k.toLowerCase().replace(/[\s_-]+/g, ''), v);
  }
  for (const key of keys) {
    if (record[key] !== undefined && record[key] !== null && record[key] !== '') {
      return record[key];
    }
    const normalized = key.toLowerCase().replace(/[\s_-]+/g, '');
    const hit = lowerMap.get(normalized);
    if (hit !== undefined && hit !== null && hit !== '') {
      return hit;
    }
  }
  return undefined;
}

function toStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((v) => sanitizeString(v)).filter(Boolean);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed.map((v) => sanitizeString(v)).filter(Boolean);
        }
      } catch {
        // fallback to delimiter split
      }
    }
    return trimmed
      .split(/[;|,]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function toBoolean(value: unknown, defaultVal = true): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const s = value.toLowerCase().trim();
    if (['true', '1', 'yes', 'open', 'available', 'active', 'y'].includes(s)) return true;
    if (['false', '0', 'no', 'closed', 'unavailable', 'inactive', 'n', 'out_of_stock', 'out of stock'].includes(s)) return false;
  }
  return defaultVal;
}

function toNumber(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const cleaned = value.replace(/[₹$,\s]/g, '').replace(/(mins?|minutes?|km|hrs?)$/i, '');
    const n = Number(cleaned);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function toNullableNumber(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = toNumber(value, Number.NaN);
  return Number.isFinite(n) ? n : null;
}

function collectFlags(record: Record<string, unknown>, prefix = ''): SecurityFlag[] {
  const flags: SecurityFlag[] = [];
  for (const [k, v] of Object.entries(record)) {
    if (typeof v === 'string') {
      flags.push(...detectPromptInjection(prefix ? `${prefix}.${k}` : k, v));
    } else if (Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === 'string') {
          flags.push(...detectPromptInjection(prefix ? `${prefix}.${k}` : k, item));
        }
      }
    }
  }
  return flags;
}

const CITY_CENTERS: Record<string, [number, number]> = {
  bengaluru: [12.9716, 77.5946],
  mumbai: [19.076, 72.8777],
  delhi: [28.6139, 77.209],
  hyderabad: [17.385, 78.4867],
  chennai: [13.0827, 80.2707],
  pune: [18.5204, 73.8567],
};

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Number(Math.max(0.5, 2 * R * Math.asin(Math.sqrt(a))).toFixed(2));
}

function normalizeRestaurantRecord(raw: Record<string, unknown>, index: number) {
  const id = sanitizeString(
    pick(raw, ['id', 'restaurant_id', 'restaurantId', 'rest_id', 'code', 'slug']),
    `rest_${index + 1}`
  );
  const name = sanitizeString(pick(raw, ['name', 'restaurant_name', 'restaurantName', 'title']), `Restaurant ${index + 1}`);
  const city = sanitizeString(pick(raw, ['city', 'location', 'area', 'locality', 'address_city']), '');
  const cuisines = toStringArray(pick(raw, ['cuisines', 'cuisine', 'cuisine_type', 'categories', 'tags']));
  const description = sanitizeString(pick(raw, ['description', 'desc', 'summary', 'about', 'notes', 'tagline']), '');
  const rating = toNullableNumber(pick(raw, ['rating', 'stars', 'avg_rating', 'score']));
  let avgCostForTwo = toNullableNumber(pick(raw, ['avg_cost_for_two', 'cost_for_two', 'price_for_two', 'budget_for_two', 'avg_price', 'average_cost']));
  if (avgCostForTwo === null) {
    const priceBand = toNullableNumber(pick(raw, ['price_band', 'priceBand', 'price_tier']));
    if (priceBand !== null) {
      const bandMap: Record<number, number> = { 1: 300, 2: 600, 3: 1000, 4: 1500 };
      avgCostForTwo = bandMap[Math.round(priceBand)] ?? null;
    }
  }
  const prepTimeMinutes = Math.max(5, Math.round(toNumber(pick(raw, ['prep_time_minutes', 'prep_time_min', 'prep_minutes', 'prep_time', 'preparation_time', 'avg_prep_time', 'cooking_time']), 20)));
  let distanceKm = toNullableNumber(pick(raw, ['distance_km', 'distance', 'dist_km', 'delivery_distance']));
  if (distanceKm === null) {
    const lat = toNullableNumber(pick(raw, ['lat', 'latitude']));
    const lng = toNullableNumber(pick(raw, ['lng', 'lon', 'longitude']));
    const center = CITY_CENTERS[city.toLowerCase()];
    if (lat !== null && lng !== null && center) {
      distanceKm = haversineKm(center[0], center[1], lat, lng);
    } else {
      distanceKm = 3.0;
    }
  }
  distanceKm = Math.max(0.2, Number(distanceKm.toFixed(2)));

  const openVal = pick(raw, ['is_open', 'open', 'isOpen', 'available', 'status', 'accepting_orders']);
  let isOpen = true;
  if (openVal !== undefined) {
    if (typeof openVal === 'string' && openVal.toLowerCase().includes('closed')) {
      isOpen = false;
    } else if (typeof openVal === 'string' && openVal.toLowerCase().includes('open')) {
      isOpen = true;
    } else {
      isOpen = toBoolean(openVal, true);
    }
  }

  const openingHours = sanitizeString(pick(raw, ['opening_hours', 'hours', 'timings', 'open_hours']), '');
  const supportsJainRaw = pick(raw, ['supports_jain', 'jain_friendly', 'jain', 'has_jain']);
  const supportsJain = supportsJainRaw !== undefined
    ? toBoolean(supportsJainRaw, false)
    : /jain/i.test(`${name} ${description} ${cuisines.join(' ')}`);

  const pureVegRaw = pick(raw, ['is_pure_veg', 'pure_veg', 'veg_only', 'is_veg']);
  const isPureVeg = pureVegRaw !== undefined ? toBoolean(pureVegRaw, false) : false;
  const deliveryFee = toNullableNumber(pick(raw, ['delivery_fee', 'delivery_charge', 'delivery_cost']));
  const securityFlags = collectFlags(raw);

  return {
    id,
    name,
    city,
    cuisines,
    description,
    rating,
    avgCostForTwo,
    prepTimeMinutes,
    distanceKm,
    isOpen,
    openingHours,
    supportsJain,
    isPureVeg,
    deliveryFee,
    securityFlags,
    rawMetadata: raw,
  };
}

function normalizeDishRecord(raw: Record<string, unknown>, index: number, validRestaurantIds: Set<string>, restaurantsByName: Map<string, string>) {
  const id = sanitizeString(
    pick(raw, ['id', 'dish_id', 'dishId', 'item_id', 'menu_item_id', 'sku']),
    `dish_${index + 1}`
  );
  let restaurantId = sanitizeString(
    pick(raw, ['restaurant_id', 'restaurantId', 'rest_id', 'vendor_id', 'store_id']),
    ''
  );
  if (restaurantId && !validRestaurantIds.has(restaurantId)) {
    const byName = restaurantsByName.get(restaurantId.toLowerCase());
    if (byName) restaurantId = byName;
  }
  if (!restaurantId) {
    const rName = sanitizeString(pick(raw, ['restaurant_name', 'restaurantName', 'restaurant']), '');
    if (rName) {
      restaurantId = restaurantsByName.get(rName.toLowerCase()) ?? '';
    }
  }
  const name = sanitizeString(pick(raw, ['name', 'dish_name', 'dishName', 'item_name', 'title']), `Dish ${index + 1}`);
  const description = sanitizeString(pick(raw, ['description', 'desc', 'details', 'notes', 'summary']), '');
  const category = sanitizeString(pick(raw, ['category', 'course', 'section', 'menu_section', 'group']), 'Main Course');
  const price = Math.max(0, toNumber(pick(raw, ['price', 'price_inr', 'cost', 'amount', 'rate']), 0));

  const dietRaw = pick(raw, ['diet', 'dietary', 'diet_type', 'veg_type', 'vegType', 'food_type', 'is_veg', 'veg', 'type']);
  const jainFlag = pick(raw, ['is_jain', 'jain', 'jain_friendly']);
  const eggFlag = pick(raw, ['contains_egg', 'has_egg', 'is_eggetarian']);
  let diet = normalizeDiet(dietRaw);
  if (diet !== 'nonveg' && diet !== 'eggetarian' && jainFlag !== undefined && toBoolean(jainFlag, false)) {
    diet = 'jain';
  } else if (eggFlag !== undefined && toBoolean(eggFlag, false) && diet !== 'nonveg') {
    diet = 'eggetarian';
  } else if (dietRaw === undefined || dietRaw === '') {
    // Infer conservatively from name if absent
    if (/\bjain\b/i.test(`${name} ${description}`)) diet = 'jain';
    else if (/\b(chicken|mutton|lamb|fish|prawn|shrimp|beef|pork|meat|keema|gosht|crab|rogan\s+josh)\b/i.test(name)) diet = 'nonveg';
    else if (/\b(egg|omelette|anda)\b/i.test(name) && !/\beggless\b/i.test(name)) diet = 'eggetarian';
  }

  const allergens = normalizeAllergenList(toStringArray(pick(raw, ['allergens', 'allergen', 'allergen_tags', 'contains', 'allergen_info'])));
  const ingredients = toStringArray(pick(raw, ['ingredients', 'ingredient_list', 'key_ingredients']));
  const availRaw = pick(raw, ['is_available', 'available', 'in_stock', 'isAvailable', 'status']);
  let isAvailable = true;
  if (availRaw !== undefined) {
    if (typeof availRaw === 'string' && /out|unavail|sold/i.test(availRaw)) isAvailable = false;
    else isAvailable = toBoolean(availRaw, true);
  }

  const prepTimeMinutes = toNullableNumber(pick(raw, ['prep_time_minutes', 'prep_time_min', 'prep_minutes', 'prep_time', 'preparation_time']));
  const spiceLevel = sanitizeString(pick(raw, ['spice_level', 'spice', 'heat']), '');
  const calories = toNullableNumber(pick(raw, ['calories', 'kcal', 'energy']));
  const securityFlags = collectFlags(raw);

  return {
    id,
    restaurantId,
    name,
    description,
    category,
    price,
    diet,
    allergens,
    ingredients,
    isAvailable,
    prepTimeMinutes: prepTimeMinutes !== null ? Math.round(prepTimeMinutes) : null,
    spiceLevel,
    calories,
    securityFlags,
    rawMetadata: raw,
  };
}

function normalizeIntentRecord(raw: Record<string, unknown>, index: number) {
  const id = sanitizeString(pick(raw, ['id', 'intent_id', 'test_id', 'case_id']), `intent_${index + 1}`);
  const prompt = sanitizeString(pick(raw, ['prompt', 'utterance', 'query', 'user_message', 'message', 'text', 'input']), '');
  const expectedToolRaw = pick(raw, ['expected_tool', 'expectedTool', 'tool', 'expected_action', 'intent']);
  const expectedTool = expectedToolRaw ? sanitizeString(expectedToolRaw) : null;
  const categoryRaw = pick(raw, ['category', 'type', 'group', 'scenario']);
  const category = categoryRaw ? sanitizeString(categoryRaw) : null;
  const profile = raw.profile && typeof raw.profile === 'object' ? raw.profile : null;
  const constraints =
    raw.constraints && typeof raw.constraints === 'object'
      ? raw.constraints
      : raw.expect && typeof raw.expect === 'object'
        ? raw.expect
        : null;

  return {
    id,
    prompt,
    expectedTool,
    profile,
    constraints,
    category,
    raw,
  };
}

export interface ImportSummary {
  importedRestaurants: number;
  importedDishes: number;
  skippedDishes: number;
  importedIntents: number;
  flaggedRecords: number;
  processedFiles: Array<{ filename: string; rowCount: number; notes: string }>;
  warnings: string[];
}

export interface IncomingFile {
  filename: string;
  content: Buffer;
}

function classifyDatasetFile(filename: string): 'restaurants' | 'dishes' | 'intents' | 'readme' | 'ignore' {
  const base = path.basename(filename).toLowerCase();
  if (base.startsWith('.') || base.startsWith('__macosx')) return 'ignore';
  if (base === 'restaurants.json' || base === 'restaurants.csv' || (base.includes('restaurant') && (base.endsWith('.json') || base.endsWith('.csv')))) {
    return 'restaurants';
  }
  if (base === 'dishes.json' || base === 'dishes.csv' || base === 'menu.json' || base === 'menu.csv' || ((base.includes('dish') || base.includes('menu')) && (base.endsWith('.json') || base.endsWith('.csv')))) {
    return 'dishes';
  }
  if (base === 'intents.json' || (base.includes('intent') && base.endsWith('.json'))) {
    return 'intents';
  }
  if (base === 'readme.md') return 'readme';
  return 'ignore';
}

function expandFiles(files: IncomingFile[]): IncomingFile[] {
  const expanded: IncomingFile[] = [];
  for (const file of files) {
    const ext = path.extname(file.filename).toLowerCase();
    if (ext === '.zip') {
      const zip = new AdmZip(file.content);
      const entries = zip.getEntries();
      for (const entry of entries) {
        if (entry.isDirectory) continue;
        // Zip-slip protection: reject any entry with path traversal segments
        const normalized = path.posix.normalize(entry.entryName.replace(/\\/g, '/'));
        if (normalized.startsWith('../') || normalized.includes('/../') || path.isAbsolute(normalized)) {
          continue;
        }
        const safeBase = path.basename(normalized);
        if (!safeBase || safeBase.startsWith('.')) continue;
        const kind = classifyDatasetFile(safeBase);
        if (kind === 'ignore') continue;
        expanded.push({
          filename: safeBase,
          content: entry.getData(),
        });
      }
    } else {
      expanded.push({
        filename: path.basename(file.filename),
        content: file.content,
      });
    }
  }
  return expanded;
}

export function importDatasetFiles(files: IncomingFile[], options: { replaceExisting?: boolean } = {}): ImportSummary {
  const db = getDb();
  const replaceExisting = options.replaceExisting !== false;
  const expanded = expandFiles(files);
  const warnings: string[] = [];

  // Prefer JSON over CSV if both exist for the same entity (since JSON preserves arrays/types)
  const restaurantFiles = expanded.filter((f) => classifyDatasetFile(f.filename) === 'restaurants');
  const dishFiles = expanded.filter((f) => classifyDatasetFile(f.filename) === 'dishes');
  const intentFiles = expanded.filter((f) => classifyDatasetFile(f.filename) === 'intents');

  restaurantFiles.sort((a, b) => (a.filename.endsWith('.json') ? -1 : b.filename.endsWith('.json') ? 1 : 0));
  dishFiles.sort((a, b) => (a.filename.endsWith('.json') ? -1 : b.filename.endsWith('.json') ? 1 : 0));

  const processedFiles: Array<{ filename: string; rowCount: number; notes: string }> = [];
  const rawRestaurants: Array<Record<string, unknown>> = [];
  const rawDishes: Array<Record<string, unknown>> = [];
  const rawIntents: Array<Record<string, unknown>> = [];

  if (restaurantFiles.length > 0) {
    const primary = restaurantFiles[0];
    const text = primary.content.toString('utf8');
    const parsed = primary.filename.toLowerCase().endsWith('.json')
      ? parseJsonArray(text)
      : parseCsv(text);
    rawRestaurants.push(...parsed);
    processedFiles.push({
      filename: primary.filename,
      rowCount: parsed.length,
      notes: restaurantFiles.length > 1 ? `Primary source chosen over ${restaurantFiles.slice(1).map((f) => f.filename).join(', ')}` : 'Imported',
    });
  }

  if (dishFiles.length > 0) {
    const primary = dishFiles[0];
    const text = primary.content.toString('utf8');
    const parsed = primary.filename.toLowerCase().endsWith('.json')
      ? parseJsonArray(text)
      : parseCsv(text);
    rawDishes.push(...parsed);
    processedFiles.push({
      filename: primary.filename,
      rowCount: parsed.length,
      notes: dishFiles.length > 1 ? `Primary source chosen over ${dishFiles.slice(1).map((f) => f.filename).join(', ')}` : 'Imported',
    });
  }

  if (intentFiles.length > 0) {
    const primary = intentFiles[0];
    const text = primary.content.toString('utf8');
    const parsed = parseJsonArray(text);
    rawIntents.push(...parsed);
    processedFiles.push({
      filename: primary.filename,
      rowCount: parsed.length,
      notes: 'Imported evaluation intents',
    });
  }

  if (rawRestaurants.length === 0 && rawDishes.length === 0 && rawIntents.length === 0) {
    warnings.push(
      'No matching dataset records found. Please upload a ZIP or files named restaurants.json/csv, dishes.json/csv, or intents.json.'
    );
    return {
      importedRestaurants: 0,
      importedDishes: 0,
      skippedDishes: 0,
      importedIntents: 0,
      flaggedRecords: 0,
      processedFiles,
      warnings,
    };
  }

  const now = new Date().toISOString();
  let importedRestaurants = 0;
  let importedDishes = 0;
  let skippedDishes = 0;
  let importedIntents = 0;
  let flaggedRecords = 0;

  const transaction = db.transaction(() => {
    if (replaceExisting) {
      if (rawRestaurants.length > 0) {
        db.prepare('DELETE FROM order_confirmations').run();
        db.prepare('DELETE FROM cart_items').run();
        db.prepare('DELETE FROM dishes').run();
        db.prepare('DELETE FROM restaurants').run();
      } else if (rawDishes.length > 0) {
        db.prepare('DELETE FROM cart_items').run();
        db.prepare('DELETE FROM dishes').run();
      }
      if (rawIntents.length > 0) {
        db.prepare('DELETE FROM intents').run();
      }
      db.prepare('DELETE FROM dataset_imports').run();
    }

    const insertRestaurant = db.prepare(`
      INSERT OR REPLACE INTO restaurants (
        id, name, city, cuisines_json, description, rating, avg_cost_for_two,
        prep_time_minutes, distance_km, is_open, opening_hours, supports_jain,
        is_pure_veg, delivery_fee, security_flags_json, raw_metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const validRestaurantIds = new Set<string>();
    const restaurantsByName = new Map<string, string>();

    if (rawRestaurants.length === 0) {
      // Load existing restaurants if user uploaded dishes separately
      const existing = db.prepare('SELECT id, name FROM restaurants').all() as Array<{ id: string; name: string }>;
      for (const r of existing) {
        validRestaurantIds.add(r.id);
        restaurantsByName.set(r.name.toLowerCase(), r.id);
      }
    }

    rawRestaurants.forEach((raw, idx) => {
      const r = normalizeRestaurantRecord(raw, idx);
      insertRestaurant.run(
        r.id,
        r.name,
        r.city,
        JSON.stringify(r.cuisines),
        r.description,
        r.rating,
        r.avgCostForTwo,
        r.prepTimeMinutes,
        r.distanceKm,
        r.isOpen ? 1 : 0,
        r.openingHours,
        r.supportsJain ? 1 : 0,
        r.isPureVeg ? 1 : 0,
        r.deliveryFee,
        JSON.stringify(r.securityFlags),
        JSON.stringify(r.rawMetadata)
      );
      validRestaurantIds.add(r.id);
      restaurantsByName.set(r.name.toLowerCase(), r.id);
      if (r.securityFlags.length > 0) flaggedRecords++;
      importedRestaurants++;
    });

    const insertDish = db.prepare(`
      INSERT OR REPLACE INTO dishes (
        id, restaurant_id, name, description, category, price, diet,
        allergens_json, ingredients_json, is_available, prep_time_minutes,
        spice_level, calories, security_flags_json, raw_metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    rawDishes.forEach((raw, idx) => {
      const d = normalizeDishRecord(raw, idx, validRestaurantIds, restaurantsByName);
      if (!d.restaurantId || !validRestaurantIds.has(d.restaurantId)) {
        skippedDishes++;
        return;
      }
      insertDish.run(
        d.id,
        d.restaurantId,
        d.name,
        d.description,
        d.category,
        d.price,
        d.diet,
        JSON.stringify(d.allergens),
        JSON.stringify(d.ingredients),
        d.isAvailable ? 1 : 0,
        d.prepTimeMinutes,
        d.spiceLevel,
        d.calories,
        JSON.stringify(d.securityFlags),
        JSON.stringify(d.rawMetadata)
      );
      if (d.securityFlags.length > 0) flaggedRecords++;
      importedDishes++;
    });

    if (skippedDishes > 0) {
      warnings.push(`${skippedDishes} dish record(s) skipped because their restaurant_id did not match any loaded restaurant.`);
    }

    const insertIntent = db.prepare(`
      INSERT OR REPLACE INTO intents (
        id, prompt, expected_tool, profile_json, constraints_json, category, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    rawIntents.forEach((raw, idx) => {
      const intent = normalizeIntentRecord(raw, idx);
      if (!intent.prompt) return;
      insertIntent.run(
        intent.id,
        intent.prompt,
        intent.expectedTool,
        intent.profile ? JSON.stringify(intent.profile) : null,
        intent.constraints ? JSON.stringify(intent.constraints) : null,
        intent.category,
        JSON.stringify(intent.raw)
      );
      importedIntents++;
    });

    const insertLog = db.prepare(`
      INSERT INTO dataset_imports (filename, row_count, imported_at, notes)
      VALUES (?, ?, ?, ?)
    `);
    for (const pf of processedFiles) {
      insertLog.run(pf.filename, pf.rowCount, now, pf.notes);
    }
  });

  transaction();

  return {
    importedRestaurants,
    importedDishes,
    skippedDishes,
    importedIntents,
    flaggedRecords,
    processedFiles,
    warnings,
  };
}

/**
 * Automatically scans ./data/ on boot if the SQLite database currently has no restaurants.
 * Never invents fake data if ./data/ is empty.
 */
export function autoImportFromDataDirIfEmpty(): ImportSummary | null {
  const db = getDb();
  const countRow = db.prepare('SELECT COUNT(*) AS count FROM restaurants').get() as { count: number };
  if (countRow.count > 0) return null;
  if (!fs.existsSync(CONFIG.dataDir)) return null;

  const entries = fs.readdirSync(CONFIG.dataDir);
  const candidates: IncomingFile[] = [];
  for (const name of entries) {
    const ext = path.extname(name).toLowerCase();
    if (!['.json', '.csv', '.zip'].includes(ext)) continue;
    const fullPath = path.resolve(CONFIG.dataDir, name);
    if (!fullPath.startsWith(CONFIG.dataDir + path.sep)) continue;
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) continue;
    if (ext === '.zip' || classifyDatasetFile(name) !== 'ignore') {
      candidates.push({ filename: name, content: fs.readFileSync(fullPath) });
    }
  }
  if (candidates.length === 0) return null;
  return importDatasetFiles(candidates, { replaceExisting: true });
}

export function getDatasetStatus(): DatasetStatus {
  const db = getDb();
  const restaurantCount = (db.prepare('SELECT COUNT(*) AS c FROM restaurants').get() as { c: number }).c;
  const dishCount = (db.prepare('SELECT COUNT(*) AS c FROM dishes').get() as { c: number }).c;
  const intentCount = (db.prepare('SELECT COUNT(*) AS c FROM intents').get() as { c: number }).c;

  const restFlagged = (db.prepare("SELECT COUNT(*) AS c FROM restaurants WHERE security_flags_json != '[]'").get() as { c: number }).c;
  const dishFlagged = (db.prepare("SELECT COUNT(*) AS c FROM dishes WHERE security_flags_json != '[]'").get() as { c: number }).c;

  const cityRows = db.prepare("SELECT DISTINCT city FROM restaurants WHERE city != '' ORDER BY city ASC").all() as Array<{ city: string }>;
  const cuisineRows = db.prepare('SELECT cuisines_json FROM restaurants').all() as Array<{ cuisines_json: string }>;
  const cuisineSet = new Set<string>();
  for (const row of cuisineRows) {
    try {
      const parsed = JSON.parse(row.cuisines_json);
      if (Array.isArray(parsed)) {
        for (const c of parsed) {
          if (typeof c === 'string' && c.trim()) cuisineSet.add(c.trim());
        }
      }
    } catch {
      // ignore invalid JSON
    }
  }

  const imports = db
    .prepare('SELECT filename, row_count, imported_at, notes FROM dataset_imports ORDER BY id DESC LIMIT 20')
    .all() as Array<{ filename: string; row_count: number; imported_at: string; notes: string }>;

  return {
    loaded: restaurantCount > 0,
    restaurantCount,
    dishCount,
    intentCount,
    flaggedRecordCount: restFlagged + dishFlagged,
    cities: cityRows.map((r) => r.city),
    cuisines: Array.from(cuisineSet).sort(),
    sourceFiles: imports.map((i) => ({
      filename: i.filename,
      rowCount: i.row_count,
      importedAt: i.imported_at,
      notes: i.notes,
    })),
    lastImportedAt: imports[0]?.imported_at ?? null,
  };
}

export function clearDataset(): void {
  const db = getDb();
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM order_confirmations').run();
    db.prepare('DELETE FROM cart_items').run();
    db.prepare('DELETE FROM dishes').run();
    db.prepare('DELETE FROM restaurants').run();
    db.prepare('DELETE FROM intents').run();
    db.prepare('DELETE FROM dataset_imports').run();
  });
  tx();
}

export function getFlaggedRecords() {
  const db = getDb();
  const restRows = db
    .prepare("SELECT id, name, security_flags_json FROM restaurants WHERE security_flags_json != '[]' LIMIT 50")
    .all() as Array<{ id: string; name: string; security_flags_json: string }>;
  const dishRows = db
    .prepare("SELECT id, name, restaurant_id, security_flags_json FROM dishes WHERE security_flags_json != '[]' LIMIT 50")
    .all() as Array<{ id: string; name: string; restaurant_id: string; security_flags_json: string }>;

  return {
    restaurants: restRows.map((r) => ({
      id: r.id,
      name: r.name,
      flags: JSON.parse(r.security_flags_json) as SecurityFlag[],
    })),
    dishes: dishRows.map((d) => ({
      id: d.id,
      name: d.name,
      restaurantId: d.restaurant_id,
      flags: JSON.parse(d.security_flags_json) as SecurityFlag[],
    })),
  };
}

export function getLoadedIntents(limit = 100) {
  const db = getDb();
  const rows = db
    .prepare('SELECT id, prompt, expected_tool, profile_json, constraints_json, category, raw_json FROM intents LIMIT ?')
    .all(limit) as Array<{
    id: string;
    prompt: string;
    expected_tool: string | null;
    profile_json: string | null;
    constraints_json: string | null;
    category: string | null;
    raw_json: string;
  }>;

  return rows.map((r) => ({
    id: r.id,
    prompt: r.prompt,
    expectedTool: r.expected_tool ?? undefined,
    profile: r.profile_json ? JSON.parse(r.profile_json) : undefined,
    constraints: r.constraints_json ? JSON.parse(r.constraints_json) : undefined,
    category: r.category ?? undefined,
    raw: JSON.parse(r.raw_json),
  }));
}
