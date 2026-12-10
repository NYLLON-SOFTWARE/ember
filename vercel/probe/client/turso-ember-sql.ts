import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createClient } from "@libsql/client";
import { runEmberSqlCheck } from "../shared/ember-sql-check";

function arg(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

async function main(): Promise<void> {
  const plan = arg("plan") ?? process.env.TURSO_PLAN_NAME ?? "unknown";
  const url = arg("url") ?? process.env.TURSO_DATABASE_URL?.trim();
  const authToken = arg("token") ?? process.env.TURSO_AUTH_TOKEN?.trim();
  const iterations = Number(arg("iterations") ?? 50);
  const allowDestructive = process.argv.includes("--allow-destructive");

  if (!url) {
    console.error(
      "Usage: pnpm probe:turso-sql --plan free|developer|scaler --url libsql://... [--token ...] [--iterations 50] [--allow-destructive]\n" +
        "Note: Target a disposable throwaway database; existing rows are refused unless --allow-destructive is passed.",
    );
    process.exit(1);
  }

  const client = createClient({ url, ...(authToken ? { authToken } : {}) });
  try {
    const report = await runEmberSqlCheck(client, { writeBatchIterations: iterations, allowDestructive });
    const out = { plan, measuredAt: new Date().toISOString(), ...report };
    await mkdir("results", { recursive: true });
    const outFile = path.join("results", `turso-ember-sql-${plan}.json`);
    await writeFile(outFile, `${JSON.stringify(out, null, 2)}\n`, "utf8");
    console.log(JSON.stringify(out, null, 2));
    if (!report.ok) process.exit(1);
  } finally {
    client.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
