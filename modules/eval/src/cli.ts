import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { canonical, contentDigest } from "../../../contracts/v1/src/index.ts";
import { checkSuites, compare, draftCase, dryRun, sealForReview } from "./index.ts";
import type { Comparison, DraftRequest, Pin, Pricing, SuiteRequest, Trial } from "./index.ts";
import { bytes, json, need } from "./suite.ts";

type CompareRequest = { suite: SuiteRequest } & (
  | { mode: "dry-run"; pricing: Pricing }
  | {
      mode: "score";
      trials: Pin;
      conditions: Comparison["conditions"];
      costs: Comparison["costs"];
      review?: Pin;
      isolation?: Pin;
    }
);

const show = (value: number | string | null) => value ?? "unknown";
function scoreMarkdown(scores: ReturnType<typeof compare>, trials: Trial[]) {
  const origins = [...new Set(trials.map(({ origin }) => origin))].sort();
  const format = (arm: "A" | "B") => {
    const { costs, observed, passing, allPass } = scores[arm];
    return [
      arm,
      passing + "/" + observed,
      allPass,
      costs.inputBytes,
      costs.wikiBytes,
      costs.buildNanoUsd,
      costs.refreshNanoUsd,
      costs.p95Ms,
      costs.inputTokens,
      costs.outputTokens,
      costs.calls,
      costs.spendNanoUsd,
      costs.costPerPassingNanoUsd,
    ]
      .map(show)
      .join(" | ");
  };
  return [
    "# Comparison",
    "",
    "KB " + scores.kbId,
    "Candidate digest " + scores.candidateDigest,
    "Suite digest " + scores.suiteDigest,
    "",
    "Study mode " + (scores.studyMode ?? "pilot") + ".",
    "Trial origins " + (origins.join(", ") || "none observed") + ".",
    "",
    "| Arm | Passing cases per trial | All-pass questions | Input bytes | Wiki bytes | Build nUSD | Refresh nUSD | p95 ms | Input tokens | Output tokens | Actual calls | Actual spend nUSD | Spend per pass nUSD |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    "| " + format("A") + " |",
    "| " + format("B") + " |",
    "",
    "| Question shape | A pass | B pass |",
    "| --- | --- | --- |",
    ...["count", "single-record", "cross-source"].map(
      (kind) =>
        "| " +
        [
          kind,
          ...(["A", "B"] as const).map((arm) => {
            const row = scores[arm].byKind[kind];
            return row.passing + "/" + row.trials;
          }),
        ].join(" | ") +
        " |",
    ),
    "",
    ...(scores.A.rehearsal
      ? ["Rehearsal checks " + ("A " + scores.A.rehearsal + ", B " + scores.B.rehearsal) + "."]
      : []),
    "Preferred release arm " + (scores.preferred ?? "none") + ".",
    "Break-even " + scores.breakEven.status + ".",
    "",
    "Case breakdown, gate evidence, trial read bytes and failed trial spend are in scores.json.",
    "",
  ].join("\n");
}

async function cli(args: string[]) {
  const [verb, requestFlag, inputPath, outputFlag, outputPath] = args;
  need(
    args.length === 5 &&
      ["check-suites", "compare", "draft-case"].includes(verb) &&
      requestFlag === "--request" &&
      outputFlag === "--out" &&
      inputPath &&
      outputPath,
    "Usage: check-suites|compare|draft-case --request <file> --out <fresh-directory>",
  );
  const inputFile = resolve(inputPath);
  const base = dirname(inputFile);
  const request = JSON.parse(await readFile(inputFile, "utf8"));
  const manifest =
    verb === "draft-case" ? "draft-case.json" : verb === "check-suites" ? "suite-audit.json" : "scores.json";
  const files = new Map<string, string>();
  const write = (name: string, data: unknown) => files.set(name, canonical(data));
  if (verb === "draft-case") write(manifest, await draftCase(request as DraftRequest, base));
  else if (verb === "check-suites") write(manifest, await checkSuites(request as SuiteRequest, base));
  else {
    const config = request as CompareRequest;
    const audit = await checkSuites(config.suite, base);
    write("suite-audit.json", audit);
    if (config.mode === "dry-run") {
      const plan = dryRun(audit, config.pricing);
      write(manifest, plan);
      files.set("trials.jsonl", "");
      files.set(
        "comparison.md",
        "# Release dry run\n\nStudy mode " +
          (audit.kind === "release" ? audit.studyMode : "pilot") +
          ". Trial origins none observed.\n\n" +
          plan.trials +
          " planned case trials, " +
          plan.estimatedCalls +
          " estimated calls and " +
          plan.estimatedSpendNanoUsd +
          " estimated nUSD. Actual calls and spend are zero.\n",
      );
    } else {
      need(config.mode === "score", "Unknown comparison mode.");
      const raw = (await bytes(config.trials, base)).toString("utf8");
      const trials: Trial[] = raw
        .trimEnd()
        .split(/\r?\n/u)
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      const input = {
        audit,
        trials,
        conditions: config.conditions,
        costs: config.costs,
        review: config.review && ((await json(config.review, base)) as Comparison["review"]),
        isolation: config.isolation && ((await json(config.isolation, base)) as Comparison["isolation"]),
      };
      write("blind.json", sealForReview(input));
      const scores = compare(input);
      write(manifest, scores);
      files.set("trials.jsonl", trials.map(canonical).join(""));
      files.set("comparison.md", scoreMarkdown(scores, trials));
    }
  }
  const destination = resolve(outputPath);
  await mkdir(dirname(destination), { recursive: true });
  await mkdir(destination);
  for (const [file, body] of files) await writeFile(join(destination, file), body, { flag: "wx" });
  console.log(JSON.stringify({ status: "ok", runId: contentDigest([...files]).slice(0, 32), manifest }));
}

try {
  await cli(process.argv.slice(2));
} catch (error) {
  const message =
    error instanceof SyntaxError
      ? "Invalid JSON input."
      : error instanceof Error && "code" in error
        ? "An input or output path could not be accessed."
        : error instanceof Error
          ? error.message
          : "Evaluation failed.";
  console.error(message);
  process.exitCode = 2;
}
