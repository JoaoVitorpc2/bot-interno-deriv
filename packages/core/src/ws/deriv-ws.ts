
import { getPublicWsUrl } from '../config/urls';

type MessageHandler = (data: Record<string, unknown>) => void;
type ConnectionStateHandler = (connected: boolean) => void;
type ReconnectExhaustedHandler = () => void;

interface PendingRequest {
  resolve: (data: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  generation: number;
  timeout: ReturnType<typeof setTimeout>;
}

interface SharedSubscription {
  key: string;
  payload: Record<string, unknown>;
  handlers: Set<MessageHandler>;
  subscriptionId: string | null;
  generation: number;
  lastResponse: Record<string, unknown> | null;
  opening: Promise<void> | null;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const CONNECT_TIMEOUT_MS = 15_000;
const MAX_RECONNECT_DELAY_MS = 30_000;

export class DerivApiError extends Error {
  readonly code: string;
  readonly msgType: string | undefined;

  constructor(code: string, message: string, msgType?: string) {
    super(message);
    this.name = 'DerivApiError';
    this.code = code;
    this.msgType = msgType;
  }
}

export function isDerivApiError(value: unknown): value is DerivApiError {
  return value instanceof DerivApiError;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === 'string' ? value : undefined;
}

function toDerivApiError(data: Record<string, unknown>): DerivApiError {
  const detail = isRecord(data.error) ? data.error : {};
  return new DerivApiError(
    readString(detail, 'code') ?? '',
    readString(detail, 'message') ?? 'Deriv API request failed',
    readString(data, 'msg_type')
  );
}

function stableSerialize(value: unknown): string {
  if (Array.isArray(value)) {
    return '[' + value.map(stableSerialize).join(',') + ']';
  }
  if (isRecord(value)) {
    const entries = Object.keys(value)
      .filter((key) => key !== 'req_id' && key !== 'subscribe')
      .sort()
      .map((key) => JSON.stringify(key) + ':' + stableSerialize(value[key]));
    return '{' + entries.join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}

function invokeHandler(handler: MessageHandler, data: Record<string, unknown>): void {
  try {
    handler(data);
  } catch (error) {
    console.error('[DerivWS] message handler failed', error);
  }
}

/**
 * Owns one Deriv socket. Identical subscription payloads share one server-side
 * stream; consumers release only their own handlers. All requests have a
 * timeout, and authenticated reconnects can obtain a fresh one-time OTP URL.
 */
export class DerivWS {
  private ws: WebSocket | null = null;
  private reqIdCounter = 0;
  private socketGeneration = 0;
  private pendingRequests = new Map<number, PendingRequest>();
  private subscriptions = new Map<string, SharedSubscription>();
  private subscriptionHandlers = new Map<string, SharedSubscription>();
  private globalHandlers: MessageHandler[] = [];
  private connectionStateHandlers: ConnectionStateHandler[] = [];
  private reconnectExhaustedHandlers: ReconnectExhaustedHandler[] = [];
  private reconnectAttempts = 0;
  private reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
  private pingInterval: ReturnType<typeof setInterval> | null = null;
  private url: string;
  private connectPromise: Promise<void> | null = null;
  private intentionallyDisconnected = false;
  private reconnectUrlProvider: (() => Promise<string>) | null = null;
  private requestTimeoutMs: number;

  constructor(url?: string, options?: { requestTimeoutMs?: number }) {
    this.url = url ?? getPublicWsUrl();
    this.requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  onConnectionStateChange(handler: ConnectionStateHandler): () => void {
    this.connectionStateHandlers.push(handler);
    return () => {
      this.connectionStateHandlers = this.connectionStateHandlers.filter((item) => item !== handler);
    };
  }

  onReconnectExhausted(handler: ReconnectExhaustedHandler): () => void {
    this.reconnectExhaustedHandlers.push(handler);
    return () => {
      this.reconnectExhaustedHandlers = this.reconnectExhaustedHandlers.filter((item) => item !== handler);
    };
  }

  private notifyConnectionState(connected: boolean): void {
    for (const handler of [...this.connectionStateHandlers]) {
      try {
        handler(connected);
      } catch (error) {
        console.error('[DerivWS] connection-state handler failed', error);
      }
    }
  }

  setReconnectUrlProvider(provider: (() => Promise<string>) | null): void {
    this.reconnectUrlProvider = provider;
  }

  updateUrl(url: string): void {
    this.url = url;
  }

  connect(): Promise<void> {
    if (this.ws?.readyState === WebSocket.OPEN) return Promise.resolve();
    if (this.connectPromise) return this.connectPromise;

    this.intentionallyDisconnected = false;

    let socket: WebSocket;
    try {
      socket = new WebSocket(this.url);
    } catch (error) {
      const failure = error instanceof Error ? error : new Error('WebSocket construction failed');
      this.scheduleReconnect();
      return Promise.reject(failure);
    }

    const generation = ++this.socketGeneration;
    this.ws = socket;

    let settled = false;
    let connectTimer: ReturnType<typeof setTimeout>;

    const basePromise = new Promise<void>((resolve, reject) => {
      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        if (error) reject(error);
        else resolve();
      };

      connectTimer = setTimeout(() => {
        settle(new Error('WebSocket connection timed out'));
        try {
          socket.close();
        } catch {
          // onclose owns cleanup and retry scheduling.
        }
      }, CONNECT_TIMEOUT_MS);

      socket.onopen = () => {
        if (this.ws !== socket) return;
        this.reconnectAttempts = 0;
        this.startPing(socket);
        this.notifyConnectionState(true);
        this.restoreSubscriptions(generation);
        settle();
      };

      socket.onmessage = (event) => {
        if (this.ws !== socket) return;
        try {
          const data: unknown = JSON.parse(String(event.data));
          if (isRecord(data)) this.handleMessage(data);
        } catch (error) {
          console.warn('[DerivWS] ignored malformed WebSocket frame', error);
        }
      };

      socket.onerror = () => {
        settle(new Error('WebSocket connection error'));
        try {
          socket.close();
        } catch {
          // Some implementations close automatically after error.
        }
      };

      socket.onclose = () => {
        clearTimeout(connectTimer);
        settle(new Error('WebSocket closed before opening'));
        if (this.ws !== socket) return;

        this.ws = null;
        this.stopPing();
        this.rejectPendingForGeneration(generation, new Error('WebSocket disconnected before response'));
        this.clearSubscriptionIdsForGeneration(generation);
        this.notifyConnectionState(false);

        if (!this.intentionallyDisconnected) this.scheduleReconnect();
      };
    });

    const wrappedPromise = basePromise.finally(() => {
      if (this.connectPromise === wrappedPromise) this.connectPromise = null;
    });
    this.connectPromise = wrappedPromise;
    return wrappedPromise;
  }

  send<T = Record<string, unknown>>(
    payload: Record<string, unknown>,
    timeoutMs: number = this.requestTimeoutMs
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const socket = this.ws;
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        reject(new Error('WebSocket is not connected'));
        return;
      }

      const reqId = ++this.reqIdCounter;
      const generation = this.socketGeneration;
      const timeout = setTimeout(() => {
        const pending = this.pendingRequests.get(reqId);
        if (!pending) return;
        this.pendingRequests.delete(reqId);
        pending.reject(new Error('WebSocket request timed out (req_id ' + reqId + ')'));
      }, timeoutMs);

      this.pendingRequests.set(reqId, {
        resolve: resolve as (data: Record<string, unknown>) => void,
        reject,
        generation,
        timeout,
      });

      try {
        socket.send(JSON.stringify({ ...payload, req_id: reqId }));
      } catch (error) {
        clearTimeout(timeout);
        this.pendingRequests.delete(reqId);
        reject(error instanceof Error ? error : new Error('WebSocket send failed'));
      }
    });
  }

  async subscribe(
    payload: Record<string, unknown>,
    handler: MessageHandler
  ): Promise<{ subscriptionId: string | null; unsubscribe: () => Promise<void> }> {
    if (!this.isConnected) throw new Error('WebSocket is not connected');

    const cleanPayload = { ...payload };
    delete cleanPayload.req_id;
    delete cleanPayload.subscribe;
    const key = stableSerialize(cleanPayload);

    let entry = this.subscriptions.get(key);
    if (entry) {
      entry.handlers.add(handler);
      try {
        if (entry.opening) await entry.opening;
        else if (!entry.subscriptionId) await this.openSubscription(entry, this.socketGeneration);
        else if (entry.lastResponse) invokeHandler(handler, entry.lastResponse);
      } catch (error) {
        entry.handlers.delete(handler);
        throw error;
      }
      return this.createSubscriptionHandle(entry, handler);
    }

    entry = {
      key,
      payload: cleanPayload,
      handlers: new Set([handler]),
      subscriptionId: null,
      generation: this.socketGeneration,
      lastResponse: null,
      opening: null,
    };
    this.subscriptions.set(key, entry);

    try {
      await this.openSubscription(entry, this.socketGeneration);
    } catch (error) {
      if (this.subscriptions.get(key) === entry) this.subscriptions.delete(key);
      throw error;
    }

    return this.createSubscriptionHandle(entry, handler);
  }

  private openSubscription(entry: SharedSubscription, generation: number): Promise<void> {
    if (entry.opening) return entry.opening;
    if (entry.handlers.size === 0 || !this.isConnected) {
      return Promise.reject(new Error('No active consumers or WebSocket disconnected'));
    }

    entry.generation = generation;
    const request = this.send({ ...entry.payload, subscribe: 1 });

    const opening = request
      .then((data) => {
        if (entry.generation !== generation || generation !== this.socketGeneration) return;

        const subscriptionId = this.extractSubscriptionId(data);
        if (!subscriptionId) {
          throw new Error('Subscription response did not include a subscription ID');
        }

        entry.subscriptionId = subscriptionId;
        entry.lastResponse = data;
        this.subscriptionHandlers.set(subscriptionId, entry);

        for (const currentHandler of [...entry.handlers]) {
          invokeHandler(currentHandler, data);
        }
      })
      .catch((error) => {
        if (entry.generation === generation && this.subscriptions.get(entry.key) === entry) {
          this.subscriptions.delete(entry.key);
        }
        throw error;
      })
      .finally(() => {
        if (entry.generation === generation) entry.opening = null;
      });

    entry.opening = opening;
    return opening;
  }

  private createSubscriptionHandle(
    entry: SharedSubscription,
    handler: MessageHandler
  ): { subscriptionId: string | null; unsubscribe: () => Promise<void> } {
    let released = false;
    return {
      subscriptionId: entry.subscriptionId,
      unsubscribe: async () => {
        if (released) return;
        released = true;
        entry.handlers.delete(handler);
        if (entry.handlers.size > 0) return;

        if (entry.opening) await entry.opening.catch(() => undefined);
        if (entry.handlers.size > 0) return;
        await this.forgetEntry(entry);
      },
    };
  }

  private async forgetEntry(entry: SharedSubscription): Promise<void> {
    if (this.subscriptions.get(entry.key) === entry) {
      this.subscriptions.delete(entry.key);
    }

    const id = entry.subscriptionId;
    const generation = entry.generation;
    entry.subscriptionId = null;
    entry.lastResponse = null;

    if (!id || generation !== this.socketGeneration || !this.isConnected) return;
    this.subscriptionHandlers.delete(id);
    await this.send({ forget: id }).then(
      () => undefined,
      () => undefined
    );
  }

  onMessage(handler: MessageHandler): () => void {
    this.globalHandlers.push(handler);
    return () => {
      this.globalHandlers = this.globalHandlers.filter((item) => item !== handler);
    };
  }

  disconnect(): void {
    this.intentionallyDisconnected = true;
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
    this.stopPing();

    const socket = this.ws;
    this.ws = null;
    this.connectPromise = null;
    this.rejectAllPending(new Error('WebSocket disconnected'));
    this.subscriptions.clear();
    this.subscriptionHandlers.clear();
    this.notifyConnectionState(false);

    if (socket && socket.readyState < WebSocket.CLOSING) {
      try {
        socket.close();
      } catch {
        // Local state is already cleared; intentional close never reconnects.
      }
    }
  }

  get isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  private handleMessage(data: Record<string, unknown>): void {
    for (const handler of [...this.globalHandlers]) {
      invokeHandler(handler, data);
    }

    const reqId = typeof data.req_id === 'number' ? data.req_id : undefined;

    if (data.error) {
      if (reqId !== undefined) {
        const pending = this.pendingRequests.get(reqId);
        if (pending) {
          clearTimeout(pending.timeout);
          this.pendingRequests.delete(reqId);
          pending.reject(toDerivApiError(data));
        }
      }
      return;
    }

    const subscriptionId = this.extractSubscriptionId(data);
    if (subscriptionId) {
      const subscription = this.subscriptionHandlers.get(subscriptionId);
      if (subscription) {
        subscription.lastResponse = data;
        for (const handler of [...subscription.handlers]) {
          invokeHandler(handler, data);
        }
      }
    }

    if (reqId !== undefined) {
      const pending = this.pendingRequests.get(reqId);
      if (pending) {
        clearTimeout(pending.timeout);
        this.pendingRequests.delete(reqId);
        pending.resolve(data);
      }
    }
  }

  private extractSubscriptionId(data: Record<string, unknown>): string | null {
    if (isRecord(data.subscription) && typeof data.subscription.id === 'string') {
      return data.subscription.id;
    }
    if (isRecord(data.tick) && typeof data.tick.id === 'string') {
      return data.tick.id;
    }
    if (isRecord(data.ohlc) && typeof data.ohlc.id === 'string') {
      return data.ohlc.id;
    }
    return null;
  }

  private restoreSubscriptions(generation: number): void {
    for (const entry of this.subscriptions.values()) {
      if (entry.handlers.size === 0) continue;
      entry.subscriptionId = null;
      entry.lastResponse = null;
      entry.generation = -generation;
      entry.opening = null;
      const opening = this.openSubscription(entry, generation);
      opening.catch((error) => {
        console.warn('[DerivWS] subscription restore failed', error);
      });
    }
  }

  private rejectPendingForGeneration(generation: number, error: Error): void {
    for (const [reqId, pending] of [...this.pendingRequests]) {
      if (pending.generation !== generation) continue;
      clearTimeout(pending.timeout);
      this.pendingRequests.delete(reqId);
      pending.reject(error);
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [reqId, pending] of [...this.pendingRequests]) {
      clearTimeout(pending.timeout);
      this.pendingRequests.delete(reqId);
      pending.reject(error);
    }
  }

  private clearSubscriptionIdsForGeneration(generation: number): void {
    this.subscriptionHandlers.clear();
    for (const entry of this.subscriptions.values()) {
      if (entry.generation !== generation) continue;
      // Change the generation before the old pending request rejects, so its
      // catch handler cannot delete the subscription that must be restored.
      entry.generation = -generation;
      entry.subscriptionId = null;
      entry.lastResponse = null;
      entry.opening = null;
    }
  }

  private startPing(socket: WebSocket): void {
    this.stopPing();
    this.pingInterval = setInterval(() => {
      if (this.ws !== socket || socket.readyState !== WebSocket.OPEN) return;
      try {
        socket.send(JSON.stringify({ ping: 1 }));
      } catch {
        try {
          socket.close();
        } catch {
          // onclose owns recovery.
        }
      }
    }, 30_000);
  }

  private stopPing(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.intentionallyDisconnected || this.reconnectTimeout) return;

    this.reconnectAttempts += 1;
    const exponent = Math.min(this.reconnectAttempts - 1, 5);
    const baseDelay = Math.min(1000 * Math.pow(2, exponent), MAX_RECONNECT_DELAY_MS);
    const delay = Math.round(baseDelay * (0.8 + Math.random() * 0.4));

    this.reconnectTimeout = setTimeout(async () => {
      this.reconnectTimeout = null;
      if (this.intentionallyDisconnected) return;

      try {
        if (this.reconnectUrlProvider) {
          const freshUrl = await this.reconnectUrlProvider();
          if (freshUrl) this.updateUrl(freshUrl);
        }
        await this.connect();
      } catch {
        this.scheduleReconnect();
      }
    }, delay);
  }
}
