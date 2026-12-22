import express, { type Request, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import {
  evalTokenSchema,
  issueEvalToken,
  requireAuth,
  type AuthenticatedRequest,
} from './auth.ts';
import {
  getChatHistory,
  resetChatSession,
  runChatTurn,
} from './aiAssistant.ts';
import {
  addToCart,
  advanceOrderStatus,
  cancelOrder,
  clearCart,
  CommerceError,
  getMenu,
  getOrderById,
  listOrders,
  placeOrder,
  previewOrder,
  searchRestaurants,
  updateCartItemQuantity,
  viewCart,
} from './commerceService.ts';
import { CONFIG } from './config.ts';
import {
  clearDataset,
  getDatasetStatus,
  getFlaggedRecords,
  getLoadedIntents,
  importDatasetFiles,
} from './datasetImporter.ts';
import { MCP_TOOL_CATALOG } from './mcpServer.ts';
import type { DietType, OrderStatus } from './types.ts';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 25 * 1024 * 1024, // 25 MB max
    files: 10,
  },
});

function sendError(res: Response, err: unknown) {
  if (err instanceof z.ZodError) {
    res.status(400).json({
      error: 'Validation failed',
      code: 'VALIDATION_ERROR',
      issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
    return;
  }
  if (err instanceof CommerceError) {
    res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
      details: err.details,
    });
    return;
  }
  const message = err instanceof Error ? err.message : 'Internal server error';
  res.status(500).json({ error: message, code: 'INTERNAL_ERROR' });
}

export function createApiRouter(): express.Router {
  const router = express.Router();

  // Health check
  router.get('/health', (_req: Request, res: Response) => {
    const dataset = getDatasetStatus();
    res.json({
      ok: true,
      service: 'twiggy-genie',
      datasetLoaded: dataset.loaded,
      restaurantCount: dataset.restaurantCount,
      dishCount: dataset.dishCount,
      intentCount: dataset.intentCount,
      aiConfigured: Boolean(process.env.GEMINI_API_KEY),
      model: CONFIG.geminiModel,
      highValueThreshold: CONFIG.highValueThreshold,
    });
  });

  // Public dataset status & safety scan report (no secrets)
  router.get('/dataset/status', (_req: Request, res: Response) => {
    try {
      res.json(getDatasetStatus());
    } catch (err) {
      sendError(res, err);
    }
  });

  router.get('/dataset/flagged', (_req: Request, res: Response) => {
    try {
      res.json(getFlaggedRecords());
    } catch (err) {
      sendError(res, err);
    }
  });

  router.get('/dataset/intents', (_req: Request, res: Response) => {
    try {
      res.json({ intents: getLoadedIntents(100) });
    } catch (err) {
      sendError(res, err);
    }
  });

  // Upload challenge dataset ZIP or individual JSON/CSV files
  router.post('/dataset/upload', upload.array('files', 10), (req: Request, res: Response) => {
    try {
      const files = (req.files as Express.Multer.File[] | undefined) ?? [];
      if (files.length === 0) {
        res.status(400).json({
          error: 'No files received. Upload your challenge dataset ZIP or restaurants/dishes/intents files.',
          code: 'NO_FILES',
        });
        return;
      }

      const replaceExisting = req.body?.replace !== 'false';
      const summary = importDatasetFiles(
        files.map((f) => ({ filename: f.originalname, content: f.buffer })),
        { replaceExisting }
      );
      res.json({
        ok: true,
        summary,
        status: getDatasetStatus(),
      });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.delete('/dataset', (_req: Request, res: Response) => {
    try {
      clearDataset();
      res.json({ ok: true, status: getDatasetStatus() });
    } catch (err) {
      sendError(res, err);
    }
  });

  // MCP catalog metadata for docs/inspector view
  router.get('/mcp/info', (_req: Request, res: Response) => {
    res.json({
      endpoint: '/mcp',
      transport: 'Streamable HTTP (stateless)',
      auth: 'Authorization: Bearer <token from POST /api/eval/token>',
      tools: MCP_TOOL_CATALOG,
    });
  });

  // Authentication & User Profile Token Minting
  router.post('/eval/token', (req: Request, res: Response) => {
    try {
      const parsed = evalTokenSchema.parse(req.body);
      const issued = issueEvalToken(parsed);
      res.status(201).json(issued);
    } catch (err) {
      sendError(res, err);
    }
  });

  // Protected user profile inspection
  router.get('/profile', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    res.json({ user: req.user });
  });

  // Restaurant search
  router.get('/restaurants', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    try {
      const dietParam = typeof req.query.diet === 'string' && ['veg', 'jain', 'eggetarian', 'nonveg'].includes(req.query.diet)
        ? (req.query.diet as DietType)
        : undefined;
      const maxBudget = req.query.max_budget !== undefined && req.query.max_budget !== ''
        ? Number(req.query.max_budget)
        : undefined;

      const result = searchRestaurants(
        {
          query: typeof req.query.query === 'string' ? req.query.query : undefined,
          city: typeof req.query.city === 'string' ? req.query.city : undefined,
          cuisine: typeof req.query.cuisine === 'string' ? req.query.cuisine : undefined,
          maxBudget: Number.isFinite(maxBudget) ? maxBudget : undefined,
          diet: dietParam,
          openOnly: req.query.open_only === 'true' || req.query.open_only === '1',
          limit: req.query.limit ? Number(req.query.limit) : 40,
        },
        req.user!.profile
      );
      res.json(result);
    } catch (err) {
      sendError(res, err);
    }
  });

  // Restaurant menu
  router.get('/restaurants/:id/menu', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    try {
      const menu = getMenu(String(req.params.id), req.user!.profile, {
        category: typeof req.query.category === 'string' ? req.query.category : undefined,
        query: typeof req.query.query === 'string' ? req.query.query : undefined,
        includeFiltered: req.query.include_filtered !== 'false',
      });
      res.json(menu);
    } catch (err) {
      sendError(res, err);
    }
  });

  // Cart endpoints
  router.get('/cart', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    try {
      res.json(viewCart(req.user!.id, req.user!.profile));
    } catch (err) {
      sendError(res, err);
    }
  });

  const addCartSchema = z.object({
    restaurantId: z.string().min(1).max(120),
    dishId: z.string().min(1).max(120),
    quantity: z.number().int().min(1).max(50).default(1),
  });

  router.post('/cart/items', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    try {
      const body = addCartSchema.parse({
        restaurantId: req.body?.restaurantId ?? req.body?.restaurant_id,
        dishId: req.body?.dishId ?? req.body?.dish_id,
        quantity: req.body?.quantity !== undefined ? Number(req.body.quantity) : 1,
      });
      const cart = addToCart(req.user!.id, req.user!.profile, body);
      res.status(201).json(cart);
    } catch (err) {
      sendError(res, err);
    }
  });

  router.patch('/cart/items/:dishId', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    try {
      const schema = z.object({ quantity: z.number().int().min(0).max(50) });
      const { quantity } = schema.parse(req.body);
      const cart = updateCartItemQuantity(req.user!.id, req.user!.profile, String(req.params.dishId), quantity);
      res.json(cart);
    } catch (err) {
      sendError(res, err);
    }
  });

  router.delete('/cart', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    try {
      res.json(clearCart(req.user!.id, req.user!.profile));
    } catch (err) {
      sendError(res, err);
    }
  });

  // Orders endpoints
  router.post('/orders/preview', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    try {
      res.json(previewOrder(req.user!.id, req.user!.profile));
    } catch (err) {
      sendError(res, err);
    }
  });

  const placeOrderSchema = z.object({
    confirmationId: z.string().min(1).max(120),
    confirmed: z.boolean(),
    reconfirmed: z.boolean().optional(),
  });

  router.post('/orders', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    try {
      const body = placeOrderSchema.parse({
        confirmationId: req.body?.confirmationId ?? req.body?.confirmation_id,
        confirmed: req.body?.confirmed,
        reconfirmed: req.body?.reconfirmed,
      });
      const order = placeOrder(req.user!.id, req.user!.profile, body);
      res.status(201).json(order);
    } catch (err) {
      sendError(res, err);
    }
  });

  router.get('/orders', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    try {
      res.json({ orders: listOrders(req.user!.id) });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.get('/orders/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    try {
      res.json(getOrderById(req.user!.id, String(req.params.id)));
    } catch (err) {
      sendError(res, err);
    }
  });

  router.post('/orders/:id/advance', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    try {
      const target = typeof req.body?.status === 'string' ? (req.body.status as OrderStatus) : undefined;
      res.json(advanceOrderStatus(req.user!.id, String(req.params.id), target));
    } catch (err) {
      sendError(res, err);
    }
  });

  router.post('/orders/:id/cancel', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    try {
      const reason = typeof req.body?.reason === 'string' && req.body.reason.trim()
        ? req.body.reason.trim()
        : 'Cancelled by user';
      res.json(cancelOrder(req.user!.id, String(req.params.id), reason));
    } catch (err) {
      sendError(res, err);
    }
  });

  // AI Chat Assistant (SSE streaming)
  router.get('/chat/history', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    try {
      res.json({ messages: getChatHistory(req.user!.id) });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.post('/chat/reset', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    try {
      resetChatSession(req.user!.id);
      res.json({ ok: true });
    } catch (err) {
      sendError(res, err);
    }
  });

  const chatSchema = z.object({
    message: z.string().min(1).max(2000),
    explicitConfirmation: z.boolean().optional(),
    explicitReconfirmation: z.boolean().optional(),
  });

  router.post('/chat', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    let parsed;
    try {
      parsed = chatSchema.parse(req.body);
    } catch (err) {
      sendError(res, err);
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    res.write(': connected\n\n');

    const keepAlive = setInterval(() => {
      if (!res.writableEnded) {
        res.write(': keepalive\n\n');
      }
    }, 4000);

    const writeEvent = (eventType: string, data: Record<string, unknown>) => {
      if (res.writableEnded) return;
      res.write(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    try {
      await runChatTurn(
        req.user!,
        parsed.message,
        (evt) => writeEvent(evt.type, evt.data),
        {
          explicitConfirmation: parsed.explicitConfirmation,
          explicitReconfirmation: parsed.explicitReconfirmation,
        }
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Chat stream error';
      writeEvent('error', { error: msg });
    } finally {
      clearInterval(keepAlive);
      if (!res.writableEnded) res.end();
    }
  });

  return router;
}
