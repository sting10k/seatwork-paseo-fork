import { isAbsolute } from "node:path";
import pLimit from "p-limit";
import type { Logger } from "pino";
import type { ProviderOptions } from "@getpaseo/protocol/agent-types";
import type {
  ACPProbeFailureCode,
  ProviderAcpProbeRequestMessage,
  ProviderAcpProbeResponseMessage,
} from "@getpaseo/protocol/messages";
import { findExecutableWithoutProbing } from "../../executable-resolution/executable-resolution.js";
import type { ProviderRefreshContext } from "./agent-sdk-types.js";
import { checkACPSessionOptions } from "./providers/acp-session-options.js";
import { GenericACPAgentClient } from "./providers/generic-acp-agent.js";

type ACPProbeAnswer = Omit<ProviderAcpProbeResponseMessage["payload"], "requestId">;
type ACPProbeInput = Omit<ProviderAcpProbeRequestMessage, "type" | "requestId">;

function failure(code: ACPProbeFailureCode, error: unknown): ACPProbeAnswer {
  const message = error instanceof Error ? error.message : String(error);
  return { models: [], modes: [], defaultModeId: null, code, error: message };
}

/**
 * acp.declaredModes: one listing of an ACP program on a plugin's request, whatever any provider
 * declares: the program started once, one probe session opened and closed as the ACP client's own
 * catalogue opens it, no prompt sent, nothing kept. One probe runs at a time; a later call waits
 * its turn. Once `stopped` aborts, a running probe ends its program and a later one starts nothing.
 */
export class ACPProgramProbe {
  private readonly queue = pLimit(1);

  constructor(
    private readonly options: { logger: Logger; timeoutMs: () => number; stopped: AbortSignal },
  ) {}

  probe(input: ACPProbeInput): Promise<ACPProbeAnswer> {
    return this.queue(() => this.run(input).catch((error: unknown) => failure("failed", error)));
  }

  private async run(input: ACPProbeInput): Promise<ACPProbeAnswer> {
    if (this.options.stopped.aborted) return failure("failed", this.options.stopped.reason);
    const [program, ...args] = input.command;
    if (!program) return failure("invalid_input", "The command names no program");
    if (input.cwd !== undefined && !isAbsolute(input.cwd)) {
      return failure("invalid_input", `The folder is not an absolute path: ${input.cwd}`);
    }
    let providerOptions: ProviderOptions | undefined;
    try {
      providerOptions = checkACPSessionOptions("probe", input.options);
    } catch (error) {
      return failure("invalid_input", error);
    }
    // Found as the spawn finds it, without the client's availability check, which runs it with --version.
    const found = await findExecutableWithoutProbing(program, {
      path: input.env?.PATH,
      cwd: process.cwd(),
    });
    if (found === null) {
      return failure("program_not_found", `The ACP program was not found: ${program}`);
    }
    const client = new GenericACPAgentClient({
      logger: this.options.logger,
      command: [program, ...args],
      env: input.env,
      label: "ACP probe",
    });
    const timeoutMs = this.options.timeoutMs();
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`The ACP program did not answer within ${timeoutMs}ms`)),
      timeoutMs,
    );
    const context: ProviderRefreshContext = {
      signal: AbortSignal.any([controller.signal, this.options.stopped]),
      runActivity: (_name, operation) => operation(),
    };
    try {
      const catalog = await client.readCatalog(
        input.cwd === undefined
          ? { scope: "global", force: true, providerOptions }
          : { scope: "workspace", cwd: input.cwd, force: true, providerOptions },
        context,
      );
      return {
        models: catalog.models,
        modes: catalog.modes,
        defaultModeId: catalog.currentModeId,
        code: null,
        error: null,
      };
    } catch (error) {
      if (controller.signal.aborted) return failure("timed_out", controller.signal.reason);
      return failure("failed", error);
    } finally {
      clearTimeout(timer);
    }
  }
}
