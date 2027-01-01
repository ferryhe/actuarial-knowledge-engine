import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical, contentDigest, scopeDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import { ask } from "../../../modules/answer/src/index.ts";
import { index } from "../../../modules/search/src/index.ts";
import { providerEvidence } from "./reader.ts";
import type { HandlerResult, QuestionHandler } from "./types.ts";

const model = "claude-sonnet-4-6";
const metering = {
  inputTokenCeiling: 1000,
  nanoUsdPerToken: { input: 1, output: 1, cacheRead: 1, cacheWrite5m: 1, cacheWrite1h: 1 },
};
const envelope = (value: unknown) => ({
  type: "message",
  role: "assistant",
  model,
  stop_reason: "end_turn",
  usage: { input_tokens: 90, output_tokens: 30 },
  content: [{ type: "text", text: JSON.stringify(value) }],
});
export const sampleQuestion = "What published example data is available?";
export const followUp = "What does it say?";
export const sampleQuote = "climate v1 published example data.";

export const fixtureReplay: QuestionHandler = async ({ question, scope, search, previous, call, signal, version }) => {
  if (
    scope.kbId !== "climate" ||
    scope.inputRevision !== "v1" ||
    scope.outbound.length ||
    version.arm !== "A" ||
    ![sampleQuestion, followUp].includes(question)
  )
    return { kind: "insufficient_evidence" };
  const passages = question === followUp ? previous : await search("published");
  const sourcePassage = passages.find(({ quote, access }) => access === "public" && quote === sampleQuote);
  if (!sourcePassage) return { kind: "insufficient_evidence" };
  const { source } = providerEvidence(sourcePassage, scope);
  // The #15 replay fixture writes a private projection of this one synthetic, public source only.
  if (Object.keys(source.fields).length !== 1 || source.nativeKey !== "profile/2025-07/notice")
    return { kind: "unavailable" };
  return call<HandlerResult>(async (limits) => {
    const workspace = await mkdtemp(join(tmpdir(), "ake synthetic chat replay "));
    try {
      await mkdir(join(workspace, "archive"), { mode: 0o700 });
      async function write(name: string, text: string) {
        const path = join(workspace, "archive", name);
        await writeFile(path, text, { mode: 0o600 });
        return { path, sha256: sha256(text) };
      }
      const sources = await write("sources.jsonl", canonical(source));
      const records = await write("records.jsonl", "");
      const reconciliation = {
        version: 1,
        kbId: scope.kbId,
        inputRevision: scope.inputRevision,
        inputs: { "catalog.json": { sha256: scope.inputRoot } },
        outputs: { "sources.jsonl": sources.sha256, "records.jsonl": records.sha256 },
      };
      const approval = {
        sources,
        records,
        reconciliation: await write(
          "reconciliation.json",
          canonical({ ...reconciliation, contentDigest: contentDigest(reconciliation) }),
        ),
      };
      const { originals } = await index(
        {
          version: 1,
          scope,
          trustedScope: scope,
          archive: {
            kbId: scope.kbId,
            inputRevision: scope.inputRevision,
            inputRoot: scope.inputRoot,
            records,
            sources,
          },
        },
        join(workspace, "index"),
      );
      const result = await ask(
        {
          version: 1,
          turnId: randomUUID(),
          question,
          arm: "original-only",
          scope,
          context:
            question === followUp
              ? {
                  scopeDigest: scopeDigest(scope),
                  language: "en",
                  entities: [],
                  filters: null,
                  references: [sourcePassage.reference],
                }
              : null,
          budget: {
            maxOutputTokens: 256,
            maxTotalTokens: limits.maxTokens,
            maxCostNanoUsd: limits.maxCostNanoUsd,
            timeoutMs: limits.timeoutMs,
          },
        },
        {
          snapshot: { originals, approval },
          trustedScope: scope,
          signal,
          currentScope: () => (signal.aborted ? null : scope),
          provider: {
            mode: "replay",
            model,
            metering,
            recording: ({ phase, requestDigest, data }) => {
              if (phase === "plan")
                return {
                  requestDigest,
                  response: envelope({
                    intent: "narrative",
                    counts: [],
                    rounds: [{ terms: "published", selectors: [] }],
                  }),
                };
              const original = (data as { original: { id: string; text: string }[] }).original;
              const cited = original.find(({ text }) => text === sampleQuote);
              return {
                requestDigest,
                response: envelope({
                  claims: cited
                    ? [
                        {
                          text: sampleQuote,
                          kind: "fact",
                          status: "reported",
                          dimensions: [],
                          citations: [{ evidence: cited.id, quote: sampleQuote }],
                        },
                      ]
                    : [],
                }),
              };
            },
          },
          reviewer: {
            model,
            metering,
            recording: ({ requestDigest, review }) => {
              const control = JSON.parse(review.control) as { assertion: { text: string }; evidence: { id: string }[] };
              const supported =
                control.assertion.text === sampleQuote && review.evidence.some(({ text }) => text === sampleQuote);
              return {
                requestDigest,
                response: envelope({
                  verdict: supported ? "supported" : "unsupported",
                  reason: "Synthetic fixture support check.",
                  evidenceIds: supported ? control.evidence.map(({ id }) => id) : [],
                }),
              };
            },
          },
        },
      );
      const usage = result.trace.providers.reduce(
        (total, provider) => ({
          tokens: total.tokens + provider.chargedTokens,
          costNanoUsd: total.costNanoUsd + provider.chargedCostNanoUsd,
        }),
        { tokens: 0, costNanoUsd: 0 },
      );
      const verified =
        result.answer.status === "verified" &&
        result.evidence.some(
          ({ quote, receipt }) =>
            quote === sourcePassage.quote &&
            receipt.sourceId === source.id &&
            receipt.quoteSha256 === sourcePassage.reference.quoteSha256,
        );
      return {
        usage,
        value: verified
          ? { kind: "extracts", references: [sourcePassage.reference] }
          : { kind: "insufficient_evidence" },
      };
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
};
