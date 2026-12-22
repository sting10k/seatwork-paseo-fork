import { ACPRunningToolsOptionsShape } from "./acp-running-tools.js";
const ACPSessionOptionsSchema = z
  .object({ ...ACPSessionOptionsShape, ...ACPRunningToolsOptionsShape })
  .passthrough();
