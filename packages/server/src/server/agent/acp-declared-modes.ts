import type { AgentMode } from "./agent-sdk-types.js";
import type { ProviderOverride } from "./provider-launch-config.js";

/**
 * acp.declaredModes: the modes a provider that extends "acp" declares in its config (an empty list
 * declares none; undefined when it declares nothing), and the one marked default (the first marked,
 * else none). With replacement models too, its catalogue is these and the models, so nothing starts
 * its program to list it; an agent's session still reports its own.
 */
export function declaredACPModes(override: ProviderOverride): {
  modes: AgentMode[] | undefined;
  defaultModeId: string | null;
} {
  const declared = override.modes;
  if (declared === undefined) return { modes: undefined, defaultModeId: null };
  return {
    modes: declared.map(({ id, label, description }) =>
      description === undefined ? { id, label } : { id, label, description },
    ),
    defaultModeId: declared.find((mode) => mode.isDefault === true)?.id ?? null,
  };
}
