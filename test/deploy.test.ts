import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { productionConfig } from "../scripts/deploy";

const source = readFileSync("wrangler.jsonc", "utf8");
const env = {
  PULSE_DATABASE_ID: "11111111-2222-4333-8444-555555555555",
  PULSE_INGEST_ENABLED: "1",
  PULSE_BUILD_SYNC_ENABLED: "0",
  PULSE_INGEST_RATE_NAMESPACE_ID: "42",
  PULSE_GLOBAL_RATE_NAMESPACE_ID: "43",
};

it("builds the production config from the checked-in one", () => {
  const config = productionConfig(source, env);
  expect(config).toMatchObject({
    name: "insightflare-pulse",
    main: "../src/index.ts",
    workers_dev: false,
    preview_urls: false,
    vars: { INGEST_ENABLED: "1", BUILD_SYNC_ENABLED: "0" },
    d1_databases: [
      { binding: "DB", database_id: env.PULSE_DATABASE_ID },
    ],
    ratelimits: [
      { name: "INGEST_RATE", namespace_id: "42" },
      { name: "GLOBAL_RATE", namespace_id: "43" },
    ],
    triggers: { crons: ["17 * * * *"] },
  });
});

it.each(Object.keys(env))("refuses to deploy without a valid %s", (name) => {
  for (const value of [undefined, "", "invalid"])
    expect(() => productionConfig(source, { ...env, [name]: value })).toThrow(
      name,
    );
});

it("refuses the placeholder database", () => {
  expect(() =>
    productionConfig(source, {
      ...env,
      PULSE_DATABASE_ID: "00000000-0000-0000-0000-000000000000",
    }),
  ).toThrow("PULSE_DATABASE_ID");
});
