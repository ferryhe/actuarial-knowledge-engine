import { contentDigest, scopeDigest } from "../../../contracts/v1/src/index.ts";
import type { Scope, Source } from "../../../contracts/v1/src/index.ts";
import { invokeClaude } from "./index.ts";
import type { InvokeRequest, Metering } from "./index.ts";

async function smoke(): Promise<number> {
  if (process.env.CLAUDE_LIVE_SMOKE !== "1") {
    console.log("Live Claude smoke skipped. Live readiness is unverified.");
    return 0;
  }
  const { ANTHROPIC_API_KEY: apiKey, CLAUDE_MODEL_ID: model, CLAUDE_SMOKE_RATES: rates } = process.env;
  if (!apiKey || !model || !rates) {
    console.error("Live Claude smoke needs API key, pinned model ID, and token rates.");
    return 2;
  }
  const scope: Scope = {
    kbId: "smoke",
    inputRevision: "synthetic-1",
    inputRoot: "synthetic",
    cutoff: { kind: "edition", ref: "synthetic" },
    asOf: "2026-12-15",
    visibility: ["public"],
    tools: ["read-evidence"],
    outbound: [{ provider: "anthropic", access: ["public"] }],
  };
  const text = "The fictional station recorded 4 mm of rain.";
  const row: Omit<Source, "digest"> = {
    kbId: scope.kbId,
    id: "fictional-station",
    nativeKey: "fictional-station",
    revision: "1",
    inputRevision: scope.inputRevision,
    edition: "synthetic",
    date: { status: "known", role: "source", precision: "day", value: "2026-12-12" },
    publication: "published",
    qualifiers: [],
    access: "public",
    fields: { report: { text, access: "public" } },
  };
  const source = { ...row, digest: contentDigest(row) };
  const span = {
    kbId: scope.kbId,
    id: "synthetic-range",
    scopeDigest: scopeDigest(scope),
    sourceId: source.id,
    sourceDigest: source.digest,
    field: "report",
    start: 0,
    end: Buffer.byteLength(text),
  };
  const metering: Metering = { inputTokenCeiling: 1000, nanoUsdPerToken: JSON.parse(rates) };
  const base = {
    version: 1,
    model,
    scope,
    budget: { timeoutMs: 30000, maxOutputTokens: 150, maxTotalTokens: 1150, maxCostNanoUsd: 25_000_000 },
  } as const;
  for (const task of ["extract", "answer"] as const) {
    const question =
      task === "extract"
        ? "Extract the number of millimeters of rain."
        : "How much rain was recorded? Cite the supplied document using native citations.";
    const inputs = {
      ...base,
      prompt: { version: "synthetic-" + task + "-1", system: "Use only the fictional station report." },
      messages: [
        {
          role: "user",
          content: [
            { type: "custom", blocks: [{ source, span }] },
            { type: "text", text: question },
          ],
        },
      ],
    } satisfies Omit<InvokeRequest, "task" | "schema">;
    const request: InvokeRequest =
      task === "answer"
        ? { ...inputs, task }
        : {
            ...inputs,
            task,
            schema: {
              type: "object",
              additionalProperties: false,
              properties: { millimeters: { type: "integer" } },
              required: ["millimeters"],
            },
          };
    const result = await invokeClaude(request, {
      mode: "live",
      model,
      apiKey,
      metering,
      grant: {
        scope,
        prompt: request.prompt,
        messages: [{ role: "user", text: [question] }],
        evidence: [span],
        schema: request.schema,
      },
    });
    const valid =
      result.status === "ok" &&
      (result.output.kind === "answer"
        ? result.output.parts.some((part) =>
            part.citations.some((citation) =>
              citation.spans.some(
                (mapped) =>
                  mapped.sourceId === span.sourceId &&
                  mapped.sourceDigest === span.sourceDigest &&
                  mapped.field === span.field &&
                  mapped.start === span.start &&
                  mapped.end === span.end,
              ),
            ),
          )
        : JSON.stringify(result.output.value) === '{"millimeters":4}');
    console.log(JSON.stringify({ task, status: result.status, validated: valid }));
    if (!valid) return 1;
  }
  return 0;
}

try {
  process.exitCode = await smoke();
} catch {
  console.error("Live Claude smoke configuration or execution failed.");
  process.exitCode = 2;
}
