import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { writeJsonFileAtomic } from "../../atomic-file.js";

const waitingSchema = z.object({
  id: z.string().min(1),
  agentId: z.string().min(1),
  pluginId: z.string().min(1),
  text: z.string(),
  queuedAt: z.string(),
});

const dispatchedSchema = z.object({
  id: z.string().min(1),
  agentId: z.string().min(1),
  pluginId: z.string().min(1),
  dispatchedAt: z.string(),
});

const recordSchema = z.union([waitingSchema, dispatchedSchema]);

/** A plugin message waiting in the daemon for its agent's turn. */
export type QueuedPluginDelivery = z.infer<typeof waitingSchema>;

/** The id of a plugin message a turn already carried, kept so a repeat of it starts no turn. */
export type DispatchedPluginDelivery = z.infer<typeof dispatchedSchema>;

export type PluginDeliveryRecord = z.infer<typeof recordSchema>;

export interface PluginDeliveryStore {
  list(): Promise<PluginDeliveryRecord[]>;
  /** Replaces the whole file; callers serialize their writes. */
  save(records: readonly PluginDeliveryRecord[]): Promise<void>;
}

/** Keeps the queue and the dispatched ids in `$PASEO_HOME/plugin-deliveries.json`, so they outlive a daemon restart. */
export function createJsonPluginDeliveryStore(paseoHome: string): PluginDeliveryStore {
  const file = join(paseoHome, "plugin-deliveries.json");
  return {
    async list() {
      try {
        return z.array(recordSchema).parse(JSON.parse(await readFile(file, "utf8")));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return [];
      }
    },
    save: (records) => writeJsonFileAtomic(file, records),
  };
}
