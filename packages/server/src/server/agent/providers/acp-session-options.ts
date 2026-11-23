// S10: a custom ACP provider's session options. They put the agent's system prompt in the `_meta`
// of its own session requests. See SEATWORK.md.
import { z } from "zod";
import type { AgentSessionConfig } from "../agent-sdk-types.js";
import type { ProviderOptions } from "@getpaseo/protocol/agent-types";
import { composeSystemPromptParts } from "../system-prompt.js";
import { ACPRunningToolsOptionsShape } from "./acp-running-tools.js";

/** The S10 keys of `ACPProviderOptionsSchema`; a provider that sets none sends what upstream sends. */
export const ACPSessionOptionsShape = {
  systemPromptMeta: z
    .string()
    .regex(/^[^.]+(\.[^.]+)*$/, "a dotted path of non-empty keys")
    .optional(),
};

const ACPSessionOptionsSchema = z
  .object({ ...ACPSessionOptionsShape, ...ACPRunningToolsOptionsShape })
  .passthrough();

type ACPSessionMetaSource = Pick<
  AgentSessionConfig,
  "providerOptions" | "systemPrompt" | "daemonAppendSystemPrompt"
>;

/**
 * Returns an ACP client's session options unchanged, or throws an error that names the provider and
 * each of S10's and S6's options that is not valid, before the validator's own words.
 */
export function checkACPSessionOptions(
  providerId: string,
  options: ProviderOptions | undefined,
): ProviderOptions | undefined {
  const parsed = ACPSessionOptionsSchema.safeParse(options ?? {});
  if (parsed.success) return options;
  const reasons = parsed.error.issues.map(
    (issue) => `option "${String(issue.path[0])}" is not valid: ${issue.message}`,
  );
  throw new Error(`ACP provider "${providerId}": ${reasons.join("; ")}`);
}

/** The `_meta` to spread into the agent's session/new, session/load or session/resume request: none when no option asks for one. */
export function acpSessionMeta(config: ACPSessionMetaSource): { _meta?: Record<string, unknown> } {
  const options = ACPSessionOptionsSchema.parse(config.providerOptions ?? {});
  const prompt = options.systemPromptMeta
    ? composeSystemPromptParts(config.systemPrompt, config.daemonAppendSystemPrompt)
    : undefined;
  return options.systemPromptMeta && prompt !== undefined
    ? { _meta: atPath(options.systemPromptMeta.split("."), prompt) }
    : {};
}

function atPath(keys: string[], value: unknown): Record<string, unknown> {
  return keys.reduceRight<unknown>((inner, key) => ({ [key]: inner }), value) as Record<
    string,
    unknown
  >;
}
