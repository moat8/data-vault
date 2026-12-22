import { fileURLToPath } from "node:url";
import pgModule from "pg";
import { ASSISTANT_DB_ROLE, provisionAssistantRole } from "./modules/assistant/assistant-db-role.js";

/**
 * **One-shot: assert the assistant role's database login** — the compose service `assistant-db-role`,
 * between `migrate` and `assistant-api`. Runs
 * as the app's owner login (`DATABASE_URL`), sets the role's password from `ASSISTANT_DB_PASSWORD`, and
 * exits. It prints the role's name and nothing it was given.
 */
export async function run(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const url = env.DATABASE_URL;
  const password = env.ASSISTANT_DB_PASSWORD;
  if (!url) throw new Error("DATABASE_URL is not set");
  if (!password) throw new Error("ASSISTANT_DB_PASSWORD is not set");
  const client = new pgModule.Client({ connectionString: url });
  await client.connect();
  try {
    await provisionAssistantRole(client, { schema: "public", password });
  } finally {
    await client.end();
  }
  console.log(`${ASSISTANT_DB_ROLE}: login and grants asserted`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  run().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
