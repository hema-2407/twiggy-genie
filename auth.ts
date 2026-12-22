import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { CONFIG } from './config.ts';
import { getDb } from './db.ts';
import { normalizeAllergenList } from './security.ts';
import type { DietType, SessionUser, UserProfile } from './types.ts';

export const evalTokenSchema = z.object({
  diet: z.enum(['veg', 'jain', 'eggetarian', 'nonveg']),
  allergens: z.array(z.string().max(64)).max(30).default([]),
  city: z.string().max(120).default(''),
  budget: z.number().finite().positive().max(100000),
});

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function issueEvalToken(profileInput: UserProfile): {
  token: string;
  tokenType: 'Bearer';
  expiresAt: string;
  user: SessionUser;
} {
  const db = getDb();
  const normalizedAllergens = normalizeAllergenList(profileInput.allergens);
  const cleanCity = profileInput.city.trim();
  const userId = `usr_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const rawToken = `tg_${crypto.randomBytes(32).toString('base64url')}`;
  const tokenHash = hashToken(rawToken);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + CONFIG.tokenTtlSeconds * 1000);

  const tx = db.transaction(() => {
    db.prepare(`
      INSERT INTO users (id, diet, allergens_json, city, budget, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      userId,
      profileInput.diet,
      JSON.stringify(normalizedAllergens),
      cleanCity,
      profileInput.budget,
      now.toISOString()
    );

    db.prepare(`
      INSERT INTO sessions (token_hash, user_id, created_at, expires_at)
      VALUES (?, ?, ?, ?)
    `).run(tokenHash, userId, now.toISOString(), expiresAt.toISOString());
  });
  tx();

  return {
    token: rawToken,
    tokenType: 'Bearer',
    expiresAt: expiresAt.toISOString(),
    user: {
      id: userId,
      profile: {
        diet: profileInput.diet,
        allergens: normalizedAllergens,
        city: cleanCity,
        budget: profileInput.budget,
      },
      createdAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
    },
  };
}

export function resolveUserFromBearerHeader(authHeader: string | undefined): SessionUser | null {
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  const token = match[1].trim();
  if (!token) return null;

  const db = getDb();
  const tokenHash = hashToken(token);
  const row = db
    .prepare(`
      SELECT u.id, u.diet, u.allergens_json, u.city, u.budget, u.created_at, s.expires_at
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?
    `)
    .get(tokenHash) as
    | {
        id: string;
        diet: DietType;
        allergens_json: string;
        city: string;
        budget: number;
        created_at: string;
        expires_at: string;
      }
    | undefined;

  if (!row) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    return null;
  }

  return {
    id: row.id,
    profile: {
      diet: row.diet,
      allergens: JSON.parse(row.allergens_json) as string[],
      city: row.city,
      budget: row.budget,
    },
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

export interface AuthenticatedRequest extends Request {
  user?: SessionUser;
}

export function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const user = resolveUserFromBearerHeader(req.headers.authorization);
  if (!user) {
    res.status(401).json({
      error: 'Authentication required. Call POST /api/eval/token with your dietary profile to obtain a Bearer token.',
      code: 'UNAUTHORIZED',
    });
    return;
  }
  req.user = user;
  next();
}
