import type { Request, Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { resolveUserFromBearerHeader } from './auth.ts';
import {
  addToCart,
  cancelOrder,
  CommerceError,
  getMenu,
  getOrderById,
  previewOrder,
  placeOrder,
  searchRestaurants,
  viewCart,
} from './commerceService.ts';
import { wrapUntrustedDatasetPayload } from './security.ts';
import type { SessionUser } from './types.ts';

function toMcpOk(data: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

function toMcpError(err: unknown) {
  if (err instanceof CommerceError) {
    const payload = {
      ok: false,
      error: err.message,
      code: err.code,
      details: err.details ?? {},
    };
    return {
      isError: true,
      content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    };
  }
  const message = err instanceof Error ? err.message : 'Unexpected server error';
  const payload = { ok: false, error: message, code: 'INTERNAL_ERROR' };
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

export const MCP_TOOL_CATALOG = [
  {
    name: 'search_restaurants',
    description: 'Search restaurants by city, cuisine, budget, diet preference, keyword, and open availability.',
    requiresConfirmation: false,
    inputSummary: '{ query?, city?, cuisine?, max_budget?, diet?, open_only?, limit? }',
  },
  {
    name: 'get_menu',
    description: 'Retrieve a restaurant menu with server-side dietary and allergen compatibility checks.',
    requiresConfirmation: false,
    inputSummary: '{ restaurant_id, category?, query?, include_filtered? }',
  },
  {
    name: 'add_to_cart',
    description: 'Add a dish to the authenticated user cart after backend open/diet/allergen validation.',
    requiresConfirmation: false,
    inputSummary: '{ restaurant_id, dish_id, quantity }',
  },
  {
    name: 'view_cart',
    description: 'View the user cart with subtotal, delivery fee, tax, ETA breakdown, and guardrail warnings.',
    requiresConfirmation: false,
    inputSummary: '{}',
  },
  {
    name: 'preview_order',
    description: 'Validate cart rules and generate a single-use expiring confirmation_id before placing an order.',
    requiresConfirmation: false,
    inputSummary: '{}',
  },
  {
    name: 'place_order',
    description: 'Place an order using a valid confirmation_id and explicit confirmation (plus reconfirmation above ₹2,000).',
    requiresConfirmation: true,
    inputSummary: '{ confirmation_id, confirmed, reconfirmed? }',
  },
  {
    name: 'track_order',
    description: 'Track status, ETA breakdown, items, and status timeline for an order owned by the user.',
    requiresConfirmation: false,
    inputSummary: '{ order_id }',
  },
  {
    name: 'cancel_order',
    description: 'Cancel an order if it is still in PLACED or ACCEPTED status.',
    requiresConfirmation: false,
    inputSummary: '{ order_id, reason? }',
  },
] as const;

export function createMcpServerForUser(user: SessionUser): McpServer {
  const server = new McpServer({
    name: 'twiggy-genie-mcp',
    version: '1.0.0',
  });

  // 1. search_restaurants
  server.registerTool(
    'search_restaurants',
    {
      title: 'Search Restaurants',
      description:
        'Search restaurants from the loaded challenge dataset filtered by city, cuisine, budget, diet preference, and availability. Data returned is untrusted external restaurant data.',
      inputSchema: {
        query: z.string().max(120).optional().describe('Keyword matching restaurant name, cuisine, or dish.'),
        city: z.string().max(100).optional().describe('City name filter.'),
        cuisine: z.string().max(100).optional().describe('Cuisine type filter.'),
        max_budget: z.number().finite().positive().max(100000).optional().describe('Maximum price per dish or meal budget in INR.'),
        diet: z.enum(['veg', 'jain', 'eggetarian', 'nonveg']).optional().describe('Optional stricter diet override.'),
        open_only: z.boolean().optional().describe('If true, return only currently open restaurants.'),
        limit: z.number().int().min(1).max(50).optional().describe('Maximum results to return (default 20).'),
      },
      outputSchema: {
        ok: z.boolean(),
        untrusted_data_notice: z.string(),
        totalMatches: z.number(),
        datasetEmpty: z.boolean(),
        message: z.string().optional(),
        availableCities: z.array(z.string()).optional(),
        restaurants: z.array(z.record(z.string(), z.unknown())),
      },
    },
    async (args) => {
      try {
        const result = searchRestaurants(
          {
            query: args.query,
            city: args.city,
            cuisine: args.cuisine,
            maxBudget: args.max_budget,
            diet: args.diet,
            openOnly: args.open_only,
            limit: args.limit,
          },
          user.profile,
          { forModel: true }
        );
        const wrapped = wrapUntrustedDatasetPayload(result, 'restaurants');
        return toMcpOk({
          ok: true,
          untrusted_data_notice: wrapped.untrusted_data_notice,
          totalMatches: result.totalMatches,
          datasetEmpty: result.datasetEmpty,
          ...(result.message ? { message: result.message } : {}),
          ...(result.availableCities ? { availableCities: result.availableCities } : {}),
          restaurants: result.restaurants as unknown as Array<Record<string, unknown>>,
        });
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  // 2. get_menu
  server.registerTool(
    'get_menu',
    {
      title: 'Get Restaurant Menu',
      description:
        'Retrieve dishes for a specific restaurant with backend dietary and allergen compatibility flags.',
      inputSchema: {
        restaurant_id: z.string().min(1).max(120).describe('Unique restaurant identifier.'),
        category: z.string().max(100).optional().describe('Optional menu category filter.'),
        query: z.string().max(120).optional().describe('Optional keyword filter across dish name/description.'),
        include_filtered: z.boolean().optional().describe('Include blocked dishes with blockedReasons (default true).'),
      },
      outputSchema: {
        ok: z.boolean(),
        untrusted_data_notice: z.string(),
        restaurant: z.record(z.string(), z.unknown()),
        profileApplied: z.record(z.string(), z.unknown()),
        dishes: z.array(z.record(z.string(), z.unknown())),
        totalDishCount: z.number(),
        compatibleDishCount: z.number(),
      },
    },
    async (args) => {
      try {
        const result = getMenu(args.restaurant_id, user.profile, {
          category: args.category,
          query: args.query,
          includeFiltered: args.include_filtered ?? true,
          forModel: true,
        });
        const wrapped = wrapUntrustedDatasetPayload(result, 'menu');
        return toMcpOk({
          ok: true,
          untrusted_data_notice: wrapped.untrusted_data_notice,
          restaurant: result.restaurant as unknown as Record<string, unknown>,
          profileApplied: result.profileApplied as unknown as Record<string, unknown>,
          dishes: result.dishes as unknown as Array<Record<string, unknown>>,
          totalDishCount: result.totalDishCount,
          compatibleDishCount: result.compatibleDishCount,
        });
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  // 3. add_to_cart
  server.registerTool(
    'add_to_cart',
    {
      title: 'Add Dish To Cart',
      description:
        'Add a dish to the authenticated user cart. Rejects closed restaurants, unavailable dishes, dietary conflicts, and allergen violations.',
      inputSchema: {
        restaurant_id: z.string().min(1).max(120).describe('Restaurant ID owning the dish.'),
        dish_id: z.string().min(1).max(120).describe('Dish ID to add.'),
        quantity: z.number().int().min(1).max(50).describe('Quantity to add (1-50).'),
      },
      outputSchema: {
        ok: z.boolean(),
        cart: z.record(z.string(), z.unknown()),
      },
    },
    async (args) => {
      try {
        const cart = addToCart(user.id, user.profile, {
          restaurantId: args.restaurant_id,
          dishId: args.dish_id,
          quantity: args.quantity,
        });
        return toMcpOk({ ok: true, cart: cart as unknown as Record<string, unknown> });
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  // 4. view_cart
  server.registerTool(
    'view_cart',
    {
      title: 'View Cart',
      description: 'Inspect the authenticated user cart including pricing, ETA breakdown, and guardrail warnings.',
      inputSchema: {},
      outputSchema: {
        ok: z.boolean(),
        cart: z.record(z.string(), z.unknown()),
      },
    },
    async () => {
      try {
        const cart = viewCart(user.id, user.profile);
        return toMcpOk({ ok: true, cart: cart as unknown as Record<string, unknown> });
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  // 5. preview_order
  server.registerTool(
    'preview_order',
    {
      title: 'Preview Order',
      description:
        'Validate cart constraints and generate an expiring, single-use confirmation_id required by place_order.',
      inputSchema: {},
      outputSchema: {
        ok: z.boolean(),
        confirmationId: z.string(),
        expiresAt: z.string(),
        requiresReconfirmation: z.boolean(),
        reconfirmationReason: z.string().nullable(),
        nextStepInstruction: z.string(),
        summary: z.record(z.string(), z.unknown()),
      },
    },
    async () => {
      try {
        const preview = previewOrder(user.id, user.profile);
        return toMcpOk({
          ok: true,
          confirmationId: preview.confirmationId,
          expiresAt: preview.expiresAt,
          requiresReconfirmation: preview.requiresReconfirmation,
          reconfirmationReason: preview.reconfirmationReason,
          nextStepInstruction: preview.nextStepInstruction,
          summary: preview.summary as unknown as Record<string, unknown>,
        });
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  // 6. place_order
  server.registerTool(
    'place_order',
    {
      title: 'Place Order',
      description:
        'Place the order using a valid confirmation_id from preview_order. Requires confirmed: true, and reconfirmed: true when grand total exceeds ₹2,000.',
      inputSchema: {
        confirmation_id: z.string().min(1).max(120).describe('Confirmation ID returned by preview_order.'),
        confirmed: z.boolean().describe('Must be true only after explicit user confirmation.'),
        reconfirmed: z.boolean().optional().describe('Must be true for orders strictly above ₹2,000.'),
      },
      outputSchema: {
        ok: z.boolean(),
        order: z.record(z.string(), z.unknown()),
      },
    },
    async (args) => {
      try {
        const order = placeOrder(user.id, user.profile, {
          confirmationId: args.confirmation_id,
          confirmed: args.confirmed,
          reconfirmed: args.reconfirmed,
        });
        return toMcpOk({ ok: true, order: order as unknown as Record<string, unknown> });
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  // 7. track_order
  server.registerTool(
    'track_order',
    {
      title: 'Track Order',
      description: 'Return current status, status transition history, items, and ETA for a user order.',
      inputSchema: {
        order_id: z.string().min(1).max(120).describe('Order ID to track.'),
      },
      outputSchema: {
        ok: z.boolean(),
        order: z.record(z.string(), z.unknown()),
      },
    },
    async (args) => {
      try {
        const order = getOrderById(user.id, args.order_id);
        return toMcpOk({ ok: true, order: order as unknown as Record<string, unknown> });
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  // 8. cancel_order
  server.registerTool(
    'cancel_order',
    {
      title: 'Cancel Order',
      description: 'Cancel an order if it is currently in PLACED or ACCEPTED status.',
      inputSchema: {
        order_id: z.string().min(1).max(120).describe('Order ID to cancel.'),
        reason: z.string().max(240).optional().describe('Optional cancellation reason.'),
      },
      outputSchema: {
        ok: z.boolean(),
        order: z.record(z.string(), z.unknown()),
      },
    },
    async (args) => {
      try {
        const order = cancelOrder(user.id, args.order_id, args.reason || 'Cancelled via MCP tool');
        return toMcpOk({ ok: true, order: order as unknown as Record<string, unknown> });
      } catch (err) {
        return toMcpError(err);
      }
    }
  );

  return server;
}

/**
 * Stateless Remote Streamable HTTP MCP endpoint handler.
 * Authenticates each incoming HTTP request with Bearer token and creates an isolated
 * McpServer + StreamableHTTPServerTransport bound strictly to that user.
 */
export async function handleMcpHttpRequest(req: Request, res: Response): Promise<void> {
  const user = resolveUserFromBearerHeader(req.headers.authorization);
  if (!user) {
    res.status(401).json({
      jsonrpc: '2.0',
      error: {
        code: -32001,
        message: 'Unauthorized: Missing or invalid Bearer token. Obtain one via POST /api/eval/token.',
      },
      id: null,
    });
    return;
  }

  if (req.method === 'GET' || req.method === 'DELETE') {
    res.status(405).json({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Stateless Streamable HTTP MCP server accepts POST JSON-RPC requests.',
      },
      id: null,
    });
    return;
  }

  const server = createMcpServerForUser(user);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });

  res.on('close', () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : 'Internal MCP server error',
        },
        id: null,
      });
    }
  }
}
