import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sha256 } from "../../../contracts/v1/src/index.ts";
import type { Scope } from "../../../contracts/v1/src/index.ts";
import { createRuntime } from "../../../modules/release/src/index.ts";
import { demoConfig, prepareMounts } from "../src/demo.ts";
import { claudeExtract } from "../src/index.ts";
import type { HandlerInput } from "../src/index.ts";
import { recordVisibility, scopedReader } from "../src/reader.ts";
import { sampleQuote } from "../src/replay.ts";

test("record authorization fails closed for a narrower view and retains possible outbound classes", () => {
  const recordId = sha256("inert record id");
  const inputRoot = sha256("inert revision root");
  const broad: Scope = { kbId: "test", inputRevision: "revision-1", inputRoot,
    asOf: "2025-07-12", cutoff: { kind: "edition", ref: "2025-07" }, visibility: ["public", "restricted"],
    tools: ["read-evidence"], outbound: [] };
  const publicOnly: Scope = { ...broad, visibility: ["public"] };
  const restricted = { recordId, inputRevision: broad.inputRevision, inputRoot, access: "restricted" } as const;
  const approvedPublic = { ...restricted, access: "public" } as const;
  assert.equal(recordVisibility(recordId, restricted, publicOnly, broad.visibility), null);
  assert.equal(recordVisibility(recordId, undefined, publicOnly, broad.visibility), null);
  assert.equal(recordVisibility(recordId, { ...approvedPublic, inputRevision: "older" }, publicOnly, broad.visibility), null);
  assert.equal(recordVisibility(recordId, { ...approvedPublic, inputRoot: sha256("older root") }, publicOnly, broad.visibility), null);
  assert.equal(recordVisibility(recordId, { ...approvedPublic, recordId: sha256("other record") }, publicOnly, broad.visibility), null);
  assert.deepEqual(recordVisibility(recordId, approvedPublic, publicOnly, broad.visibility), ["public"]);
  assert.deepEqual(recordVisibility(recordId, restricted, broad, broad.visibility), ["restricted"]);
  assert.deepEqual(recordVisibility(recordId, undefined, broad, broad.visibility), ["public", "restricted"]);
  assert.deepEqual(recordVisibility(recordId, undefined, publicOnly, publicOnly.visibility), ["public"]);
  assert.deepEqual(recordVisibility(null, undefined, publicOnly, broad.visibility), []);
});

test("live callback uses the approved #8 document contract without a network or API key", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ake chat provider test "));
  t.after(() => rm(root, { recursive: true, force: true }));
  await prepareMounts(root);
  const config = await demoConfig(root, false);
  const site = config.sites.climate;
  const mount = site.mount()!;
  const runtime = createRuntime(root, "rehearsal", site.mount, config.readLimits);
  const pinned = runtime.open("climate");
  const signal = new AbortController().signal;
  const limits = { maxCostNanoUsd: 20000, maxTokens: 10000, timeoutMs: 5000 };
  const scope = { ...mount.scope, outbound: [{ provider: "anthropic", access: ["public" as const] }] };
  const filters = { edition: "2025-07", asOf: scope.asOf, visibility: scope.visibility, recordKinds: ["bulletin"],
    dimensions: { region: ["global"] } };
  let calls = 0;
  const model = "claude-haiku-4-5-20251001";
  const handle = claudeExtract({ model, apiKey: "synthetic-provider-placeholder",
    metering: { inputTokenCeiling: 3000,
      nanoUsdPerToken: { input: 2, output: 3, cacheRead: 1, cacheWrite5m: 3, cacheWrite1h: 4 } },
    fetch: async (_request, options) => {
      calls++;
      assert.equal(JSON.parse(String(options?.body)).model, model);
      const blocks = JSON.parse(String(options?.body)).messages[0].content;
      assert.equal(blocks.length, 2);
      assert.equal(blocks[1].type, "document");
      assert.equal(blocks[1].source.data, sampleQuote);
      assert(!String(options?.body).includes("synthetic-provider-placeholder"));
      return Response.json({ type: "message", role: "assistant", model, stop_reason: "end_turn",
        usage: { input_tokens: 100, output_tokens: 5 },
        content: [{ type: "text", text: '{"index":0}' }] });
    },
  });
  await runtime.run(pinned, async (reader) => {
    const { search } = await scopedReader(reader, scope, mount.scope.visibility, filters, new Set(["2025-07"]), site.classify, config.readLimits.bytes, signal);
    const inputs: HandlerInput = { question: "published", scope, filters, search, version: pinned,
      previous: [], signal, call: async (operation) => {
        const { value, usage } = await operation(limits, signal);
        assert.deepEqual(usage, { tokens: 105, costNanoUsd: 215 });
        return value;
      } };
    assert.deepEqual(await handle({ ...inputs, scope: mount.scope }), { kind: "unavailable" });
    assert.equal(calls, 0);
    assert.deepEqual(await handle(inputs), { kind: "extracts", references: [(await search("published"))[0].reference] });
    assert.equal(calls, 1);
  });
});
