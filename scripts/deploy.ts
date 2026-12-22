// Production deployment. The checked-in configuration stays a safe placeholder;
// real values come from the environment (for example Workers Builds variables).
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import ts from "typescript";

type Environment = Record<string, string | undefined>;

/** Fill in production values. Any missing or malformed value is an error. */
export function productionConfig(source: string, env: Environment) {
  const read = (name: string, pattern: RegExp) => {
    const value = env[name]?.trim() ?? "";
    if (!pattern.test(value)) throw new Error(`Missing or invalid ${name}`);
    return value;
  };
  const { config, error } = ts.parseConfigFileTextToJson(
    "wrangler.jsonc",
    source,
  );
  if (error) throw new Error("Invalid wrangler.jsonc");

  // The generated file lives in .wrangler/, one level below the project root.
  delete config.$schema;
  config.main = `../${config.main}`;
  config.assets.directory = `../${config.assets.directory}`;

  const [database] = config.d1_databases;
  database.migrations_dir = `../${database.migrations_dir}`;
  database.database_id = read(
    "PULSE_DATABASE_ID",
    /^(?!0{8}-)[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
  );
  for (const name of Object.keys(config.vars))
    config.vars[name] = read(`PULSE_${name}`, /^[01]$/);
  for (const limit of config.ratelimits)
    limit.namespace_id = read(
      `PULSE_${limit.name}_NAMESPACE_ID`,
      /^[1-9]\d*$/,
    );
  return config;
}

function main() {
  const { env } = process;
  if (env.WORKERS_CI && env.WORKERS_CI_BRANCH !== "main")
    throw new Error("Only the main branch deploys to production");
  const path = ".wrangler/production.json";
  const config = productionConfig(readFileSync("wrangler.jsonc", "utf8"), env);
  mkdirSync(".wrangler", { recursive: true });
  writeFileSync(path, JSON.stringify(config, null, 2));

  const args = ["deploy", "--config", path, ...process.argv.slice(2)];
  if (env.WORKERS_CI_COMMIT_SHA)
    args.push("--message", env.WORKERS_CI_COMMIT_SHA);
  const result = spawnSync(
    process.execPath,
    ["node_modules/wrangler/bin/wrangler.js", ...args],
    { stdio: "inherit" },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

if (import.meta.main) main();
