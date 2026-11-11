import type { AgentPromptSource } from "../agent-messages/index.js";

/**
 * How a created agent's first prompt names the agent that created it, as the
 * `agent.create.before` hooks settled it: `"full"` (the default) gives its id and title,
 * `"id"` its id alone. The id stays either way: the envelope cannot be parsed without it,
 * and the app finds the sender by it.
 */
export type PromptSourceNaming = "full" | "id";

/** The creator as a created agent's first prompt names it; `resolve` looks its title up. */
export async function namedCreator(
  source: AgentPromptSource | undefined,
  naming: PromptSourceNaming,
  resolve: (source: AgentPromptSource | undefined) => Promise<AgentPromptSource | undefined>,
): Promise<AgentPromptSource | undefined> {
  if (!source || naming === "full") return resolve(source);
  return source.kind === "change-request-update" ? source : { ...source, title: undefined };
}
