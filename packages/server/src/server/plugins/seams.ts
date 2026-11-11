// Fork seams this daemon build carries beyond upstream Paseo, read by plugins as
// `server.seams`. Plugins check an id, never a version: no semver range can
// tell a fork build from the upstream release it is based on. See SEATWORK.md.
export const PLUGIN_SEAMS: readonly string[] = [
  "S2", // agents.ref(id).reload({ systemPrompt })
  "S4", // server.paseo at contribute; agent update and delete, projects.remove, providers.listUsageReports
];
