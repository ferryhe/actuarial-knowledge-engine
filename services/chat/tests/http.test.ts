import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { canonical, contentDigest, scopeDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import {
  approvedReview,
  climateToken,
  demoConfig,
  fixtureMount,
  fixtureToken,
  listen,
  origin,
  prepareMounts,
  replacePointer,
  smoke,
  syntheticAnswer,
} from "../src/demo.ts";
import { createChat } from "../src/index.ts";
import type { Config, HandlerResult } from "../src/index.ts";
import { sampleQuote } from "../src/replay.ts";

const fictionalToken = { Authorization: "Bearer " + fixtureToken };
const climateBearer = { Authorization: "Bearer " + climateToken };
const baseQuestion = { question: "published" };
const listFilters = { edition: "2025-07", recordKinds: ["bulletin"], dimensions: { region: ["global"] } };

async function start(t: TestContext, setup?: (config: Config) => void) {
  const root = await mkdtemp(join(tmpdir(), "ake chat http test "));
  await prepareMounts(root);
  const config = await demoConfig(root, false);
  setup?.(config);
  const chat = createChat(config);
  const baseUrl = await listen(chat.server);
  t.after(async () => {
    await new Promise<void>((done) => chat.server.close(() => done()));
    await rm(root, { recursive: true, force: true });
  });
  const receive = async (path: string, options?: RequestInit) => {
    const response = await fetch(baseUrl + path, options);
    const text = await response.text();
    return { http: response.status, body: text ? JSON.parse(text) : null, text, headers: response.headers };
  };
  const questions = (site: string, body: object, headers: Record<string, string> = {}) =>
    receive("/v1/sites/" + site + "/questions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin, ...headers },
      body: JSON.stringify(body),
    });
  const evidence = (site: string, session: string, evidenceId: string, headers: Record<string, string> = {}) =>
    receive("/v1/sites/" + site + "/evidence/" + session + "/" + evidenceId, { headers });
  const reset = (site: string, session: string, headers: Record<string, string> = {}) =>
    receive("/v1/sites/" + site + "/sessions/" + session, { method: "DELETE", headers });
  return { root, config, chat, baseUrl, questions, receive, evidence, reset };
}

test("replays #15 over two simultaneous loopback routes with scoped evidence, follow-up and mount isolation", async () => {
  const report = await smoke({ version: 1, scenario: "dual-site" });
  assert.equal(report.status, "passed");
  assert.deepEqual(report.failure, { climateHttp: 503, fictionalHttp: 200 });
  assert.equal(report.liveProviderCalls, 0);
  assert.equal(report.evidence.quoteSha256, sha256(sampleQuote));
  assert(!JSON.stringify(report).includes(sampleQuote));
});

test("binds route, bearer, caller, registry filters, origins, limits and capability", async (t) => {
  const { receive, questions, evidence } = await start(t);
  const health = await receive("/healthz");
  assert.deepEqual(health.body, { status: "ok" });
  assert.deepEqual((await receive("/readyz")).body, { status: "ready", sites: { climate: true, fictional: true } });
  assert.equal((await receive("/v1/sites/fictional/capabilities")).http, 403);
  const capabilities = await receive("/v1/sites/fictional/capabilities", {
    headers: { ...fictionalToken, Origin: origin },
  });
  assert.deepEqual(capabilities.body.capabilities, ["single-kb", "sessions", "evidence"]);
  assert.equal(capabilities.headers.get("access-control-allow-origin"), origin);
  assert.equal(
    (
      await receive("/v1/sites/climate/questions", {
        method: "OPTIONS",
        headers: { Origin: origin, "Access-Control-Request-Method": "POST" },
      })
    ).http,
    204,
  );
  const [climate, neighbor] = await Promise.all([
    questions("climate", { ...baseQuestion, filters: listFilters }),
    questions("fictional", { ...baseQuestion, filters: listFilters }, fictionalToken),
  ]);
  assert.equal(climate.http, 200);
  assert.equal(neighbor.http, 200);
  assert.equal(climate.body.status, "verified");
  assert.equal(neighbor.body.status, "verified");
  assert.equal(climate.body.snapshot.kbId, "climate");
  assert.equal(neighbor.body.snapshot.kbId, "fictional");
  assert.notEqual(climate.body.snapshot.candidateDigest, neighbor.body.snapshot.candidateDigest);
  const lookup = await evidence("fictional", neighbor.body.session, neighbor.body.answers[0].evidence, fictionalToken);
  assert.equal(lookup.body.evidence.quote, "fictional v1 published example data.");
  assert.equal(lookup.body.evidence.reference.quoteSha256, sha256(lookup.body.evidence.quote));
  assert.equal(lookup.body.filters.edition, "2025-07");
  assert.deepEqual(lookup.body.filters.recordKinds, ["bulletin"]);
  const climateCaller = { "X-Chat-Caller": climate.body.caller };
  const outcomes = await Promise.all([
    questions("fictional", baseQuestion),
    questions("fictional", baseQuestion, climateBearer),
    questions("climate", baseQuestion, { Authorization: "Bearer forged-credential-value" }),
    questions("unknown", baseQuestion),
    questions("climate", { ...baseQuestion, site: "fictional" }),
    questions("climate", { ...baseQuestion, mode: "diagnostic" }),
    questions("climate", { ...baseQuestion, capability: "multi-kb" }),
    questions("climate", {
      ...baseQuestion,
      path: "../index/originals/sources.jsonl",
      tool: "write",
      url: "https://invalid.test",
    }),
    questions("climate", baseQuestion, { Origin: "https://denied.example" }),
    questions("climate", { question: "x".repeat(5000) }),
    questions("fictional", { ...baseQuestion, session: climate.body.session }, fictionalToken),
    evidence("climate", climate.body.session, neighbor.body.answers[0].evidence, climateCaller),
    evidence("fictional", climate.body.session, climate.body.answers[0].evidence, fictionalToken),
    questions(
      "climate",
      { ...baseQuestion, session: climate.body.session, filters: { edition: "ungranted" } },
      climateCaller,
    ),
    questions("climate", { ...baseQuestion, filters: { recordKinds: ["report"] } }),
    questions("climate", { ...baseQuestion, filters: { dimensions: { region: ["local"] } } }),
    questions("climate", { ...baseQuestion, filters: { asOf: "2025-07-11" } }),
    questions("climate", { ...baseQuestion, filters: { visibility: [] } }),
  ]);
  assert.deepEqual(
    outcomes.map(({ http }) => http),
    [403, 403, 403, 403, 400, 400, 400, 400, 403, 413, 403, 403, 403, 403, 200, 200, 200, 200],
  );
  assert(outcomes.every(({ text }) => !text.includes("published example data.") && !text.includes(fixtureToken)));
  assert(outcomes.slice(-4).every(({ body }) => body.status === "insufficient_evidence"));
  assert.equal(outcomes[8].headers.get("access-control-allow-origin"), null);
});

test("rejects a chunked body as soon as it passes the byte limit", async (t) => {
  const { baseUrl } = await start(t, ({ limits }) => {
    limits.requestBytes = 80;
  });
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const outgoing = request(
    baseUrl + "/v1/sites/climate/questions",
    { method: "POST", headers: { "Content-Type": "application/json" } },
    (response) => {
      response.resume();
      resolve(response.statusCode!);
    },
  );
  outgoing.on("error", reject);
  outgoing.write('{"question":"');
  outgoing.write("x".repeat(200));
  outgoing.end('"}');
  assert.equal(await promise, 413);
});

test("isolates callers, suppresses stale completions, resets, expires and explicitly transitions versions", async (t) => {
  let now = Date.now();
  const began = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let pause = false;
  const setup = ({ sites, limits }: Config) => {
    limits.sessionMs = 60;
    sites.climate.handler = async (input) => {
      if (pause) {
        began.resolve();
        await release.promise;
      }
      return syntheticAnswer(input);
    };
  };
  const { questions, evidence, reset, config, root } = await start(t, (config) => {
    setup(config);
    config.now = () => now;
  });
  const alice = (await questions("climate", baseQuestion)).body;
  const bob = (await questions("climate", baseQuestion)).body;
  const credentials = { "X-Chat-Caller": alice.caller };
  assert.notEqual(alice.caller, bob.caller);
  assert.equal(
    (await questions("climate", { ...baseQuestion, session: alice.session }, { "X-Chat-Caller": bob.caller })).http,
    403,
  );
  assert.equal((await evidence("climate", alice.session, alice.answers[0].evidence)).http, 403);
  assert.equal((await questions("climate", { ...baseQuestion, session: alice.session }, climateBearer)).http, 403);
  pause = true;
  const stale = questions("climate", { ...baseQuestion, session: alice.session }, credentials);
  await began.promise;
  assert.equal((await questions("climate", { ...baseQuestion, session: alice.session }, credentials)).http, 429);
  assert.equal((await reset("climate", alice.session, credentials)).body.status, "reset");
  const stopped = await stale;
  assert.equal(stopped.http, 403);
  assert(!stopped.text.includes(sampleQuote));
  pause = false;
  release.resolve();
  assert.equal((await evidence("climate", alice.session, alice.answers[0].evidence, credentials)).http, 403);
  now += 61;
  assert.equal(
    (await questions("climate", { ...baseQuestion, session: bob.session }, { "X-Chat-Caller": bob.caller })).http,
    403,
  );

  const old = (await questions("climate", baseQuestion)).body;
  const site = config.sites.climate;
  const newer = await fixtureMount("climate-v2");
  const policy = site.registry();
  site.mount = () => newer;
  site.registry = () => ({
    ...policy,
    site: { ...policy.site, activeRevision: "v2" },
    revisions: policy.revisions.map((entry) => ({ ...entry, id: "v2", inputRoot: newer.scope.inputRoot })),
  });
  site.public!.principal.grants[0].revision = "v2";
  await replacePointer(root, "climate-v2");
  const caller = { "X-Chat-Caller": old.caller };
  assert.equal((await questions("climate", { ...baseQuestion, session: old.session }, caller)).body.code, "transition");
  const next = await questions("climate", { ...baseQuestion, session: old.session, transition: true }, caller);
  assert.equal(next.body.snapshot.version, 2);
  assert.equal(next.body.snapshot.inputRevision, "v2");
  assert.equal(next.body.answers[0].text, "climate v2 published example data.");
  assert.notEqual(next.body.session, old.session);
  assert.equal((await evidence("climate", old.session, old.answers[0].evidence, caller)).http, 403);
});

test("invalidates in-flight generation on either mount revocation or registry withdrawal", async (t) => {
  for (const control of ["release", "registry"] as const) {
    await t.test(control, async (t) => {
      const selected = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const { questions, root, config } = await start(t, ({ sites }) => {
        sites.climate.handler = async ({ search }) => {
          const [passage] = await search("published");
          selected.resolve();
          await release.promise;
          return { kind: "extracts", references: [passage.reference] };
        };
      });
      const inFlight = questions("climate", baseQuestion);
      await selected.promise;
      if (control === "release")
        await replacePointer(root, "climate", (pointer) => {
          pointer.revoked = [pointer.active!.candidateDigest];
        });
      else config.sites.climate.public!.principal.grants = [];
      release.resolve();
      const revoked = await inFlight;
      assert.equal(revoked.http, control === "release" ? 503 : 403);
      assert(!revoked.text.includes(sampleQuote));
      assert.equal((await questions("fictional", baseQuestion, fictionalToken)).body.status, "verified");
    });
  }
});

test("rejects a diagnostic draft by shape, and exports only reviewed expiring metadata", async (t) => {
  const draftText = "DRAFT_BYTES_MUST_NEVER_LEAVE";
  const draft = {
    version: 1,
    kind: "wiki-only-diagnostic",
    verified: false,
    scopeDigest: sha256("fixture"),
    sections: [{ pageId: "wiki-page", claimId: "wiki-claim", markdown: draftText }],
    deniedProbes: 0,
    contentDigest: sha256("fixture-draft"),
  };
  let tick = Date.now();
  const { questions, chat, config } = await start(t, (config) => {
    config.sites.climate.handler = () => draft as unknown as HandlerResult;
    config.limits.diagnosticMs = 20;
    config.now = () => tick;
  });
  const invalid = await questions("climate", { question: "PRIVATE_PROMPT_SENTINEL", mode: "diagnostic" });
  const deniedDraft = await questions("climate", { question: "PRIVATE_PROMPT_SENTINEL" });
  assert.equal(invalid.http, 400);
  assert.equal(deniedDraft.http, 503);
  assert.equal(deniedDraft.body.code, "handler");
  assert(!deniedDraft.text.includes(draftText));
  assert(!deniedDraft.headers.get("content-type")?.includes("event-stream"));
  const report = {
    site: "climate",
    access: "public" as const,
    requests: [invalid.body.requestId, deniedDraft.body.requestId],
    review: approvedReview,
  };
  assert.throws(() => chat.exportReviewed({ ...report, review: "unapproved" }), /denied/);
  assert.deepEqual(chat.exportReviewed({ ...report, site: "fictional" }), []);
  assert.deepEqual(chat.exportReviewed({ ...report, access: "token" }), []);
  const lines = chat.exportReviewed(report);
  assert.equal(lines.length, 2);
  assert.deepEqual(
    lines.map(({ status }) => status),
    ["invalid", "unavailable"],
  );
  assert(!JSON.stringify(lines).match(/PRIVATE_PROMPT_SENTINEL|DRAFT_BYTES_MUST_NEVER_LEAVE|Bearer|accessKey/u));
  assert.equal(chat.deleteReviewed({ ...report, requests: [invalid.body.requestId] }), 1);
  assert.equal(chat.exportReviewed(report).length, 1);

  config.sites.climate.handler = async (input) =>
    ({ ...(await syntheticAnswer(input)), ...draft, kind: "extracts" }) as HandlerResult;
  const decorated = await questions("climate", baseQuestion);
  assert.equal(decorated.body.code, "handler");
  assert(!decorated.text.includes(draftText));
  config.sites.climate.handler = syntheticAnswer;
  const timeBound = await questions("climate", baseQuestion);
  const timeReview = { ...report, requests: [timeBound.body.requestId] };
  assert.equal(chat.exportReviewed(timeReview).length, 1);
  tick += 20;
  assert.deepEqual(chat.exportReviewed(timeReview), []);
});

test("reserves the last slot atomically then settles measured usage", async (t) => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let operations = 0;
  const { questions, chat } = await start(t, ({ sites, limits }) => {
    sites.climate.limits.dailyNanoUsd = limits.maxCostNanoUsd + 100;
    sites.climate.handler = async ({ search, call }) => {
      const [picked] = await search("published");
      return call(async () => {
        operations++;
        started.resolve();
        await finish.promise;
        return {
          value: { kind: "extracts" as const, references: [picked.reference] },
          usage: { tokens: 40, costNanoUsd: 100 },
        };
      });
    };
  });
  const accepted = questions("climate", baseQuestion);
  await started.promise;
  const rejected = await questions("climate", baseQuestion);
  assert.equal(rejected.http, 429);
  assert.equal(operations, 1);
  finish.resolve();
  const first = await accepted;
  assert.equal(first.body.status, "verified");
  assert.equal((await questions("climate", baseQuestion)).body.status, "verified");
  assert.equal((await questions("climate", baseQuestion)).http, 429);
  const [record] = chat.exportReviewed({
    site: "climate",
    access: "public",
    requests: [first.body.requestId],
    review: approvedReview,
  });
  assert.deepEqual(record.usage, { tokens: 40, costNanoUsd: 100 });
  assert.equal(record.calls, 1);
});

test("timeout with uncertain usage keeps reservation until the provider actually settles", async (t) => {
  let time = Date.now();
  const began = Promise.withResolvers<void>();
  const stop = Promise.withResolvers<void>();
  const { questions, chat, config } = await start(t, (config) => {
    config.now = () => time;
    const { sites, limits } = config;
    limits.timeoutMs = 300;
    sites.climate.limits.dailyNanoUsd = limits.maxCostNanoUsd;
    sites.climate.limits.concurrent = 1;
    sites.climate.handler = ({ call }) =>
      call<HandlerResult>(async () => {
        began.resolve();
        await stop.promise;
        throw new Error("PROVIDER_SECRET_SENTINEL");
      });
  });
  const pending = questions("climate", baseQuestion);
  await began.promise;
  const timed = await pending;
  assert.equal(timed.http, 503);
  assert.equal(timed.body.code, "timeout");
  assert(!timed.text.includes("PROVIDER_SECRET_SENTINEL"));
  const [meta] = chat.exportReviewed({
    site: "climate",
    access: "public",
    requests: [timed.body.requestId],
    review: approvedReview,
  });
  assert.equal(meta.usage.costNanoUsd, config.limits.maxCostNanoUsd);
  assert.equal((await questions("climate", baseQuestion)).http, 429);
  time += 86400000;
  assert.equal((await questions("climate", baseQuestion)).http, 429);
  stop.resolve();
  config.sites.climate.handler = syntheticAnswer;
  await wait(5);
  assert.equal((await questions("climate", baseQuestion)).body.status, "verified");
});

test("disconnect aborts provider work and releases the concurrent slot after settlement", async (t) => {
  const started = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const { baseUrl, questions, config } = await start(t, ({ sites }) => {
    sites.climate.limits.concurrent = 1;
    sites.climate.handler = ({ call }) =>
      call<HandlerResult>(async (_limits, signal) => {
        const failed = Promise.withResolvers<never>();
        signal.addEventListener(
          "abort",
          () => {
            cancelled.resolve();
            failed.reject(signal.reason);
          },
          { once: true },
        );
        started.resolve();
        return failed.promise;
      });
  });
  const outgoing = request(baseUrl + "/v1/sites/climate/questions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
  });
  outgoing.on("error", () => {});
  outgoing.end(JSON.stringify(baseQuestion));
  await started.promise;
  outgoing.destroy();
  await cancelled.promise;
  config.sites.climate.handler = syntheticAnswer;
  await wait(5);
  assert.equal((await questions("climate", baseQuestion)).body.status, "verified");
});

test("defaults omitted date and visibility to the overlapping grant and mount", async (t) => {
  const { config, questions, receive } = await start(t, ({ sites }) => {
    sites.climate.public!.principal.grants[0].latestAsOf = "2025-08-01";
    const registry = sites.climate.registry();
    registry.site.permissions.visibility = ["public", "restricted"];
    const tokens = sites.climate.tokens!();
    tokens[0].principal.grants[0].visibility = ["public", "restricted"];
    sites.climate.tokens = () => tokens;
  });
  const capability = "/v1/sites/climate/capabilities";
  const [publicCapabilities, tokenCapabilities] = await Promise.all([
    receive(capability),
    receive(capability, { headers: climateBearer }),
  ]);
  assert.deepEqual([publicCapabilities.http, tokenCapabilities.http], [200, 200]);

  const narrowerPublic = await questions("climate", baseQuestion);
  assert.equal(narrowerPublic.body.status, "verified");
  assert.equal(narrowerPublic.body.filters.asOf, "2025-08-01");
  const narrowerToken = await questions("climate", baseQuestion, climateBearer);
  assert.equal(narrowerToken.body.status, "verified");
  assert.deepEqual(narrowerToken.body.filters.visibility, ["public"]);
  const latestDay = await questions("climate", { ...baseQuestion, filters: { asOf: "2025-08-02" } });
  const restricted = await questions(
    "climate",
    { ...baseQuestion, filters: { visibility: ["restricted"] } },
    climateBearer,
  );
  assert.deepEqual([latestDay.http, restricted.http], [403, 403]);

  config.sites.climate.registry().profiles[0].version = 0;
  assert.equal((await receive(capability)).http, 403);
});

test("an edition-pinned mount defaults to its only approved edition", async (t) => {
  const { root, config, questions, receive } = await start(t);
  const pointerPath = join(root, "climate", "active.json");
  const pointer = JSON.parse(await readFile(pointerPath, "utf8"));
  const snapshots = join(root, "climate", "snapshots");
  const original = join(snapshots, pointer.active.projectionDigest);
  const manifest = JSON.parse(await readFile(join(original, "manifest.json"), "utf8"));
  const mount = await fixtureMount("climate");
  const scope = { ...mount.scope, cutoff: { kind: "edition" as const, ref: "2025-07" } };
  const view = contentDigest([scopeDigest(scope), null]);
  const indexPath = "index/originals/record-index.json";
  const sourcesPath = "index/originals/sources.jsonl";
  const index = canonical({ ...JSON.parse(await readFile(join(original, indexPath), "utf8")), view });
  const files = manifest.files.map((entry: { path: string }) =>
    entry.path === indexPath ? { path: indexPath, bytes: Buffer.byteLength(index), sha256: sha256(index) } : entry,
  );
  const projection = canonical({ ...manifest, scope, view, files });
  pointer.active.projectionDigest = sha256(projection);
  const mounted = join(snapshots, pointer.active.projectionDigest);
  await mkdir(join(mounted, "index/originals"), { recursive: true });
  await Promise.all([
    writeFile(join(mounted, "manifest.json"), projection),
    writeFile(join(mounted, indexPath), index),
    writeFile(join(mounted, sourcesPath), await readFile(join(original, sourcesPath))),
    writeFile(pointerPath, JSON.stringify(pointer)),
  ]);
  const site = config.sites.climate;
  site.mount = () => ({ ...mount, scope });
  const registry = site.registry();
  registry.revisions[0].editions = ["2025-07", "2025-08"];
  site.registry = () => registry;

  assert.equal((await receive("/v1/sites/climate/capabilities")).http, 200);
  const result = await questions("climate", baseQuestion);
  assert.equal(result.body.status, "verified");
  assert.equal(result.body.filters.edition, "2025-07");
  assert.equal(result.body.answers[0].text, sampleQuote);
  assert.equal((await questions("climate", { ...baseQuestion, filters: { edition: "2025-08" } })).http, 403);
});

test("history search, evidence and prior context use the current revision's edition inventory", async (t) => {
  let candidates = -1;
  let previous = -1;
  let track = false;
  const { config, questions, evidence } = await start(t, ({ sites }) => {
    sites.climate.handler = async (input) => {
      if (!track) return syntheticAnswer(input);
      previous = input.previous.length;
      candidates = (await input.search("published")).length;
      return { kind: "insufficient_evidence" };
    };
  });
  const initial = (await questions("climate", baseQuestion)).body;
  assert.equal(initial.status, "verified");
  const caller = { "X-Chat-Caller": initial.caller };
  const registry = config.sites.climate.registry();
  registry.revisions[0].editions = ["2025-08"];
  config.sites.climate.registry = () => registry;
  track = true;
  assert.equal((await questions("climate", { ...baseQuestion, filters: { edition: "2025-07" } })).http, 403);
  assert.equal((await evidence("climate", initial.session, initial.answers[0].evidence, caller)).http, 403);
  assert.equal((await questions("climate", { ...baseQuestion, session: initial.session }, caller)).http, 403);
  assert.equal(previous, -1);
  const history = await questions("climate", baseQuestion);
  assert.equal(history.body.status, "insufficient_evidence");
  assert.equal(previous, 0);
  assert.equal(candidates, 0);
});

test("timeout before provider dispatch releases idle capacity and seals the expired turn", async (t) => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const late = Promise.withResolvers<void>();
  t.after(() => resume.resolve());
  let invocations = 0;
  let providerCalls = 0;
  const { questions } = await start(t, ({ sites, limits }) => {
    limits.timeoutMs = 300;
    sites.climate.limits.concurrent = 1;
    sites.climate.limits.dailyNanoUsd = limits.maxCostNanoUsd;
    sites.climate.handler = async (input) => {
      invocations++;
      if (invocations !== 1) return syntheticAnswer(input);
      started.resolve();
      await resume.promise;
      await assert.rejects(
        input.call(async () => {
          providerCalls++;
          return { value: null, usage: { tokens: 0, costNanoUsd: 0 } };
        }),
        /timeout/,
      );
      late.resolve();
      return { kind: "insufficient_evidence" };
    };
  });
  const pending = questions("climate", baseQuestion);
  await started.promise;
  const timeout = await pending;
  assert.equal(timeout.http, 503);
  assert.equal(timeout.body.code, "timeout");
  assert.equal((await questions("climate", baseQuestion)).body.status, "verified");
  assert.equal(invocations, 2);
  assert.equal(providerCalls, 0);
  resume.resolve();
  await late.promise;
  assert.equal((await questions("climate", baseQuestion)).body.status, "verified");
  assert.equal(providerCalls, 0);
});

test("settles a known overage and denies the next reservation before provider dispatch", async (t) => {
  let dispatches = 0;
  const { questions, chat } = await start(t, ({ sites, limits }) => {
    limits.maxCostNanoUsd = 1000;
    sites.climate.limits.dailyNanoUsd = 2000;
    sites.climate.handler = async ({ search, call }) => {
      const [picked] = await search("published");
      const original = { kind: "extracts" as const, references: [picked.reference] };
      return call(async () => {
        const costNanoUsd = ++dispatches === 1 ? 1500 : 1000;
        return { value: original, usage: { tokens: 40, costNanoUsd } };
      }).catch(async () => {
        await assert.rejects(
          call(async () => {
            dispatches++;
            return { value: original, usage: { tokens: 0, costNanoUsd: 0 } };
          }),
          /budget/,
        );
        return original;
      });
    };
  });
  const first = await questions("climate", baseQuestion);
  const second = await questions("climate", baseQuestion);
  const [record] = chat.exportReviewed({
    site: "climate",
    access: "public",
    requests: [first.body.requestId],
    review: approvedReview,
  });
  assert.deepEqual(
    { first: first.http, second: second.http, usage: record.usage, calls: record.calls, dispatches },
    { first: 503, second: 429, usage: { tokens: 40, costNanoUsd: 1500 }, calls: 1, dispatches: 1 },
  );
  assert.equal(first.body.code, "provider");
  assert(!first.text.includes(sampleQuote));
});

test("reviewed diagnostic usage reconciles after late settlement without reviving records", async (t) => {
  for (const retention of ["retained", "deleted", "expired"] as const) {
    await t.test(retention, async (t) => {
      let now = Date.now();
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      t.after(() => finish.resolve());
      const { questions, chat, config } = await start(t, (config) => {
        config.now = () => now;
        config.limits.timeoutMs = 300;
        config.limits.diagnosticMs = 100;
        config.limits.maxCostNanoUsd = 1000;
        config.sites.climate.limits.dailyNanoUsd = 1100;
        config.sites.climate.handler = ({ call }) =>
          call<HandlerResult>(async () => {
            started.resolve();
            await finish.promise;
            return { value: { kind: "insufficient_evidence" }, usage: { tokens: 40, costNanoUsd: 100 } };
          });
      });
      const first = questions("climate", baseQuestion);
      await started.promise;
      const timed = await first;
      assert.equal(timed.http, 503);
      assert.equal(timed.body.code, "timeout");
      const review = {
        site: "climate",
        access: "public" as const,
        requests: [timed.body.requestId],
        review: approvedReview,
      };
      assert.deepEqual(chat.exportReviewed(review)[0].usage, { tokens: config.limits.maxTokens, costNanoUsd: 1000 });
      assert.equal((await questions("climate", baseQuestion)).http, 429);
      if (retention === "deleted") assert.equal(chat.deleteReviewed(review), 1);
      if (retention === "expired") now += config.limits.diagnosticMs;
      config.sites.climate.handler = syntheticAnswer;
      finish.resolve();
      assert.equal((await questions("climate", baseQuestion)).body.status, "verified");
      const records = chat.exportReviewed(review);
      if (retention === "retained") {
        assert.equal(records[0].status, "unavailable");
        assert.deepEqual(records[0].usage, { tokens: 40, costNanoUsd: 100 });
      } else {
        assert.deepEqual(records, []);
      }
    });
  }
});

test("an unavailable mount before dispatch leaves the full daily allowance available", async (t) => {
  const retrieved = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  t.after(() => resume.resolve());
  let available = true;
  let firstTurn = true;
  let dispatches = 0;
  const { questions, chat } = await start(t, (config) => {
    config.now = () => Date.UTC(2026, 0, 20);
    config.limits.maxCostNanoUsd = 100;
    const site = config.sites.climate;
    site.limits.dailyNanoUsd = 100;
    const approved = site.mount();
    site.mount = () => (available ? approved : null);
    site.handler = async ({ search, call }) => {
      const [passage] = await search("published");
      if (firstTurn) {
        firstTurn = false;
        retrieved.resolve();
        await resume.promise;
      }
      return call(async () => {
        dispatches++;
        return {
          value: { kind: "extracts" as const, references: [passage.reference] },
          usage: { tokens: 1, costNanoUsd: 100 },
        };
      });
    };
  });
  const interrupted = questions("climate", baseQuestion);
  await retrieved.promise;
  available = false;
  resume.resolve();
  const failed = await interrupted;
  assert.equal(failed.http, 503);
  assert.equal(failed.body.code, "mount");
  assert(!failed.text.includes(sampleQuote));
  const [record] = chat.exportReviewed({
    site: "climate",
    access: "public",
    requests: [failed.body.requestId],
    review: approvedReview,
  });
  const failedDispatches = dispatches;

  available = true;
  const retry = await questions("climate", baseQuestion);
  assert.deepEqual(
    { failedDispatches, calls: record.calls, usage: record.usage, retry: retry.http, dispatches },
    { failedDispatches: 0, calls: 0, usage: { tokens: 0, costNanoUsd: 0 }, retry: 200, dispatches: 1 },
  );
  assert.equal(retry.body.status, "verified");
});
