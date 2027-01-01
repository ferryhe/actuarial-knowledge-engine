import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { contentDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import type { Permissions, Profile, RegistryPolicy } from "../../../modules/registry/src/index.ts";
import { createChat } from "./index.ts";
import { fixtureReplay, followUp, sampleQuestion, sampleQuote } from "./replay.ts";
import type { Config, Mount, QuestionHandler, Site } from "./types.ts";

export const origin = "https://synthetic-pages.example";
export const fixtureToken = "fixture-only-fictional-token";
export const climateToken = "fixture-only-climate-token";
export const approvedReview = "offline-reviewed-metadata";
const fixtureUrl = new URL("../fixtures/released/mounts.json", import.meta.url);

type Pointer = {
  version: number;
  kbId: string;
  revoked: string[];
  active: { expiresAt: string; projectionDigest: string; candidateDigest: string } | null;
};
type Release = { pointer: Pointer; files: Record<string, string> };

async function declarations() {
  return JSON.parse(await readFile(fixtureUrl, "utf8")) as Record<string, Release>;
}

export async function prepareMounts(root: string) {
  const fixtures = await declarations();
  for (const [label, { pointer, files }] of Object.entries(fixtures)) {
    const destination = join(root, pointer.kbId, "snapshots", pointer.active!.projectionDigest);
    for (const [path, text] of Object.entries(files)) {
      const file = join(destination, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, text, { flag: "wx", mode: 0o444 });
    }
    if (label === pointer.kbId) await replacePointer(root, label);
  }
}

export async function replacePointer(root: string, label: string, change?: (pointer: Pointer) => void) {
  const { pointer } = (await declarations())[label];
  // Fixture pointers are valid only under the rehearsal mode and renew for the local run.
  pointer.active!.expiresAt = new Date(Date.now() + 86400000).toISOString();
  change?.(pointer);
  const path = join(root, pointer.kbId, "active.json");
  await writeFile(path, JSON.stringify(pointer), { mode: 0o600 });
}

export const syntheticAnswer: QuestionHandler = async ({ question, search, previous }) => {
  const selected = (question === followUp ? previous : await search(question))[0];
  return selected ? { kind: "extracts", references: [selected.reference] } : { kind: "insufficient_evidence" };
};

export async function fixtureMount(label: string): Promise<Mount> {
  const { files } = (await declarations())[label];
  const { scope, policyDigest } = JSON.parse(files["manifest.json"]);
  return { scope, policyDigest };
}

export async function demoConfig(root: string, replay = true): Promise<Config> {
  const fixtures = await declarations();
  const allowance = { requestsPerMinute: 200, concurrent: 10, dailyNanoUsd: 1000000 };
  const mount = (label: string): Mount => {
    const { scope, policyDigest } = JSON.parse(fixtures[label].files["manifest.json"]);
    return { scope, policyDigest };
  };
  const site = (slug: string, token: string, handler: QuestionHandler): Site => {
    const readMount = () => {
      // A host would update registry policy and mount authorization through its trusted configuration.
      return mount(slug);
    };
    const permissions: Permissions = {
      latestAsOf: readMount().scope.asOf,
      visibility: ["public"],
      tools: ["read-evidence"],
    };
    const profile: Profile = {
      id: slug,
      kbId: slug,
      version: 1,
      adapterId: "fixture-adapter",
      recordKinds: ["bulletin", "report"],
      aliases: {},
      fieldSemantics: {},
      domainRules: { id: "fixture-rule", settings: {} },
      tools: ["read-evidence"],
      languages: { default: "en", supported: ["en"] },
      evaluationSet: "fixture-evaluation",
      limits: { pages: 4, claims: 8, questionChars: 4000 },
      dimensions: { region: ["global", "local"] },
    };
    const principal = (authorization: "token" | "public", id: string): RegistryPolicy["principal"] => ({
      id,
      authorization,
      role: "reader",
      grants: [{ kbId: slug, revision: "v1", mode: "published", ...permissions }],
    });
    return {
      kbId: slug,
      origins: [origin],
      limits: { ...allowance },
      mount: readMount,
      registry: () => ({
        site: { id: slug, kbId: slug, activeRevision: "v1", permissions },
        profiles: [profile],
        revisions: [
          {
            kbId: slug,
            id: "v1",
            inputRoot: readMount().scope.inputRoot,
            mode: "published",
            status: "available",
            profileId: slug,
            profileDigest: contentDigest(profile),
            editions: ["2025-07"],
          },
        ],
      }),
      ...(slug === "climate"
        ? { public: { principal: principal("public", "anonymous"), limits: { ...allowance } } }
        : {}),
      tokens: () => [
        { principal: principal("token", slug + "-token"), sha256: sha256(token), limits: { ...allowance } },
      ],
      classify: () => ({ recordKind: "bulletin", dimensions: { region: "global" } }),
      handler,
    };
  };
  return {
    mode: "rehearsal",
    mountRoot: root,
    sites: {
      climate: site("climate", climateToken, replay ? fixtureReplay : syntheticAnswer),
      fictional: site("fictional", fixtureToken, syntheticAnswer),
    },
    descriptors: {
      adapters: ["fixture-adapter"],
      tools: { "read-evidence": "domain" },
      rules: ["fixture-rule"],
      evaluations: ["fixture-evaluation"],
    },
    readLimits: { bytes: 128000, pages: 4, hits: 20, sourceReads: 32 },
    limits: {
      maxTokens: 8000,
      maxCostNanoUsd: 8000,
      timeoutMs: 5000,
      requestBytes: 4096,
      sessionMs: 60000,
      diagnosticMs: 60000,
      sessions: 128,
    },
    reviewExport: ({ review }) => review === approvedReview,
  };
}

export async function listen(server: ReturnType<typeof createChat>["server"], port = 0, host = "127.0.0.1") {
  await new Promise<void>((resolve, reject) => server.listen(port, host, resolve).once("error", reject));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No HTTP listener.");
  return "http://" + (host.includes(":") ? "[" + host + "]" : host) + ":" + address.port;
}

export async function smoke(input: unknown) {
  assert.deepEqual(input, { version: 1, scenario: "dual-site" });
  const root = await mkdtemp(join(tmpdir(), "ake chat smoke "));
  const config = await demoConfig(root);
  const { server } = createChat(config);
  try {
    await prepareMounts(root);
    const base = await listen(server);
    const call = async (site: string, question: string, auth?: string, session?: string, caller?: string) => {
      const response = await fetch(base + "/v1/sites/" + site + "/questions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: origin,
          ...(auth ? { Authorization: "Bearer " + auth } : {}),
          ...(caller ? { "X-Chat-Caller": caller } : {}),
        },
        body: JSON.stringify({
          question,
          session,
          filters: { edition: "2025-07", recordKinds: ["bulletin"], dimensions: { region: ["global"] } },
        }),
      });
      return { status: response.status, body: await response.json() };
    };
    const [climate, fictional] = await Promise.all([
      call("climate", sampleQuestion),
      call("fictional", "published", fixtureToken),
    ]);
    assert.equal(climate.body.status, "verified", JSON.stringify(climate.body));
    assert.equal(fictional.body.status, "verified");
    assert.equal(climate.body.answers[0].text, sampleQuote);
    assert.equal(fictional.body.answers[0].text, "fictional v1 published example data.");
    for (const [name, result] of [
      ["climate", climate],
      ["fictional", fictional],
    ] as const) {
      assert.equal(result.body.snapshot.kbId, name);
      assert.equal(result.body.snapshot.version, 1);
      assert.equal(result.body.filters.edition, "2025-07");
      assert.deepEqual(result.body.filters.dimensions, { region: ["global"] });
    }
    const prior = climate.body;
    const evidencePath = "/v1/sites/climate/evidence/" + prior.session + "/" + prior.answers[0].evidence;
    const expanded = await fetch(base + evidencePath, { headers: { "X-Chat-Caller": prior.caller } }).then((response) =>
      response.json(),
    );
    assert.equal(expanded.evidence.quote, sampleQuote);
    assert.equal(expanded.evidence.reference.edition, "2025-07");
    const next = await call("climate", followUp, undefined, prior.session, prior.caller);
    assert.equal(next.body.status, "verified", JSON.stringify(next.body));
    assert.equal(next.body.session, prior.session);
    await replacePointer(root, "climate", (pointer) => {
      pointer.revoked = [pointer.active!.candidateDigest];
    });
    const failed = await call("climate", sampleQuestion);
    const neighbor = await call("fictional", "published", fixtureToken);
    assert.equal(failed.status, 503);
    assert.equal(neighbor.status, 200);
    assert.equal(failed.body.answers, undefined);
    return {
      version: 1,
      status: "passed",
      mode: "offline",
      scenario: "dual-site",
      liveProviderCalls: 0,
      sites: [climate.body.snapshot, fictional.body.snapshot],
      filters: prior.filters,
      evidence: { edition: expanded.evidence.reference.edition, quoteSha256: expanded.evidence.reference.quoteSha256 },
      followUp: next.body.status,
      failure: { climateHttp: failed.status, fictionalHttp: neighbor.status },
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}
