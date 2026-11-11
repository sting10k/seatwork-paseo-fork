import { z } from "zod";

/** When a plugin's message reaches an agent; see PaseoAgentHandle.deliver. */
export const AgentDeliveryWhenSchema = z.enum(["idle", "now"]);

/** Why the daemon refused a delivery; null in a response that was not refused for one of these. */
export const AgentDeliveryRefusalSchema = z.enum([
  "agent_not_found",
  "agent_archived",
  "agent_internal",
  "queue_full",
  "text_too_long",
]);

export type AgentDeliveryRefusal = z.infer<typeof AgentDeliveryRefusalSchema>;

export const AgentDeliveryEnqueueRequestSchema = z.object({
  type: z.literal("agent.delivery.enqueue.request"),
  requestId: z.string(),
  agentId: z.string(),
  text: z.string(),
  when: AgentDeliveryWhenSchema,
  messageId: z.string().min(1).optional(),
});

export const AgentDeliveryEnqueueResponseSchema = z.object({
  type: z.literal("agent.delivery.enqueue.response"),
  // A refused delivery has no messageId or status, and names the refusal in code and error.
  payload: z.object({
    requestId: z.string(),
    messageId: z.string().nullable(),
    status: z.enum(["dispatched", "queued"]).nullable(),
    code: AgentDeliveryRefusalSchema.nullable(),
    error: z.string().nullable(),
  }),
});
