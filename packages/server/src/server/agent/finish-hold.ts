import type { PluginFinishOutcome } from "@getpaseo/plugin/server";
import type { AgentSession } from "./agent-sdk-types.js";

/** The agent fields the hold reads. */
export interface FinishHoldAgent {
  id: string;
  lifecycle: string;
  activeForegroundTurnId: string | null;
  lastError?: string;
  session: Pick<AgentSession, "hasPendingBackgroundWork"> | null;
}

/**
 * Keeps an agent running after its turn ends while work the turn started in the background still
 * runs, so nothing reports it finished early: not the finish notice, the idle lifecycle, idle
 * deliveries or waits. The work's own wake-up turn, its settling, a runtime exit or a person's
 * Stop ends the hold. Each finish is reported once, after the turn end that caused it.
 */
export class FinishHold<Agent extends FinishHoldAgent> {
  /** Agents a person stopped since their last finish. */
  private readonly stops = new Set<string>();
  /** Agents whose turn end the manager is handling and has not yet published. */
  private readonly endingTurns = new Set<string>();
  private readonly deferred = new Map<string, () => void>();

  constructor(private readonly report: (agent: Agent, outcome: PluginFinishOutcome) => void) {}

  /** Whether an agent whose turn just ended stays running. */
  holds(agent: Agent): boolean {
    return !this.stops.has(agent.id) && agent.session?.hasPendingBackgroundWork?.() === true;
  }

  /** Whether the agent is running with no turn of its own, held only by its background work. */
  isHeld(agent: Agent, hasRun: boolean): boolean {
    return agent.lifecycle === "running" && !agent.activeForegroundTurnId && !hasRun;
  }

  /** A person stopped the agent: its next finish releases any hold and is reported stopped. */
  stop(agentId: string): void {
    this.stops.add(agentId);
  }

  /** The Stop's interrupt was refused or failed and the turn runs on: its finish is its own. */
  stopRefused(agentId: string): void {
    this.stops.delete(agentId);
  }

  /** The agent left running for idle or error. */
  finished(agent: Agent): void {
    const outcome = this.outcome(agent);
    if (this.endingTurns.has(agent.id)) {
      this.deferred.set(agent.id, () => this.report(agent, outcome));
      return;
    }
    this.report(agent, outcome);
  }

  turnEnding(agentId: string): void {
    this.endingTurns.add(agentId);
  }

  /** The turn's end is published; the finish it caused follows it. */
  turnEnded(agentId: string): void {
    this.endingTurns.delete(agentId);
    const report = this.deferred.get(agentId);
    this.deferred.delete(agentId);
    report?.();
  }

  forget(agentId: string): void {
    this.stops.delete(agentId);
    this.endingTurns.delete(agentId);
    this.deferred.delete(agentId);
  }

  /** How the agent came to rest; this finish takes the Stop that caused it. */
  private outcome(agent: Agent): PluginFinishOutcome {
    const stopped = this.stops.delete(agent.id);
    if (agent.lifecycle === "error") {
      return { kind: "error", error: { message: agent.lastError ?? "" } };
    }
    return stopped ? { kind: "stopped" } : { kind: "idle" };
  }
}
