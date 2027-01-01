import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import { verify } from "../../verify/src/index.ts";
import type { AnswerRequest, AnswerTurn, Citation, Reviewer, VerdictName } from "../../verify/src/index.ts";
import { Stopped } from "./model.ts";
import type { Draft, TurnBudget } from "./model.ts";
import type { AskOptions, ReleasedEvidence } from "./types.ts";
import type { Observation } from "./reader.ts";

type Claim = Draft["claims"][number];
type DraftAssertion = AnswerRequest["assertions"][number];
type Verdict = { id: string; verdict: VerdictName; requestDigest: string | null; references: { id: string }[] };
type Accepted = { id: string; kind: "count" | "narrative" };

function lines<T>(text: string): T[] {
  return text
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}

export async function checked(request: AnswerRequest, turn: AnswerTurn, options: AskOptions, meter: TurnBudget) {
  const reviewer = request.assertions.length && options.reviewer;
  const allocation = reviewer ? meter.allocate(reviewer.metering) : undefined;
  let configured: Reviewer | undefined;
  if (reviewer && allocation) {
    const { tokens, cost } = allocation;
    configured = {
      ...reviewer,
      budget: { ...allocation.budget, maxTotalTokens: tokens, maxCostNanoUsd: cost },
      recording: async (input) => {
        meter.check();
        meter.trace.reserved.tokens += tokens;
        meter.trace.reserved.costNanoUsd += cost;
        const event: (typeof meter.trace.providers)[number] = {
          phase: "review",
          mode: "replay",
          model: reviewer.model,
          requestDigest: input.requestDigest,
          attempts: null,
          status: "interrupted",
          usage: null,
          chargedTokens: tokens,
          chargedCostNanoUsd: cost,
        };
        meter.trace.providers.push(event);
        const signal = AbortSignal.any([input.signal, meter.signal]);
        const replay = await reviewer.recording({ ...input, signal });
        if (!signal.aborted) {
          meter.check();
          event.status = replay ? "recording_returned" : "missing_recording";
        }
        return replay;
      },
    };
  }
  return meter.run(async () => {
    const folder = await mkdtemp(join(tmpdir(), "ake answer review "));
    const out = join(folder, "review");
    try {
      const review = await verify(request, out, process.cwd(), { turn, reviewer: configured });
      const [approved, verdictRows] = await Promise.all([
        readFile(join(out, "accepted-answers.jsonl"), "utf8"),
        readFile(join(out, "verdicts.jsonl"), "utf8"),
      ]);
      meter.check();
      meter.trace.reviewDigests.push(review.contentDigest);
      const verdicts = lines<Verdict>(verdictRows);
      meter.trace.review.push(...verdicts.map(({ id, verdict, requestDigest }) => ({ id, verdict, requestDigest })));
      return { approved: new Set(lines<Accepted>(approved).map(({ id }) => id)), verdicts };
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
}

export function prepareAssertion(
  claim: Claim,
  observations: Map<string, Observation>,
  language: string,
  turn: AnswerTurn,
  id: string,
) {
  const used = new Map<string, { evidence: ReleasedEvidence; citation: Citation }>();
  const citations = claim.citations.flatMap(({ evidence, quote }) => {
    const original = observations.get(evidence);
    if (!original) return [];
    const { receipt, text } = original;
    const position = quote ? text.indexOf(quote) : 0;
    if (position === -1 || (quote && text.indexOf(quote, position + 1) !== -1)) return [];
    const selected = quote || text;
    const start = receipt.start + Buffer.byteLength(text.slice(0, position));
    const end = start + Buffer.byteLength(selected);
    const { sourceId, field, sourceDigest } = receipt;
    const { citation, receiptId } = turn.read({ sourceId, field, start, end });
    if (citation.sourceDigest !== sourceDigest || citation.quote !== selected) throw new Stopped("denied");
    used.set(citation.id, {
      evidence: {
        id: citation.id,
        receiptId,
        quote: selected,
        receipt: { ...receipt, start, end, quoteSha256: sha256(selected) },
      },
      citation,
    });
    return [{ receiptId, citation }];
  });
  const assertion: DraftAssertion = {
    id,
    text: claim.text,
    language,
    citations: citations.length === claim.citations.length && used.size === citations.length ? citations : [],
    dimensions: {
      kind: claim.kind,
      status: claim.status,
      ...Object.fromEntries(claim.dimensions.map(({ key, value }) => [key, value])),
    },
  };
  return { assertion, used };
}

export function prepareComparison(
  claim: Claim,
  observations: Map<string, Observation>,
  primary: ReturnType<typeof prepareAssertion>,
  language: string,
  turn: AnswerTurn,
) {
  // Independent review sees the full field even when a primary citation quotes only a span.
  const reviewedFields = new Set(
    [...primary.used.values()].map(({ citation }) => citation.sourceId + "/" + citation.field),
  );
  const alternatives: Claim["citations"] = [];
  for (const [
    evidence,
    {
      receipt: { sourceId, field },
    },
  ] of observations) {
    const key = sourceId + "/" + field;
    if (reviewedFields.has(key)) continue;
    reviewedFields.add(key);
    alternatives.push({ evidence, quote: "" });
  }
  if (!alternatives.length) return;
  const citations = [...claim.citations, ...alternatives];
  const comparison = prepareAssertion(
    { ...claim, citations, text: "These originals do not give conflicting accounts for this assertion: " + claim.text },
    observations,
    language,
    turn,
    clauseId(primary.assertion.id, "counterevidence"),
  );
  comparison.assertion.dimensions = { ...primary.assertion.dimensions, "review-purpose": "counterevidence" };
  return comparison;
}

export const clauseId = (turnId: string, slot: string) => contentDigest([turnId, slot]);
