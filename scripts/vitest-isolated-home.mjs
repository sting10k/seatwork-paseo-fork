// Gives each test file a throwaway home before its modules load, so no test reaches the user's.
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll } from "vitest";

// Real-provider and local-resource runs need the user's logins.
if (process.env.PASEO_REAL_E2E !== "1" && process.env.PASEO_LOCAL_E2E !== "1") {
  const home = mkdtempSync(path.join(tmpdir(), "paseo-test-home-"));
  // Windows keeps a file a store still holds open, so what cannot go stays in the temp folder.
  afterAll(() =>
    rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch((error) => {
      if (process.platform !== "win32") throw error;
    }),
  );
  // os.homedir() reads HOME on POSIX and USERPROFILE on Windows.
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  // Each falls back to a folder under the home above, as it does in a shell that never set it.
  for (const name of [
    "PASEO_HOME",
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "PI_CODING_AGENT_DIR",
    "PI_CONFIG_DIR",
    "ANTIGRAVITY_HOME",
    "KIMI_CODE_HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_CACHE_HOME",
  ]) {
    delete process.env[name];
  }
  // These have no fallback in the code, and the CLIs keep their files there on Windows.
  if (process.platform === "win32") {
    process.env.APPDATA = path.join(home, "AppData", "Roaming");
    process.env.LOCALAPPDATA = path.join(home, "AppData", "Local");
  }
}
