# Twiggy Genie — Architecture

Twiggy Genie separates frontend presentation, backend business rules, SQLite persistence, remote Streamable HTTP MCP tooling, and AI orchestration into distinct modules. Every safety guardrail is enforced deterministically on the server regardless of whether a request arrives from the web UI, REST API, AI assistant, or an external MCP client.

## High-Level System Diagram

```text
React + TypeScript SPA (src/)
   │  Authorization: Bearer <token held in JS memory only>
   │  SSE stream (/api/chat) · REST (/api/*) · MCP Inspector (/mcp)
   ▼
Express Server (server.ts)
   ├── /api/*   ──► REST Router (server/routes.ts)
   ├── /mcp     ──► Stateless Streamable HTTP MCP Server (server/mcpServer.ts)
   └── AI Chat  ──► Gemini Interactions API Orchestrator (server/aiAssistant.ts)
                         │
                         ▼
                Shared Commerce Service (server/commerceService.ts)
                         │  • Exact case-insensitive city search
                         │  • Closed-restaurant order blocking (409)
                         │  • ETA = prep + ceil(distanceKm * 4) + 5
                         │  • Dietary hierarchy & allergen synonym check
                         │  • Single-use expiring confirmation IDs + cart hash
                         │  • High-value (>₹2,000) reconfirmation gate
                         │  • Order status state machine
                         ▼
                Security & Guardrails (server/security.ts)
                         │  • Prompt-injection detection & stripping
                         │  • Untrusted dataset framing for LLM tool outputs
                         ▼
                SQLite Database (server/db.ts via better-sqlite3)
```

## 1. Frontend Architecture (`src/`)

The frontend is a React 19 + TypeScript SPA styled with Tailwind CSS v4 and built by Vite.

- **`src/App.tsx`**: Top-level shell managing active tabs (**Discover**, **Assistant**, **Orders**, **Dataset**, **API & MCP**), live cart drawer, profile modal, and token state.
- **`src/api.ts`**: Typed fetch wrapper that holds the user's Bearer token strictly in **JavaScript memory** (never `localStorage` or `sessionStorage`) and attaches `Authorization: Bearer <token>` to every protected request.
- **`src/components/`**:
  - `DiscoverView.tsx`: Restaurant search (city, cuisine, budget, diet, open status) and menu explorer with live dietary/allergen compatibility tags.
  - `AssistantView.tsx`: Multi-turn SSE streaming chat UI rendering visible tool-call activity (`tool_start` / `tool_result`), inline order preview cards, explicit confirmation controls, and live cart sync.
  - `CartDrawer.tsx`: Cart quantity updates, itemized subtotal/delivery/GST breakdown, ETA, and explicit preview/confirm actions.
  - `OrdersView.tsx`: Order history, status timeline, manual status advancement for evaluation, and cancellation.
  - `DatasetView.tsx`: Drag-and-drop ZIP/JSON/CSV uploader, counts, and prompt-injection scan report.
  - `DeveloperDocsView.tsx`: Interactive REST reference and live MCP tool caller for `/mcp`.
  - `ProfileModal.tsx`: Dietary preference, allergen list, city, and budget selector that mints a fresh session token via `POST /api/eval/token`.

## 2. Backend Server (`server.ts` & `server/`)

| Path | Responsibility |
| --- | --- |
| `server.ts` | Express entry point, CORS origin allowlist (`ALLOWED_ORIGINS`), mounts `/api` and `/mcp`, serves Vite middleware in dev and `dist/` in production. |
| `server/config.ts` | Environment configuration, default Gemini model (`gemini-3.5-flash-lite`), ETA constants, GST rate, `HIGH_VALUE_ORDER_THRESHOLD` (`2000`), `PREVIEW_TTL_SECONDS` (`600`). |
| `server/db.ts` | SQLite WAL initialization and normalized schema (`users`, `sessions`, `restaurants`, `dishes`, `intents`, `cart_items`, `order_confirmations`, `orders`, `chat_sessions`). |
| `server/datasetImporter.ts` | Safe ZIP/JSON/CSV ingestion with zip-slip path traversal checks, RFC-4180 CSV parsing, flexible column aliases, transactional inserts, and prompt-injection scanning. |
| `server/auth.ts` | Token issuance (`POST /api/eval/token`), SHA-256 token hashing, and `requireAuth` Bearer middleware. |
| `server/security.ts` | Dietary compatibility checks (`jain`, `veg`, `eggetarian`, `nonveg`), allergen synonym conflict detection, prompt-injection detection, and untrusted-data wrapping. |
| `server/commerceService.ts` | Single source of truth for all Twiggy Commerce business logic shared by REST, MCP, and AI chat. |
| `server/mcpServer.ts` | Remote stateless Streamable HTTP MCP server exposing the exact 8 tools with Zod schemas. |
| `server/aiAssistant.ts` | Server-side `@google/genai` client (`ai.interactions.create`) with real tool execution, duplicate read-tool caching, stateless final synthesis fallback, and SSE event streaming. |

## 3. Twiggy Commerce API (`/api/*`)

All commerce endpoints delegate to `server/commerceService.ts` so validation cannot be bypassed:

- **Search (`GET /api/restaurants`)**: Uses exact case-insensitive city matching (`LOWER(TRIM(city)) = ?`), distinguishes unsupported cities (returns `availableCities`) from supported cities with zero dish/filter matches, computes per-restaurant `matchingDishCount` for the user's diet/allergens, and calculates ETA.
- **Menu (`GET /api/restaurants/:id/menu`)**: Returns every dish annotated with `allowedForProfile` and `blockedReasons`.
- **Cart (`GET/POST/PATCH/DELETE /api/cart*`)**: Enforces open restaurant status (`409`), dish availability, single-restaurant cart integrity, allergen checks (checked before diet so allergen violations return `ALLERGEN_VIOLATION`), and dietary rules.
- **ETA Formula**: `prepMinutes + Math.ceil(distanceKm * travelMinutesPerKm) + baseDispatchMinutes` (minimum prep `5`, minimum travel `3`).
- **Totals**: Subtotal + distance-based delivery fee (free above configured threshold) + GST.
- **Orders (`POST /api/orders/preview`, `POST /api/orders`, `GET /api/orders*`, `POST /api/orders/:id/advance`, `POST /api/orders/:id/cancel`)**: Enforce confirmation IDs, per-user isolation, and strict state transitions.

## 4. Remote Streamable HTTP MCP Server (`/mcp`)

Implemented using `@modelcontextprotocol/sdk` over stateless **Streamable HTTP** (`POST /mcp`):

- **Auth**: Every request must include `Authorization: Bearer <token>` issued by `POST /api/eval/token`. Missing/invalid tokens return `401 Unauthorized`.
- **Headers**: Clients send `Content-Type: application/json` and `Accept: application/json, text/event-stream`.
- **Schema Validation**: Every tool validates inputs and outputs with `zod`.
- **Exact Exposed Tools (8)**:
  1. `search_restaurants`
  2. `get_menu`
  3. `add_to_cart`
  4. `view_cart`
  5. `preview_order`
  6. `place_order`
  7. `track_order`
  8. `cancel_order`
- **Isolation & Errors**: Tool handlers receive the authenticated `SessionUser` and call the exact same `server/commerceService.ts` functions as REST, returning structured payloads and explicit error codes (`CLOSED_RESTAURANT`, `ALLERGEN_VIOLATION`, `DIETARY_RESTRICTION_VIOLATION`, `CONFIRMATION_EXPIRED`, `RECONFIRMATION_REQUIRED`, etc.).

## 5. Authentication & Per-User Isolation Flow

1. Client (UI, curl, or evaluator) calls `POST /api/eval/token` with `{ diet, allergens, city, budget }`.
2. `server/auth.ts` validates the profile with Zod, creates a new row in `users`, and mints an opaque token (`tg_` + 32 random bytes from `crypto.randomBytes(32)`).
3. Only the **SHA-256 hash** of the token is stored in the SQLite `sessions` table (plaintext tokens are never persisted).
4. Protected REST routes (`/api/*`) and MCP calls (`/mcp`) pass through `requireAuth`, which hashes the Bearer token, looks up the matching session and user profile, and scopes every cart, confirmation ID, order, and chat history query by `user.id`.
5. Accessing another user's order or confirmation ID is rejected.

## 6. Order Confirmation & High-Value Reconfirmation Flow

No order can be placed directly from the cart or in a single unconfirmed AI turn:

```text
1. Client / AI calls preview_order (POST /api/orders/preview or MCP preview_order)
      │  • Re-validates open restaurant, diet, allergens, and availability
      │  • Computes itemized subtotal, delivery fee, GST, grand total, and ETA
      │  • Computes SHA-256 hash of current cart contents
      │  • Stores single-use confirmation_id in order_confirmations with TTL (default 600s)
      │  • Sets requiresReconfirmation = (grandTotal > ₹2,000)
      ▼
2. Assistant / UI presents itemized summary + confirmationId
      │  • Explicitly asks user to confirm
      │  • If grandTotal > ₹2,000, highlights the high-value warning and requests reconfirmation
      ▼
3. User explicitly confirms (and reconfirms if > ₹2,000)
      │  • AI layer also verifies the latest user message expresses explicit confirmation
      │    before allowing a place_order tool call (defense-in-depth)
      ▼
4. Client / AI calls place_order with { confirmationId, confirmed: true, reconfirmed? }
      │  • Rejects if confirmationId is missing, unknown, already used, or owned by another user
      │  • Rejects if expired (past expires_at)
      │  • Rejects if current cart hash ≠ preview cart hash (cart changed after preview)
      │  • Rejects with RECONFIRMATION_REQUIRED if grandTotal > ₹2,000 and reconfirmed !== true
      │  • Atomically inserts order (status = PLACED), marks confirmation consumed, clears cart
      ▼
5. Order created — user can track or cancel while PLACED/ACCEPTED
```

## 7. Order State Machine

```text
PLACED ──► ACCEPTED ──► PREPARING ──► OUT_FOR_DELIVERY ──► DELIVERED
   │          │
   └──► CANCELLED ◄──┘
```

Cancellation is permitted only in `PLACED` and `ACCEPTED`. Invalid transitions return HTTP `409 INVALID_STATUS_TRANSITION`.

## 8. AI Assistant Orchestration (`server/aiAssistant.ts`)

- Uses server-side `@google/genai` (`ai.interactions.create`) with `GEMINI_MODEL` (default: `gemini-3.5-flash-lite`) and `thinking_level: "minimal"` for low latency.
- Executes real backend tools through `server/commerceService.ts` and streams events over SSE (`: connected` flush + 4s `: keepalive` heartbeats).
- Caches identical read-only tool calls (`search_restaurants`, `get_menu`, `view_cart`) within a single turn to avoid duplicate SQLite queries.
- Caps tool-calling iterations and performs a stateless tool-free synthesis call on the final turn so users never receive an empty reply (even when the Interactions API retains tool definitions under `previous_interaction_id`).
- Sanitizes and wraps dataset fields with an untrusted-data notice before returning them to the model.

## 9. Security & Trust Boundaries

1. **No Frontend Secrets**: `GEMINI_API_KEY` stays strictly in server-side `process.env`.
2. **In-Memory Tokens & Hashed Storage**: Browser holds Bearer tokens in JS memory only; SQLite stores SHA-256 hashes.
3. **Untrusted Dataset Isolation**: Every imported restaurant/dish text field is scanned on import for prompt-injection directives, sanitized before LLM exposure, and wrapped with `untrusted_data_notice`.
4. **Defense-in-Depth Validation**: Even if a prompt injection tricks the model, TypeScript guardrails in `commerceService.ts` and `aiAssistant.ts` block unsafe cart items and unconfirmed/high-value orders before touching SQLite.
5. **Parameterized SQL & Safe Archives**: All SQLite queries use prepared statements with bound parameters, and ZIP imports enforce zip-slip path traversal checks.
