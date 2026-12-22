import path from 'node:path';
import dotenv from 'dotenv';

dotenv.config();

const projectRoot = process.cwd();

function positiveNumberEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const appUrl = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
const configuredOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((o) => o.trim().replace(/\/+$/, ''))
  .filter(Boolean);

if (appUrl && !configuredOrigins.includes(appUrl)) {
  configuredOrigins.push(appUrl);
}

export const CONFIG = {
  port: positiveNumberEnv('PORT', 3000),
  appUrl,
  nodeEnv: process.env.NODE_ENV || 'development',
  dbPath: path.resolve(projectRoot, (process.env.SQLITE_DB_PATH || './data/twiggy-genie.sqlite').trim()),
  dataDir: path.resolve(projectRoot, (process.env.DATA_DIR || './data').trim()),
  geminiModel: (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim(),
  highValueThreshold: positiveNumberEnv('HIGH_VALUE_ORDER_THRESHOLD', 2000),
  previewTtlSeconds: positiveNumberEnv('PREVIEW_TTL_SECONDS', 600),
  tokenTtlSeconds: 60 * 60 * 24, // 24 hours
  taxRate: 0.05, // 5% GST
  baseDeliveryFee: 29,
  perKmDeliveryFee: 8,
  travelMinutesPerKm: 4,
  baseDispatchMinutes: 5,
  freeDeliverySubtotal: 600,
  allowedOrigins: configuredOrigins,
} as const;
