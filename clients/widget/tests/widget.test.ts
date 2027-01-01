import assert from "node:assert/strict";
import { test } from "node:test";
import {
  approvedLink,
  readAnswer,
  readCapabilities,
  readEvidence,
  sameSnapshot,
  scopeFiltersEqual,
} from "../src/index.ts";
import { build } from "../src/preview.ts";

const id = (digit: string) => digit.repeat(48);
const digest = (digit: string) => digit.repeat(64);
const snapshot = { kbId: "climate", version: 1, inputRevision: "old", candidateDigest: digest("a"), arm: "A" } as const;
const filters = {
  asOf: "2025-07-31",
  edition: "2025-07",
  visibility: ["public"] as const,
  recordKinds: ["bulletin"],
  dimensions: { region: ["global"] },
};
const verified = { status: "verified", snapshot, filters, requestId: id("a") };
const answer = { ...verified, session: id("b"), caller: id("c"), answers: [{ text: "旧版资料", evidence: id("d") }] };
const reference = {
  sourceId: digest("b"),
  sourceDigest: digest("c"),
  edition: "2025-07",
  field: "body",
  start: 0,
  end: 3,
  quoteSha256: digest("d"),
};
const proof = { ...verified, evidence: { reference, quote: "旧版资料" } };

test("only well-formed verified answers and quotations cross the rendering boundary", () => {
  assert.equal(readAnswer(answer)?.answers[0].text, "旧版资料");
  assert.equal(readEvidence(proof)?.evidence.quote, "旧版资料");
  assert.equal(readAnswer({ ...answer, status: "draft" }), undefined);
  assert.equal(
    readAnswer({ ...answer, answers: [...answer.answers, { text: "draft", evidence: "invalid" }] }),
    undefined,
  );
  assert.equal(readAnswer({ ...answer, snapshot: { ...snapshot, arm: "unreleased" } }), undefined);
  assert.equal(readEvidence({ ...proof, status: "denied" }), undefined);
  assert.equal(
    readEvidence({ ...proof, evidence: { ...proof.evidence, reference: { ...reference, end: 0 } } }),
    undefined,
  );
  assert.equal(
    readEvidence({ ...proof, evidence: { ...proof.evidence, reference: { ...reference, edition: "2026-01" } } }),
    undefined,
  );
});

test("scope comparison respects the complete release identity and the effective filter sets", () => {
  assert.equal(sameSnapshot(snapshot, { ...snapshot }), true);
  assert.equal(sameSnapshot(snapshot, { ...snapshot, candidateDigest: digest("b") }), false);
  assert.equal(sameSnapshot(snapshot, { ...snapshot, kbId: "neighbor" }), false);
  assert.equal(
    scopeFiltersEqual(
      { dimensions: { region: ["global", "local"], category: ["rain"] } },
      { dimensions: { category: ["rain"], region: ["local", "global"] } },
    ),
    true,
  );
  assert.equal(scopeFiltersEqual(filters, { ...filters, asOf: "2025-08-01" }), false);
});

test("capabilities must belong to the configured site and snapshot KB", () => {
  const capability = {
    version: 1,
    status: "ready",
    site: "climate",
    kbId: "climate",
    capabilities: ["single-kb", "sessions", "evidence"],
    snapshot,
  };
  assert.deepEqual(readCapabilities(capability, "climate")?.capabilities, capability.capabilities);
  assert.equal(readCapabilities({ ...capability, kbId: "neighbor" }, "climate"), undefined);
  assert.equal(readCapabilities(capability, "neighbor"), undefined);
});

test("only explicitly approved absolute HTTP(S) URLs can be links", () => {
  assert.equal(approvedLink("https://example.test/report.pdf"), "https://example.test/report.pdf");
  assert.equal(approvedLink("http://example.test/"), "http://example.test/");
  for (const value of [
    undefined,
    "/report.pdf",
    "//example.test/report",
    "javascript:alert(1)",
    "data:text/html,hello",
    "https://example.test@other.test/",
    "https:\u0009//example.test/",
    "https:example.test",
  ]) {
    assert.equal(approvedLink(value), undefined, String(value));
  }
});

test("the standalone build includes separate static pages and a versioned browser module", async () => {
  const assets = await build();
  const pages = ["/AI-climate-monitor/", "/AI-Actuarial-CaseStudy/"];
  for (const page of pages) {
    const html = String(assets.get(page)?.body);
    assert.match(html, /id="ask-widget"/);
    assert.doesNotMatch(html, /(?:src|href)="[^"]*widget\.v1\.(?:js|css)/);
    assert.ok(assets.get(page + "widget.v1.js")?.body.length);
    assert.ok(assets.get(page + "widget.v1.css")?.body.length);
  }
  assert.notEqual(assets.get(pages[0])?.body, assets.get(pages[1])?.body);
});
