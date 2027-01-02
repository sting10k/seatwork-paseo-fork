import { observationResource, type Own } from "../connection/index.js";
import type { DaemonClientCore } from "../daemon-client-core.js";

/** The longest delay a timer keeps; a longer one fires at once. */
const MAX_TIMEOUT_MS = 2_147_483_647;

export interface PaseoPluginInvokeOptions {
  /**
   * How long to wait for the answer, above 0 and up to 2,147,483,647 ms. The host has a deadline of
   * its own for a plugin's answer, which a longer wait does not extend.
   */
  timeoutMs?: number;
  /** Stops waiting for the answer. */
  signal?: AbortSignal;
}

export interface PaseoPluginObserver {
  /**
   * The handler accepted. Called again after a lost connection is restored: the handler then started
   * anew, and events pushed in between are missed.
   */
  opened?(): void;
  /** One pushed event: JSON, or a `Uint8Array` when the handler pushed bytes. */
  event(event: unknown): void;
  /**
   * It ended without this side asking. Called at most once and last. Either the far side ended it:
   * the handler finished (no `error`), failed or refused, or its plugin stopped. Or an opening
   * failed, the first or one after a lost connection: the host is too old, or did not answer within
   * the client's request deadline, which also drops the connection, so that this API's other
   * subscriptions open again. Ending it here, by `release()`, the signal or disposing the API, calls
   * nothing, and a lost connection is not an end.
   */
  closed?(error?: Error): void;
}

export interface PaseoPluginSubscription {
  /** Resolves when the handler first accepts; rejects when it ends before that, on either side. */
  readonly ready: Promise<void>;
  /** Settles once it has ended, on either side, and its teardown has finished. Never rejects. */
  readonly closed: Promise<void>;
  /** Ends it. No observer callback runs after this call. */
  release(): Promise<void>;
}

/**
 * Calls RPC and subscription handlers that a plugin on this host contributes with `server.handle`.
 * Inputs, outputs and events are not checked against the plugin's contract here: parse what arrives.
 * Each is JSON, and an `invoke` input, an output or an event may be a whole `Uint8Array` instead. The
 * input of `observe` is JSON only.
 */
export interface PaseoPluginActions {
  /**
   * Calls an RPC handler. A timeout, an abort or a lost connection ends only this side's wait: the
   * handler may have run, or may still run. As the API's other requests, it still works after
   * `dispose()` while the connection is open.
   */
  invoke(
    pluginId: string,
    method: string,
    input: unknown,
    options?: PaseoPluginInvokeOptions,
  ): Promise<unknown>;
  /**
   * Opens a subscription handler and keeps it open across lost connections until either side ends it.
   * Throws when `input` is bytes or the API is disposed.
   */
  observe(
    pluginId: string,
    method: string,
    input: unknown,
    observer: PaseoPluginObserver,
    options?: { signal?: AbortSignal },
  ): PaseoPluginSubscription;
}

/** @package */
export function createPluginActions(client: DaemonClientCore, own: Own): PaseoPluginActions {
  return {
    invoke: async (pluginId, method, input, options) => {
      assertTimeout(options?.timeoutMs);
      return client.invokePluginRpc(pluginId, method, input, {
        timeout: options?.timeoutMs,
        signal: options?.signal,
      });
    },
    observe: (pluginId, method, input, observer, options) => {
      assertJsonInput(input);
      const subscription = own(() =>
        observationResource(client.observePluginRpc(pluginId, method, input, options)),
      );
      // Releasing first detaches this observer, so nothing follows `closed`, even if it throws.
      const end = (reason?: Error) => {
        void subscription.release().catch(() => undefined);
        observer.closed?.(reason);
      };
      // An already aborted signal released it, and a released subscription takes no observer.
      if (!options?.signal?.aborted) {
        subscription.subscribe({
          snapshot: () => observer.opened?.(),
          update: (message) => {
            if (message.type === "plugin.rpc.event") observer.event(message.payload.event);
            else if (message.type === "plugin.rpc.closed") {
              const { error } = message.payload;
              end(error === undefined ? undefined : new Error(error));
            }
          },
          binary: (payload) => observer.event(payload),
          error: (error) => end(error instanceof Error ? error : new Error(String(error))),
        });
      }
      const ready = subscription.ready.then(() => undefined);
      void ready.catch(() => undefined);
      return { ready, closed: subscription.closed, release: () => subscription.release() };
    },
  };
}

/** The request that opens a subscription has no binary form: bytes would arrive as an object, unnoticed. */
function assertJsonInput(input: unknown): void {
  if (!(input instanceof ArrayBuffer) && !ArrayBuffer.isView(input)) return;
  throw new TypeError(
    "The input of observe is JSON and cannot be bytes: encode them into the input, or send them with invoke",
  );
}

/** A zero, negative or NaN delay would leave the wait without a timer, and a longer one would end it at once. */
function assertTimeout(timeoutMs: number | undefined): void {
  if (timeoutMs === undefined || (timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS)) return;
  throw new RangeError(`timeoutMs must be above 0 and at most ${MAX_TIMEOUT_MS}, got ${timeoutMs}`);
}
