import type { AgentProvider } from "./agent-sdk-types.js";

/** S12: thrown when an in-chat provider switch crosses a provider whose config disallows switching. */
export class ProviderSwitchNotAllowedError extends Error {
  readonly fromProvider: AgentProvider;
  readonly toProvider: AgentProvider;
  readonly blockedProvider: AgentProvider;
  readonly direction: "from" | "to";

  constructor(
    fromProvider: AgentProvider,
    toProvider: AgentProvider,
    blockedProvider: AgentProvider,
    direction: "from" | "to",
  ) {
    super(
      direction === "from"
        ? `Provider '${fromProvider}' does not allow switching providers in chat.`
        : `Cannot switch to provider '${toProvider}' in chat; provider '${toProvider}' does not allow provider switching.`,
    );
    this.name = "ProviderSwitchNotAllowedError";
    this.fromProvider = fromProvider;
    this.toProvider = toProvider;
    this.blockedProvider = blockedProvider;
    this.direction = direction;
  }
}

/** S12: rejects an in-chat switch when either the current or target provider disallows switching. */
export function assertProviderSwitchAllowed(
  fromProvider: AgentProvider,
  toProvider: AgentProvider,
  isSwitchAllowed: (provider: AgentProvider) => boolean,
): void {
  if (fromProvider === toProvider) return;
  if (!isSwitchAllowed(fromProvider)) {
    throw new ProviderSwitchNotAllowedError(fromProvider, toProvider, fromProvider, "from");
  }
  if (!isSwitchAllowed(toProvider)) {
    throw new ProviderSwitchNotAllowedError(fromProvider, toProvider, toProvider, "to");
  }
}
