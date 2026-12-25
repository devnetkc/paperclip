import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agents, companies, companyMemberships, createDb } from "@paperclipai/db";
import { agentRoutes } from "../routes/agents.js";
import { agentConfigurationRevision } from "../lib/agent-configuration-revision.js";
import { redactAgentAdapterConfig } from "../redaction.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

const relayToken = "real-relay-token";
const originalAdapterConfig = {
  url: "https://wake.example.test/invoke",
  method: "POST",
  headers: { "X-AWC-Relay-Token": relayToken, "Content-Type": "application/json" },
  env: { PLAIN_VAR: { type: "plain", value: "real-value" } },
};

describePostgres("agent adapter config redaction on patch", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let home: string;
  let app: express.Express;
  let agent: typeof agents.$inferSelect;
  let fixtureNumber = 0;
  const userId = randomUUID();
  const readAgent = async () => (await db.select().from(agents).where(eq(agents.id, agent.id)))[0];

  beforeAll(async () => {
    home = await realpath(await mkdtemp(path.join(os.tmpdir(), "adapter-redaction-patch-")));
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "adapter-redaction-patch-fixture");
    database = await startEmbeddedPostgresTestDatabase("adapter-redaction-patch-db-");
    db = createDb(database.connectionString);
  }, 90_000);

  beforeEach(async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Redaction patch", issuePrefix: `RP${++fixtureNumber}` });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    [agent] = await db.insert(agents).values({
      companyId, name: "Wake agent", adapterType: "http", adapterConfig: originalAdapterConfig,
    }).returning();
    app = express(); app.use(express.json());
    app.use((req, _res, next) => { req.actor = { type: "board", source: "local_implicit", userId, companyIds: [companyId] }; next(); });
    app.use("/api", agentRoutes(db));
    app.use((error: { status?: number; message: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(error.status ?? 500).json({ error: error.message });
    });
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    await database?.cleanup(); vi.unstubAllEnvs();
    if (home) await rm(home, { recursive: true, force: true });
  });

  it("keeps saved headers and env when a client echoes the redacted config without a revision", async () => {
    const displayed = redactAgentAdapterConfig(originalAdapterConfig);
    const response = await request(app).patch(`/api/agents/${agent.id}`).send({ adapterConfig: displayed, replaceAdapterConfig: true });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect((await readAgent()).adapterConfig).toEqual(originalAdapterConfig);
    expect(response.body.adapterConfig.headers["X-AWC-Relay-Token"]).toBe("***REDACTED***");
    expect(JSON.stringify(response.body)).not.toContain(relayToken);
  });

  it("keeps saved values and applies new bindings for a revision-guarded edit, and rejects a stale revision", async () => {
    const revision = agentConfigurationRevision(await readAgent());
    const displayed = redactAgentAdapterConfig(originalAdapterConfig);
    const response = await request(app).patch(`/api/agents/${agent.id}`).send({
      adapterConfig: {
        ...displayed,
        env: { ...(displayed.env as Record<string, unknown>), NEW_KEY: { type: "plain", value: "new-value" } },
      },
      replaceAdapterConfig: true,
      expectedConfigurationRevision: revision,
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const saved = (await readAgent()).adapterConfig as typeof originalAdapterConfig;
    expect(saved.headers).toEqual(originalAdapterConfig.headers);
    expect(saved.env).toEqual({ PLAIN_VAR: { type: "plain", value: "real-value" }, NEW_KEY: { type: "plain", value: "new-value" } });
    const stale = await request(app).patch(`/api/agents/${agent.id}`).send({
      adapterConfig: displayed, replaceAdapterConfig: true, expectedConfigurationRevision: "0".repeat(64),
    });
    expect(stale.status, JSON.stringify(stale.body)).toBe(409);
    expect((await readAgent()).adapterConfig).toEqual(saved);
  });

  it("rejects a redacted placeholder with no saved counterpart without persisting it", async () => {
    const response = await request(app).patch(`/api/agents/${agent.id}`).send({
      adapterConfig: { headers: { "X-AWC-Relay-Token": "***REDACTED***", "New-Header": "***REDACTED***" } },
      replaceAdapterConfig: true,
    });
    expect(response.status, JSON.stringify(response.body)).toBe(422);
    expect(response.body.error).toContain("redacted");
    expect((await readAgent()).adapterConfig).toEqual(originalAdapterConfig);
  });

  it("keeps headers and env on a merge-only edit that does not replace the config", async () => {
    const response = await request(app).patch(`/api/agents/${agent.id}`).send({ adapterConfig: { url: "https://new.example.test/invoke" } });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const saved = (await readAgent()).adapterConfig as typeof originalAdapterConfig;
    expect(saved.url).toBe("https://new.example.test/invoke");
    expect(saved.headers).toEqual(originalAdapterConfig.headers);
    expect(saved.env).toEqual(originalAdapterConfig.env);
  });
});