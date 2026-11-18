import type { AgentMode } from "./agent-sdk-types.js";
import type { ProviderOverride } from "./provider-launch-config.js";

/**
 * S11: the modes a provider that extends "acp" declares in its config, and the one marked default
 * (the first marked; none when none is). With replacement models too, its catalogue is these and
 * the models, so nothing starts its program to list it; an agent's session still reports its own.
 */
export function declaredACPModes(override: ProviderOverride): {
  modes: AgentMode[];
  defaultModeId: string | null;
} {
  const declared = override.modes ?? [];
  return {
    modes: declared.map(({ id, label, description }) =>
      description === undefined ? { id, label } : { id, label, description },
    ),
    defaultModeId: declared.find((mode) => mode.isDefault === true)?.id ?? null,
  };
}
