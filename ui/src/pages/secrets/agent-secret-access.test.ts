import type { Agent, CompanySecret, UserSecretDefinition } from "@paperclipai/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildSecretAgentUsage, grantAgentSecretAccess, revokeAgentSecretAccess } from "./agent-secret-access";

const api = vi.hoisted(() => ({
  agents: Object.fromEntries(["getConfiguration", "update"].map(key => [key, vi.fn()])),
}));
vi.mock("../../api/agents", () => ({ agentsApi: api.agents }));

const agentId = "11111111-1111-4111-8111-111111111111";
const companyId = "22222222-2222-4222-8222-222222222222";
const configurationRevision = "a".repeat(64);
const companySecret = { id: "secret-github", name: "GitHub token" } as unknown as CompanySecret;
const userDefinition = { key: "PERSONAL_GH_TOKEN" } as unknown as UserSecretDefinition;
const redactedAdapterConfig = {
  url: "https://wake.example.test/invoke",
  headers: { "X-AWC-Relay-Token": "***REDACTED***" },
  env: {
    GH_TOKEN: { type: "secret_ref", secretId: "secret-github" },
    PLAIN: { type: "plain", value: "***REDACTED***" },
    PERSONAL: { type: "user_secret_ref", key: "PERSONAL_GH_TOKEN" },
  },
  "access.deploy": { type: "secret_ref", secretId: "secret-github" },
};
const configuration = {
  id: agentId, companyId, name: "Wake agent", configurationRevision, adapterConfig: redactedAdapterConfig,
};

beforeEach(() => {
  vi.resetAllMocks();
  api.agents.getConfiguration.mockResolvedValue(structuredClone(configuration));
  api.agents.update.mockResolvedValue({ id: agentId, name: configuration.name });
});

function agent(id: string, adapterConfig: Record<string, unknown>, status = "active"): Agent {
  return { id, name: id, status, adapterConfig } as unknown as Agent;
}

describe("buildSecretAgentUsage", () => {
  it("indexes agents by the secrets and user secrets they hold", () => {
    const builder = agent("builder", {
      env: {
        GITHUB_TOKEN: { type: "secret_ref", secretId: "secret-github" },
        PLAIN: { type: "plain", value: "x" },
        PERSONAL: { type: "user_secret_ref", key: "PERSONAL_GH_TOKEN" },
      },
      "access.deploy": { type: "secret_ref", secretId: "secret-deploy" },
    });
    const reviewer = agent("reviewer", { env: { GH: { type: "secret_ref", secretId: "secret-github" } } });
    const gone = agent("gone", { env: { GH: { type: "secret_ref", secretId: "secret-github" } } }, "terminated");

    const usage = buildSecretAgentUsage([builder, reviewer, gone]);

    expect(usage.bySecretId.get("secret-github")?.map((entry) => entry.id)).toEqual(["builder", "reviewer"]);
    expect(usage.bySecretId.get("secret-deploy")?.map((entry) => entry.id)).toEqual(["builder"]);
    expect(usage.byUserSecretKey.get("PERSONAL_GH_TOKEN")?.map((entry) => entry.id)).toEqual(["builder"]);
  });

  it("lists an agent once per secret even when it binds it under two names", () => {
    const usage = buildSecretAgentUsage([
      agent("builder", {
        env: { A: { type: "secret_ref", secretId: "secret-1" }, B: { type: "secret_ref", secretId: "secret-1" } },
      }),
    ]);

    expect(usage.bySecretId.get("secret-1")).toHaveLength(1);
  });

  it("reads each binding a fixed number of times on a large organization", () => {
    const AGENTS = 1000;
    const BINDINGS_PER_AGENT = 30;
    const SECRETS = 400;
    const totalBindings = AGENTS * BINDINGS_PER_AGENT;
    // The index may look at a binding's type more than once, but never once per other agent or secret.
    const limit = totalBindings * 4;
    let reads = 0;
    const countedBinding = (secretId: string) => ({
      get type() {
        reads += 1;
        if (reads > limit) throw new Error(`read binding types ${reads} times; the limit is ${limit}`);
        return "secret_ref";
      },
      secretId,
    });
    const agents = Array.from({ length: AGENTS }, (_, agentIndex) =>
      agent(`agent-${agentIndex}`, {
        env: Object.fromEntries(
          Array.from({ length: BINDINGS_PER_AGENT }, (_, bindingIndex) => [
            `VAR_${bindingIndex}`,
            countedBinding(`secret-${(agentIndex * BINDINGS_PER_AGENT + bindingIndex) % SECRETS}`),
          ]),
        ),
      }),
    );

    const usage = buildSecretAgentUsage(agents);

    expect(usage.bySecretId.size).toBe(SECRETS);
    expect([...usage.bySecretId.values()].reduce((sum, list) => sum + list.length, 0)).toBe(totalBindings);
    expect(reads).toBeGreaterThanOrEqual(totalBindings);
    expect(reads).toBeLessThanOrEqual(limit);
  });
});

describe("grant and revoke agent secret access", () => {
  it("grants a company secret by echoing the redacted config unchanged under its revision guard", async () => {
    const result = await grantAgentSecretAccess({ companyId, agentId, envKey: "NEW_TOKEN", reference: { kind: "company", secret: companySecret } });

    expect(api.agents.getConfiguration).toHaveBeenCalledWith(agentId, companyId);
    expect(api.agents.update).toHaveBeenCalledWith(agentId, {
      adapterConfig: {
        ...redactedAdapterConfig,
        env: { ...redactedAdapterConfig.env, NEW_TOKEN: { type: "secret_ref", secretId: "secret-github" } },
      },
      replaceAdapterConfig: true,
      expectedConfigurationRevision: configurationRevision,
    }, companyId);
    expect(result).toEqual({ id: agentId, name: configuration.name });
  });

  it("grants a user secret as a user_secret_ref binding", async () => {
    await grantAgentSecretAccess({ companyId, agentId, envKey: "PERSONAL_GH_TOKEN", reference: { kind: "user", definition: userDefinition } });

    expect(api.agents.update).toHaveBeenCalledWith(agentId, {
      adapterConfig: {
        ...redactedAdapterConfig,
        env: { ...redactedAdapterConfig.env, PERSONAL_GH_TOKEN: { type: "user_secret_ref", key: "PERSONAL_GH_TOKEN" } },
      },
      replaceAdapterConfig: true,
      expectedConfigurationRevision: configurationRevision,
    }, companyId);
  });

  it("refuses a duplicate env key without writing", async () => {
    await expect(grantAgentSecretAccess({ companyId, agentId, envKey: "GH_TOKEN", reference: { kind: "company", secret: companySecret } }))
      .rejects.toThrow("Wake agent already has an env var named GH_TOKEN.");

    expect(api.agents.update).not.toHaveBeenCalled();
  });

  it("revokes by removing every env key and API alias of the secret under the revision guard", async () => {
    const result = await revokeAgentSecretAccess({ companyId, agentId, reference: { kind: "company", secret: companySecret } });

    expect(api.agents.update).toHaveBeenCalledWith(agentId, {
      adapterConfig: {
        url: redactedAdapterConfig.url,
        headers: redactedAdapterConfig.headers,
        env: {
          PLAIN: redactedAdapterConfig.env.PLAIN,
          PERSONAL: redactedAdapterConfig.env.PERSONAL,
        },
      },
      replaceAdapterConfig: true,
      expectedConfigurationRevision: configurationRevision,
    }, companyId);
    expect(result).toEqual({ id: agentId, name: configuration.name });
  });

  it("skips the write when the agent no longer references the secret", async () => {
    api.agents.getConfiguration.mockResolvedValue({
      ...structuredClone(configuration),
      adapterConfig: {
        env: { OTHER: { type: "secret_ref", secretId: "secret-other" } },
        "access.deploy": { type: "secret_ref", secretId: "secret-other" },
      },
    });

    const result = await revokeAgentSecretAccess({ companyId, agentId, reference: { kind: "company", secret: companySecret } });

    expect(api.agents.update).not.toHaveBeenCalled();
    expect(result).toEqual({ id: agentId, name: configuration.name });
  });
});
