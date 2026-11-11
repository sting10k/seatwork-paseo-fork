import os from "node:os";

/** Runs whose homes are the account's own, because real agents need its logins. */
export const usesRealHome =
  process.env.PASEO_REAL_E2E === "1" || process.env.PASEO_LOCAL_E2E === "1";

/** The test process's throwaway home; throws, before a test writes there, if it is the account's own. */
export function isolatedHome(): string {
  const home = os.homedir();
  if (home === os.userInfo().homedir) {
    throw new Error(
      `The test home is the account's own (${home}): vitest-isolated-home.mjs did not run`,
    );
  }
  return home;
}
