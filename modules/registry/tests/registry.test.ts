import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { contentDigest, recordId } from "../../../contracts/v1/src/index.ts";
import { createRegistry } from "../src/index.ts";
import type { ApprovedDescriptors, Profile, RegistryPolicy, ResolveRequest, WikiReader } from "../src/index.ts";

const fixture = JSON.parse(readFileSync(new URL("../fixtures/policy/demo.json", import.meta.url), "utf8")) as {
  approved: ApprovedDescriptors;
  policy: RegistryPolicy;
};
const third = JSON.parse(readFileSync(new URL("../fixtures/profiles/third.json", import.meta.url), "utf8")) as Profile;
const other = JSON.parse(
  readFileSync(new URL("../fixtures/profiles/actuarial-ai.json", import.meta.url), "utf8"),
) as Profile;
const makePolicy = () => structuredClone(fixture.policy);
const base = { version: 1, asOf: "2025-06-30" } satisfies ResolveRequest;

function ready(registry: ReturnType<typeof createRegistry>, policy: RegistryPolicy, value: unknown = base) {
  const result = registry.resolve(() => policy, value);
  assert.equal(result.status, "ok", JSON.stringify(result));
  return result;
}

function switchProfile(policy: RegistryPolicy, profile: Profile) {
  policy.site.kbId = profile.kbId;
  policy.site.id = profile.kbId + "-site";
  policy.principal.grants[0].kbId = profile.kbId;
  policy.revisions[0].kbId = profile.kbId;
  policy.revisions[0].profileId = profile.id;
  policy.revisions[0].profileDigest = contentDigest(profile);
  policy.profiles = [profile];
}

const oldRef = { id: "original", edition: "march", day: "2025-03-15", access: "public" as const };
const newRef = { id: "correction", edition: "june", day: "2025-06-11", access: "restricted" as const };

function wiki() {
  const reads: string[][] = [];
  const reader: WikiReader = {
    listPages: () => [
      {
        id: "shared-page",
        claims: [
          { ...oldRef, id: "old", kind: "report", dimensions: { sector: "life" }, sources: [oldRef] },
          { ...newRef, id: "new", kind: "report", dimensions: { sector: "life" }, sources: [newRef] },
          {
            ...oldRef,
            id: "unknown",
            day: "2025-03",
            kind: "report",
            dimensions: { sector: "life" },
            sources: [oldRef],
          },
          {
            ...oldRef,
            id: "hidden-citation",
            kind: "report",
            dimensions: { sector: "life" },
            sources: [{ ...newRef, access: "private" }],
          },
        ],
      },
    ],
    readClaims: (_scope, _page, ids) => {
      reads.push([...ids]);
      return ids.map((id) =>
        id === "old"
          ? {
              id,
              title: "Mortality original",
              aliases: ["First report"],
              summary: "March summary",
              text: "Mortality report",
              citations: [{ id: "original-citation", sourceId: "original" }],
            }
          : {
              id,
              title: "Mortality correction",
              aliases: ["Later alias"],
              summary: "Current summary",
              text: "Mortality mortality correction value",
              citations: [{ id: "later-citation", sourceId: "correction" }],
            },
      );
    },
  };
  return { reader, reads };
}

test("configured pilot and arbitrary domains isolate identical questions and native IDs", async () => {
  const stubCalls: string[] = [];
  const stub = wiki().reader;
  const registry = createRegistry(
    fixture.approved,
    new Map([
      ["climate-archive", wiki().reader],
      ["ai-feed", wiki().reader],
      [
        "orchard-stub",
        {
          ...stub,
          listPages: (scope) => {
            stubCalls.push(scope.scope.kbId);
            return stub.listPages(scope);
          },
        },
      ],
    ]),
  );
  const climate = makePolicy();
  const ai = makePolicy();
  switchProfile(ai, other);
  const synthetic = makePolicy();
  switchProfile(synthetic, third);
  const scopes = [climate, ai, synthetic].map((policy) => ready(registry, policy));
  assert.equal(scopes[2].scope.profileDigest, contentDigest(third));
  assert.equal(scopes[2].scope.adapterId, "orchard-stub");
  assert.equal(new Set(scopes.map(({ scope }) => scope.namespace)).size, 3);
  assert.notEqual(recordId("climate", "123", "v1"), recordId("actuarial-ai", "123", "v1"));
  const queries = await Promise.all(
    scopes.map(({ scope }) => registry.queryWiki(scope, { tool: "search-wiki", question: "Mortality" })),
  );
  for (const result of queries) assert.equal(result.status, "ok");
  assert.deepEqual(stubCalls, ["orchard"]);
  const mismatch = createRegistry(fixture.approved, new Map([["climate-archive", wiki().reader]]));
  const unbound = await mismatch.queryWiki(ready(mismatch, synthetic).scope, {
    tool: "search-wiki",
    question: "Mortality",
  });
  assert.equal(unbound.status, "denied");
  assert.equal(unbound.reason, "adapter_unavailable");
  assert.deepEqual(unbound.trace.dispatch, []);
  if (queries[0].status === "ok" && queries[1].status === "ok") {
    assert.notEqual(queries[0].pages[0].id, queries[1].pages[0].id);
  }
  const ignored = structuredClone(third);
  ignored.adapterId = "unreviewed-adapter";
  switchProfile(synthetic, ignored);
  const denied = registry.resolve(() => synthetic, base);
  assert.equal(denied.status, "denied");
  assert.equal(denied.reason, "unapproved_descriptor");
});

test("public, token, local candidate and denied routes are explicit in the trace", () => {
  const registry = createRegistry(fixture.approved);
  const policy = makePolicy();
  for (const authorization of ["local", "public", "token"] as const) {
    policy.principal.authorization = authorization;
    const { scope, trace } = ready(registry, policy);
    assert.equal(trace.authorization, authorization);
    assert.equal(scope.revisionMode, "published");
    assert.deepEqual(scope.scope.visibility, authorization === "public" ? ["public"] : ["public", "restricted"]);
  }
  policy.principal.authorization = "local";
  policy.principal.grants[0].mode = "candidate";
  policy.revisions[0].mode = "candidate";
  assert.equal(ready(registry, policy).scope.revisionMode, "candidate");
  policy.principal.authorization = "public";
  const denied = registry.resolve(() => policy, base);
  assert.equal(denied.status, "denied");
  assert.equal(denied.trace.authorization, "public");
  assert.deepEqual(denied.trace.dispatch, []);
});

test("denies malformed input and every scope expansion before evidence, provider or cache dispatch", async () => {
  const registry = createRegistry(fixture.approved);
  const policy = makePolicy();
  const prior = ready(registry, policy, {
    ...base,
    asOf: "2025-03-31",
    edition: "march",
    visibility: ["public"],
  }).scope;
  const bad: { request: unknown; edit?: (policy: RegistryPolicy) => void; prior?: typeof prior; reason: string }[] = [
    { request: { ...base, kbId: "forged" }, reason: "site_kb" },
    { request: { ...base, revision: "missing" }, reason: "site_revision" },
    {
      request: { ...base, revision: "missing" },
      edit: (p) => {
        p.site.allowedRevisions = [p.site.activeRevision, "missing"];
      },
      reason: "revision_unavailable",
    },
    {
      request: base,
      edit: (p) => {
        p.revisions[0].status = "revoked";
      },
      reason: "revision_revoked",
    },
    {
      request: base,
      edit: (p) => {
        p.revisions[0].kbId = "other-kb";
      },
      reason: "revision_unavailable",
    },
    {
      request: base,
      edit: (p) => {
        p.principal.grants[0].revision = "some-other-revision";
      },
      reason: "revision_grant",
    },
    {
      request: base,
      edit: (p) => {
        p.principal.authorization = "public";
        p.revisions[0].mode = "candidate";
        p.principal.grants[0].mode = "candidate";
      },
      reason: "revision_grant",
    },
    { request: { ...base, tools: ["made-up"] }, reason: "tool_scope" },
    {
      request: { ...base, edition: "march", asOf: "2025-03-31", visibility: ["public", "restricted"] },
      prior,
      reason: "follow_up_scope",
    },
    { request: { ...base, asOf: "2025-03-31", visibility: ["public"] }, prior, reason: "follow_up_scope" },
    { request: { ...base, path: "../../private" }, reason: "request" },
    { request: { ...base, edition: "../../private" }, reason: "request" },
    { request: { ...base, dimensions: { unknown: ["value"] } }, reason: "filter_scope" },
    {
      request: { ...base, visibility: ["restricted"] },
      edit: (p) => {
        p.principal.authorization = "public";
      },
      reason: "visibility_scope",
    },
    ...["2025-06", "2025-02-29", "06/30/2025", "2025-06-30T00:00:00Z", "0000-06-30"].map((asOf) => ({
      request: { ...base, asOf },
      reason: "request",
    })),
  ];
  for (const { request, edit, prior, reason } of bad) {
    const settings = edit ? makePolicy() : policy;
    edit?.(settings);
    const resolved = registry.resolve(() => settings, request, prior);
    assert.notEqual(resolved.status, "ok", reason);
    assert.equal(resolved.status !== "ok" && resolved.reason, reason);
    assert.deepEqual(resolved.trace.dispatch, []);
  }

  const noReads: WikiReader = {
    listPages: () => assert.fail("unexpected evidence metadata read"),
    readClaims: () => assert.fail("unexpected evidence content read"),
  };
  const guarded = createRegistry(fixture.approved, new Map([["climate-archive", noReads]]));
  const authorized = ready(guarded, policy).scope;
  for (const options of [
    { tool: "made-up", question: "Mortality" },
    { tool: "query-records", question: "Mortality" },
    { tool: "search-wiki", question: "Mortality", provider: "unapproved" },
  ]) {
    const result = await guarded.queryWiki(authorized, options, () => assert.fail("unexpected provider read"));
    assert.equal(result.status, "denied");
    assert.deepEqual(result.trace.dispatch, []);
  }
});

test("cache namespace binds day, edition, role, profile, site and grants, with explicit narrowing", () => {
  const registry = createRegistry(fixture.approved);
  const policy = makePolicy();
  const initial = ready(registry, policy).scope;
  for (const request of [
    { ...base, asOf: "2025-06-29" },
    { ...base, edition: "march" },
    { ...base, dimensions: { sector: ["life"] } },
  ]) {
    assert.notEqual(ready(registry, policy, request).scope.namespace, initial.namespace);
    const next = registry.resolve(() => policy, request, initial);
    assert.equal(next.status, "ok");
    assert.equal(next.trace.change, "narrowed");
    assert.equal(next.trace.previousNamespace, initial.namespace);
  }
  assert.equal(registry.resolve(() => policy, base, initial).trace.change, "unchanged");
  policy.principal.role = "auditor";
  assert.notEqual(ready(registry, policy).scope.namespace, initial.namespace);
  policy.principal.role = "reviewer";
  policy.site.id += "-other";
  assert.notEqual(ready(registry, policy).scope.namespace, initial.namespace);
  policy.site.id = initial.siteId;
  policy.principal.grants[0].tools = ["search-wiki"];
  assert.notEqual(ready(registry, policy).scope.namespace, initial.namespace);
  policy.principal.grants[0].tools.push("query-records");
  policy.profiles[0].domainRules.settings.example = "metadata change only";
  policy.revisions[0].profileDigest = contentDigest(policy.profiles[0]);
  assert.notEqual(ready(registry, policy).scope.namespace, initial.namespace);
});

test("unset host policy fields preserve the effective scope and warm cache", async (t) => {
  const options = { tool: "search-wiki", question: "Mortality" };
  const permissionFields = {
    edition: "march",
    recordKinds: ["report"],
    dimensions: { sector: ["life"] },
    outbound: [{ provider: "replay", access: ["public"] }],
  };
  const targets = [
    { name: "site", select: (p: RegistryPolicy) => p.site, fields: { allowedRevisions: ["demo-v1"] } },
    { name: "site.permissions", select: (p: RegistryPolicy) => p.site.permissions, fields: permissionFields },
    { name: "grant", select: (p: RegistryPolicy) => p.principal.grants[0], fields: permissionFields },
  ];
  for (const { name, select, fields } of targets) {
    for (const [field, definedValue] of Object.entries(fields)) {
      await t.test(name + "." + field, async () => {
        const { reader, reads } = wiki();
        const policy = makePolicy();
        const target = select(policy);
        Reflect.deleteProperty(target, field);
        const registry = createRegistry(fixture.approved, new Map([["climate-archive", reader]]));
        const omitted = ready(registry, policy).scope;
        assert.equal((await registry.queryWiki(omitted, options)).status, "ok");
        assert.equal(reads.length, 1);

        Reflect.set(target, field, undefined);
        const reloaded = registry.resolve(() => policy, base);
        const warm = await registry.queryWiki(omitted, options);
        assert.equal(reloaded.status, "ok", JSON.stringify({ reloaded, warm }));
        assert.deepEqual(reloaded.scope, omitted);
        assert.equal(warm.status, "ok");
        assert.deepEqual(warm.trace.dispatch, ["cache-hit"]);
        assert.equal(reads.length, 1);

        Reflect.set(target, field, definedValue);
        assert.notEqual(ready(registry, policy).scope.policyDigest, omitted.policyDigest);
        Reflect.set(target, field, null);
        const invalid = registry.resolve(() => policy, base);
        assert.equal(invalid.status, "denied");
        assert.equal(invalid.reason, "invalid_policy");
      });
    }
  }
  const registry = createRegistry(fixture.approved);
  for (const { select } of targets) {
    const policy = makePolicy();
    Reflect.set(select(policy), "unknown", undefined);
    const invalid = registry.resolve(() => policy, base);
    assert.equal(invalid.status, "denied");
    assert.equal(invalid.reason, "policy_unavailable");
  }
});

test("follow-ups stay within the previous effective edition inventory", async () => {
  const { reader, reads } = wiki();
  const policy = makePolicy();
  const revision = policy.revisions[0];
  revision.editions = ["march"];
  const registry = createRegistry(fixture.approved, new Map([["climate-archive", reader]]));
  const previous = ready(registry, policy).scope;
  const options = { tool: "search-wiki", question: "Mortality" };
  const initial = await registry.queryWiki(previous, options);
  assert.equal(initial.status, "ok");
  assert.equal(initial.pages[0].count, 1);
  assert.deepEqual(reads, [["old"]]);

  revision.editions.push("june");
  let providerCalls = 0;
  const stale = await registry.queryWiki(previous, { ...options, provider: "replay" }, () => {
    providerCalls++;
  });
  assert.equal(stale.status, "denied");
  assert.equal(stale.reason, "scope_changed");
  assert.deepEqual(stale.trace.dispatch, []);

  for (const request of [base, { ...base, edition: "june" }]) {
    const broader = registry.resolve(() => policy, request, previous);
    assert.equal(broader.status, "denied", "an inventory update must not broaden an active turn");
    assert.equal(broader.reason, "follow_up_scope");
    assert.deepEqual(broader.trace.dispatch, []);
  }
  assert.equal(providerCalls, 0);
  assert.deepEqual(reads, [["old"]]);

  const narrower = registry.resolve(() => policy, { ...base, edition: "march" }, previous);
  assert.equal(narrower.status, "ok");
  assert.equal(narrower.trace.change, "narrowed");
  const retained = await registry.queryWiki(narrower.scope, options);
  assert.equal(retained.status, "ok");
  assert.equal(retained.pages[0].count, 1);
  assert.deepEqual(reads.at(-1), ["old"]);

  const fresh = ready(registry, policy).scope;
  assert.equal(fresh.scope.inputRoot, previous.scope.inputRoot);
  const expanded = await registry.queryWiki(fresh, options);
  assert.equal(expanded.status, "ok");
  assert.equal(expanded.pages[0].count, 2);
  assert.deepEqual(reads.at(-1), ["new", "old"]);

  revision.editions.pop();
  const narrowerHistory = registry.resolve(() => policy, base, fresh);
  assert.equal(narrowerHistory.status, "ok");
  assert.equal(narrowerHistory.trace.change, "narrowed");
  assert.equal(narrowerHistory.scope.filters.edition, null);
});

test("claim-first projection stays isolated when a broader scope warms the cache", async () => {
  const { reader, reads } = wiki();
  const registry = createRegistry(fixture.approved, new Map([["climate-archive", reader]]));
  const policy = makePolicy();
  const broad = ready(registry, policy).scope;
  const old = ready(registry, policy, { ...base, edition: "march", asOf: "2025-03-31", visibility: ["public"] }).scope;
  const options = { tool: "search-wiki", question: "mortality correction" };
  const latest = await registry.queryWiki(broad, options);
  assert.equal(latest.status, "ok");
  assert.equal(latest.pages[0].count, 2);
  assert.equal(latest.pages[0].score, 3);
  assert.match(latest.prompt, /Later alias/);
  const history = await registry.queryWiki(old, options);
  assert.equal(history.status, "ok");
  assert.equal(history.pages[0].count, 1);
  assert.equal(history.pages[0].score, 1);
  assert.deepEqual(history.pages[0].aliases, ["First report"]);
  assert.deepEqual(
    history.pages[0].citations.map(({ id }) => id),
    ["original-citation"],
  );
  assert.match(history.prompt, /Mortality original.*March summary|March summary.*Mortality original/);
  assert.doesNotMatch(
    history.prompt,
    /Later alias|Current summary|later-citation|Mortality correction|correction value/,
  );
  assert.deepEqual(reads, [["new", "old"], ["old"]]);
  assert.equal((await registry.queryWiki(old, options)).trace.dispatch.includes("cache-hit"), true);
  const narrowProvider = await registry.queryWiki(broad, { ...options, provider: "replay" }, (_id, prompt) => {
    assert.doesNotMatch(prompt, /Later alias|Current summary|later-citation/);
  });
  assert.equal(narrowProvider.status, "ok");
  assert.equal(narrowProvider.pages[0].count, 1);
  assert.equal(narrowProvider.trace.dispatch.at(-1), "provider");

  policy.revisions[0].status = "revoked";
  const blocked = await registry.queryWiki(broad, { ...options, provider: "replay" }, () =>
    assert.fail("revoked provider read"),
  );
  assert.equal(blocked.status, "denied");
  assert.deepEqual(blocked.trace.dispatch, []);
  policy.revisions[0].status = "available";
  assert.equal((await registry.queryWiki(old, options)).trace.dispatch.includes("cache-hit"), false);
});

test("site rotation evicts every warm namespace for an observed revoked revision", async () => {
  const { reader, reads } = wiki();
  const policy = makePolicy();
  const registry = createRegistry(fixture.approved, new Map([["climate-archive", reader]]));
  const original = policy.site.activeRevision;
  const replacement = "replacement-v2";
  policy.revisions.push({ ...policy.revisions[0], id: replacement, inputRoot: "b".repeat(64) });
  policy.principal.grants.push({ ...policy.principal.grants[0], revision: replacement });

  const broad = ready(registry, policy).scope;
  const old = ready(registry, policy, { ...base, edition: "march", asOf: "2025-03-31" }).scope;
  const options = { tool: "search-wiki", question: "Mortality" };
  const miss = ["wiki-metadata", "wiki-claims"];
  for (const scope of [broad, old]) {
    assert.deepEqual((await registry.queryWiki(scope, options)).trace.dispatch, miss);
    assert.deepEqual((await registry.queryWiki(scope, options)).trace.dispatch, ["cache-hit"]);
  }

  policy.site.activeRevision = replacement;
  assert.equal(ready(registry, policy).scope.scope.inputRevision, replacement);
  assert.equal((await registry.queryWiki(broad, options)).status, "denied");
  policy.site.activeRevision = original;
  assert.deepEqual((await registry.queryWiki(old, options)).trace.dispatch, ["cache-hit"]);
  assert.deepEqual((await registry.queryWiki(broad, options)).trace.dispatch, miss);

  policy.revisions[0].status = "revoked";
  policy.site.activeRevision = replacement;
  assert.equal(ready(registry, policy).scope.scope.inputRevision, replacement);
  const denied = await registry.queryWiki(broad, options);
  assert.equal(denied.status, "denied");
  assert.equal(denied.reason, "site_revision");
  assert.deepEqual(denied.trace.dispatch, []);
  assert.equal(reads.length, 3);

  policy.revisions[0].status = "available";
  policy.site.activeRevision = original;
  const restored = await registry.queryWiki(old, options);
  assert.equal(restored.status, "ok");
  assert.deepEqual(restored.trace.dispatch, miss, "rollback must reread the other namespace after observed revocation");
  assert.deepEqual(reads.at(-1), ["old"]);
  assert.deepEqual((await registry.queryWiki(broad, options)).trace.dispatch, miss);

  policy.revisions[0].status = "revoked";
  policy.site.activeRevision = replacement;
  const live = ready(registry, policy).scope;
  assert.equal(live.scope.inputRevision, replacement);
  assert.deepEqual((await registry.queryWiki(live, options)).trace.dispatch, miss);

  policy.revisions[0].status = "available";
  policy.site.activeRevision = original;
  const afterRollback = await Promise.all([broad, old].map((scope) => registry.queryWiki(scope, options)));
  assert.deepEqual(
    afterRollback.map(({ trace }) => trace.dispatch),
    [miss, miss],
    "replacement-only traffic must evict every namespace of the observed revoked revision",
  );
});

test("history excludes claim and citation editions outside the pinned inventory", async (t) => {
  const outside = { ...oldRef, edition: "unlisted", id: "unlisted-source" };
  for (const [name, claim, source] of [
    ["out-of-inventory claim edition", outside, oldRef],
    ["out-of-inventory citation edition", oldRef, outside],
  ] as const) {
    await t.test(name, async () => {
      const policy = makePolicy();
      policy.principal.authorization = "public";
      const reads: string[][] = [];
      const prompts: string[] = [];
      const reader: WikiReader = {
        listPages: () => [
          {
            id: "history",
            claims: [
              { ...oldRef, id: "known", kind: "report", dimensions: { sector: "life" }, sources: [oldRef] },
              { ...claim, id: "unlisted", kind: "report", dimensions: { sector: "life" }, sources: [source] },
            ],
          },
        ],
        readClaims: (_scope, _page, ids) => {
          reads.push([...ids]);
          return ids.map((id) => {
            const title = id === "known" ? "Mortality known edition" : "Mortality unlisted text";
            return {
              id,
              title,
              summary: title,
              aliases: [],
              text: title,
              citations: [{ id: id + "-citation", sourceId: id === "known" ? oldRef.id : source.id }],
            };
          });
        },
      };
      const registry = createRegistry(fixture.approved, new Map([["climate-archive", reader]]));
      const scope = ready(registry, policy).scope;
      assert.equal(scope.filters.edition, null);
      const result = await registry.queryWiki(
        scope,
        { tool: "search-wiki", question: "Mortality", provider: "replay" },
        (_provider, prompt) => {
          prompts.push(prompt);
        },
      );
      assert.equal(result.status, "ok");
      assert.deepEqual(reads, [["known"]], "only in-inventory claim IDs may reach the reader");
      assert.equal(result.pages[0].count, 1);
      assert.deepEqual(
        result.pages[0].citations.map(({ id }) => id),
        ["known-citation"],
      );
      assert.equal(prompts.length, 1);
      assert.match(prompts[0], /Mortality known edition/);
      assert.doesNotMatch(prompts[0], /unlisted/);
    });
  }
});

test("excludes pages with unverifiable content and rechecks authorization before provider dispatch", async () => {
  const policy = makePolicy();
  const { reader } = wiki();
  const unsafe: WikiReader = {
    ...reader,
    readClaims: () => [
      {
        id: "hidden-citation",
        title: "secret",
        aliases: [],
        summary: "secret",
        text: "secret",
        citations: [],
      },
    ],
  };
  const unsafeRegistry = createRegistry(fixture.approved, new Map([["climate-archive", unsafe]]));
  const omitted = await unsafeRegistry.queryWiki(ready(unsafeRegistry, policy).scope, {
    tool: "search-wiki",
    question: "secret",
  });
  assert.equal(omitted.status, "ok");
  assert.deepEqual(omitted.pages, []);
  const revoked: WikiReader = {
    ...reader,
    listPages: async (resolved) => {
      policy.revisions[0].status = "revoked";
      return reader.listPages(resolved);
    },
  };
  const revokedRegistry = createRegistry(fixture.approved, new Map([["climate-archive", revoked]]));
  const denied = await revokedRegistry.queryWiki(
    ready(revokedRegistry, policy).scope,
    { tool: "search-wiki", question: "Mortality", provider: "replay" },
    () => assert.fail("unexpected provider read"),
  );
  assert.equal(denied.status, "denied");
  assert.deepEqual(denied.trace.dispatch, ["wiki-metadata"]);
});

test("excludes a page when an ineligible claim reuses an eligible claim ID", async () => {
  const policy = makePolicy();
  const reader: WikiReader = {
    listPages: () => [
      {
        id: "ambiguous",
        claims: [
          { ...oldRef, id: "reused", kind: "report", dimensions: { sector: "life" }, sources: [oldRef] },
          { ...newRef, id: "reused", kind: "report", dimensions: { sector: "life" }, sources: [newRef] },
        ],
      },
    ],
    readClaims: () => assert.fail("ambiguous IDs do not identify authorized content"),
  };
  const registry = createRegistry(fixture.approved, new Map([["climate-archive", reader]]));
  const old = ready(registry, policy, { ...base, edition: "march" }).scope;
  const result = await registry.queryWiki(old, { tool: "search-wiki", question: "Mortality" });
  assert.equal(result.status, "ok");
  assert.deepEqual(result.pages, []);
  assert.deepEqual(result.trace.dispatch, ["wiki-metadata"]);
});
