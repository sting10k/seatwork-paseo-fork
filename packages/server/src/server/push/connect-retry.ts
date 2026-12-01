/** Seatwork fork: a push request whose connection failed is sent again, since nothing of it reached the service. */

const RETRY_DELAYS_MS = [5_000, 15_000] as const;

const CONNECT_CODES = new Set([
  "UND_ERR_CONNECT_TIMEOUT",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

/** Whether a `fetch` threw before its request was written: a connect or its name lookup failed. */
export function failedToConnect(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const cause = error.cause;
  // Node raises this when every address attempt of one connect failed, with the first attempt's code.
  if (cause instanceof AggregateError) return true;
  const code = cause instanceof Error ? (cause as NodeJS.ErrnoException).code : undefined;
  return code !== undefined && CONNECT_CODES.has(code);
}

/** Sends, and sends again after 5 s and then 15 s while the connection fails; any other outcome is final. */
export async function sendUntilConnected(send: () => Promise<Response>): Promise<Response> {
  for (const delay of RETRY_DELAYS_MS) {
    try {
      return await send();
    } catch (error) {
      if (!failedToConnect(error)) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
  return send();
}
