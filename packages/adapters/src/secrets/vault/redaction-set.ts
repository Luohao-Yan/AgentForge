import type { SecretStore } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { loadCommandVariables } from "./vault-commands.js";
import { loadLoginPasswordRedactions } from "./vault-redaction.js";

/**
 * Every saved vault value a bot scope can reach. A routing call runs before a run exists,
 * so it redacts model input with this set instead of the run's own secrets.
 */
export async function loadScopeRedactions(
  prisma: PrismaClient,
  secretStore: Pick<SecretStore, "load">,
  scope: { userId: string; spaceId: string; botId: string },
): Promise<string[]> {
  const [commands, logins] = await Promise.all([
    loadCommandVariables(prisma, secretStore, scope),
    loadLoginPasswordRedactions(prisma, secretStore, scope),
  ]);
  return [...new Set([...commands.redactions, ...logins])];
}
