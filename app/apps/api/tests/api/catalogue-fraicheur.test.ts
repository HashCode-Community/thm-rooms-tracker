import { StatsResponseSchema } from "@thm/shared";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sql } from "../../src/db/client.js";
import { assertDatabaseReady, buildTestApp, closeDatabase } from "./harness.js";

let app: FastifyInstance;

beforeAll(async () => {
  await assertDatabaseReady();
  app = await buildTestApp();
});

afterAll(async () => {
  await app?.close();
  await closeDatabase();
});

it("expose la fin du dernier import réussi, pas celle du dernier essai", async () => {
  const [reference] = await sql<{ epoch: number | null }[]>`
    SELECT extract(epoch FROM max(finished_at))::double precision AS epoch
    FROM import_runs
    WHERE report->>'status' = 'succeeded'
  `;
  const response = await app.inject({ method: "GET", url: "/api/stats" });
  expect(response.statusCode).toBe(200);
  const stats = StatsResponseSchema.parse(response.json());
  const epoch = reference?.epoch;
  expect(stats.dernierImport).toBe(epoch == null ? null : new Date(epoch * 1000).toISOString());
});
