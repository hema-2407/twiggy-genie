import type {
  CartSummary,
  ChatMessage,
  DatasetIntent,
  DatasetStatus,
  DietType,
  HealthInfo,
  McpToolInfo,
  OrderPreviewResult,
  OrderRecord,
  RestaurantItem,
  RestaurantMenuResponse,
  SecurityFlag,
  SessionUser,
  UserProfile,
} from './types';

// Bearer token is held exclusively in JS memory (never localStorage/sessionStorage).
let inMemoryToken: string | null = null;

export function getAuthToken(): string | null {
  return inMemoryToken;
}

export function setAuthToken(token: string | null): void {
  inMemoryToken = token;
}

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  constructor(message: string, status: number, code = 'API_ERROR', details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function request<T>(
  path: string,
  options: RequestInit = {},
  requireToken = true
): Promise<T> {
  const headers = new Headers(options.headers);
  if (!(options.body instanceof FormData) && options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (requireToken && inMemoryToken) {
    headers.set('Authorization', `Bearer ${inMemoryToken}`);
  }

  const res = await fetch(path, { ...options, headers });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    json = {};
  }

  if (!res.ok) {
    throw new ApiError(
      String(json.error ?? `Request failed (${res.status})`),
      res.status,
      String(json.code ?? 'HTTP_ERROR'),
      json.details as Record<string, unknown> | undefined
    );
  }

  return json as unknown as T;
}

export async function fetchHealth(): Promise<HealthInfo> {
  return request<HealthInfo>('/api/health', {}, false);
}

export async function mintEvalToken(profile: UserProfile): Promise<{
  token: string;
  tokenType: 'Bearer';
  expiresAt: string;
  user: SessionUser;
}> {
  const result = await request<{
    token: string;
    tokenType: 'Bearer';
    expiresAt: string;
    user: SessionUser;
  }>(
    '/api/eval/token',
    {
      method: 'POST',
      body: JSON.stringify(profile),
    },
    false
  );
  setAuthToken(result.token);
  return result;
}

export async function fetchDatasetStatus(): Promise<DatasetStatus> {
  return request<DatasetStatus>('/api/dataset/status', {}, false);
}

export async function fetchFlaggedRecords(): Promise<{
  restaurants: Array<{ id: string; name: string; flags: SecurityFlag[] }>;
  dishes: Array<{ id: string; name: string; restaurantId: string; flags: SecurityFlag[] }>;
}> {
  return request('/api/dataset/flagged', {}, false);
}

export async function fetchDatasetIntents(): Promise<{ intents: DatasetIntent[] }> {
  return request('/api/dataset/intents', {}, false);
}

export async function uploadDatasetFiles(files: File[], replace = true): Promise<{
  ok: boolean;
  summary: {
    importedRestaurants: number;
    importedDishes: number;
    skippedDishes: number;
    importedIntents: number;
    flaggedRecords: number;
    processedFiles: Array<{ filename: string; rowCount: number; notes: string }>;
    warnings: string[];
  };
  status: DatasetStatus;
}> {
  const formData = new FormData();
  for (const file of files) {
    formData.append('files', file);
  }
  formData.append('replace', replace ? 'true' : 'false');
  return request('/api/dataset/upload', { method: 'POST', body: formData }, false);
}

export async function clearDatasetApi(): Promise<{ ok: boolean; status: DatasetStatus }> {
  return request('/api/dataset', { method: 'DELETE' }, false);
}

export async function fetchRestaurants(params: {
  query?: string;
  city?: string;
  cuisine?: string;
  maxBudget?: number;
  diet?: DietType;
  openOnly?: boolean;
}): Promise<{
  restaurants: RestaurantItem[];
  totalMatches: number;
  datasetEmpty: boolean;
}> {
  const qs = new URLSearchParams();
  if (params.query) qs.set('query', params.query);
  if (params.city) qs.set('city', params.city);
  if (params.cuisine) qs.set('cuisine', params.cuisine);
  if (params.maxBudget !== undefined && Number.isFinite(params.maxBudget)) {
    qs.set('max_budget', String(params.maxBudget));
  }
  if (params.diet) qs.set('diet', params.diet);
  if (params.openOnly) qs.set('open_only', 'true');
  return request(`/api/restaurants?${qs.toString()}`);
}

export async function fetchRestaurantMenu(restaurantId: string): Promise<RestaurantMenuResponse> {
  return request(`/api/restaurants/${encodeURIComponent(restaurantId)}/menu`);
}

export async function fetchCart(): Promise<CartSummary> {
  return request('/api/cart');
}

export async function addCartItem(restaurantId: string, dishId: string, quantity = 1): Promise<CartSummary> {
  return request('/api/cart/items', {
    method: 'POST',
    body: JSON.stringify({ restaurantId, dishId, quantity }),
  });
}

export async function updateCartQuantity(dishId: string, quantity: number): Promise<CartSummary> {
  return request(`/api/cart/items/${encodeURIComponent(dishId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ quantity }),
  });
}

export async function clearCartApi(): Promise<CartSummary> {
  return request('/api/cart', { method: 'DELETE' });
}

export async function previewOrderApi(): Promise<OrderPreviewResult> {
  return request('/api/orders/preview', { method: 'POST' });
}

export async function placeOrderApi(input: {
  confirmationId: string;
  confirmed: boolean;
  reconfirmed?: boolean;
}): Promise<OrderRecord> {
  return request('/api/orders', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function fetchOrders(): Promise<{ orders: OrderRecord[] }> {
  return request('/api/orders');
}

export async function advanceOrderApi(orderId: string): Promise<OrderRecord> {
  return request(`/api/orders/${encodeURIComponent(orderId)}/advance`, { method: 'POST' });
}

export async function cancelOrderApi(orderId: string, reason?: string): Promise<OrderRecord> {
  return request(`/api/orders/${encodeURIComponent(orderId)}/cancel`, {
    method: 'POST',
    body: JSON.stringify({ reason: reason || 'Cancelled by user' }),
  });
}

export async function fetchChatHistory(): Promise<{ messages: ChatMessage[] }> {
  return request('/api/chat/history');
}

export async function resetChatApi(): Promise<{ ok: boolean }> {
  return request('/api/chat/reset', { method: 'POST' });
}

export async function fetchMcpInfo(): Promise<{
  endpoint: string;
  transport: string;
  auth: string;
  tools: McpToolInfo[];
}> {
  return request('/api/mcp/info', {}, false);
}

export async function callMcpToolDirect(
  toolName: string,
  args: Record<string, unknown>,
  tokenOverride?: string
): Promise<{ status: number; body: Record<string, unknown> }> {
  const token = tokenOverride || inMemoryToken;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetch('/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: {
        name: toolName,
        arguments: args,
      },
    }),
  });

  const text = await res.text();
  // Streamable HTTP may return SSE (`data: {...}`) or direct JSON
  let parsed: Record<string, unknown> = {};
  const trimmed = text.trim();
  if (trimmed.startsWith('event:') || trimmed.includes('\ndata:')) {
    const dataLines = trimmed
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    const last = dataLines[dataLines.length - 1];
    if (last) {
      try {
        parsed = JSON.parse(last) as Record<string, unknown>;
      } catch {
        parsed = { raw: text };
      }
    }
  } else {
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      parsed = { raw: text };
    }
  }

  return { status: res.status, body: parsed };
}

export interface StreamHandlers {
  onToolStart: (name: string, args: Record<string, unknown>) => void;
  onToolResult: (payload: {
    name: string;
    ok: boolean;
    durationMs?: number;
    summary?: string;
    error?: string;
  }) => void;
  onTextDelta: (text: string) => void;
  onCartUpdate: (cart: CartSummary) => void;
  onPreviewCard: (preview: OrderPreviewResult) => void;
  onOrderPlaced: (order: OrderRecord) => void;
  onDone: () => void;
  onError: (message: string) => void;
}

export async function sendChatMessageStream(
  message: string,
  handlers: StreamHandlers,
  options: { explicitConfirmation?: boolean; explicitReconfirmation?: boolean } = {}
): Promise<void> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  };
  if (inMemoryToken) {
    headers.Authorization = `Bearer ${inMemoryToken}`;
  }

  const res = await fetch('/api/chat', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      message,
      explicitConfirmation: options.explicitConfirmation,
      explicitReconfirmation: options.explicitReconfirmation,
    }),
  });

  if (!res.ok || !res.body) {
    const errText = await res.text();
    let msg = `Chat request failed (${res.status})`;
    try {
      const parsed = JSON.parse(errText) as { error?: string };
      if (parsed.error) msg = parsed.error;
    } catch {
      // ignore
    }
    handlers.onError(msg);
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const processBlock = (block: string) => {
    const lines = block.split('\n');
    let eventName = 'message';
    const dataParts: string[] = [];
    for (const line of lines) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataParts.push(line.slice(5).trim());
      }
    }
    if (dataParts.length === 0) return;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(dataParts.join('\n')) as Record<string, unknown>;
    } catch {
      return;
    }

    switch (eventName) {
      case 'tool_start':
        handlers.onToolStart(String(payload.name), (payload.args as Record<string, unknown>) ?? {});
        break;
      case 'tool_result':
        handlers.onToolResult({
          name: String(payload.name),
          ok: Boolean(payload.ok),
          durationMs: typeof payload.durationMs === 'number' ? payload.durationMs : undefined,
          summary: payload.summary ? String(payload.summary) : undefined,
          error: payload.error ? String(payload.error) : undefined,
        });
        break;
      case 'text_delta':
        handlers.onTextDelta(String(payload.text ?? ''));
        break;
      case 'cart_update':
        handlers.onCartUpdate(payload.cart as CartSummary);
        break;
      case 'preview_card':
        handlers.onPreviewCard(payload.preview as OrderPreviewResult);
        break;
      case 'order_placed':
        handlers.onOrderPlaced(payload.order as OrderRecord);
        break;
      case 'error':
        handlers.onError(String(payload.error ?? 'Unknown error'));
        break;
      case 'done':
        handlers.onDone();
        break;
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const chunk = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 2);
      if (chunk) processBlock(chunk);
    }
  }
  if (buffer.trim()) {
    processBlock(buffer.trim());
  }
}
