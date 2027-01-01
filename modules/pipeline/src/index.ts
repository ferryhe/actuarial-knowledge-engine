import { mkdir, readFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { canonical, contentDigest, parseRequest, schemaDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import type { Scope } from "../../../contracts/v1/src/index.ts";
import { importArchive } from "../../../adapters/climate/src/index.ts";
import type { ImportRequest } from "../../../adapters/climate/src/index.ts";
import { invokeClaude } from "../../../providers/claude/src/index.ts";
import type { InvokeRequest } from "../../../providers/claude/src/index.ts";
import { extract } from "../../extract/src/index.ts";
import type { ExtractRequest } from "../../extract/src/index.ts";
import { resolve as resolveDraft } from "../../resolve/src/index.ts";
import type { ResolveRequest } from "../../resolve/src/index.ts";
import { verify } from "../../verify/src/index.ts";
import type { BuildRequest as ReviewRequest, Reviewer } from "../../verify/src/index.ts";
import { render } from "../../wiki/src/index.ts";
import { index } from "../../search/src/index.ts";
import { commitCandidate } from "./candidate.ts";
import { checkCensus, checkedExtract, checkedReview, manifest, planned } from "./coverage.ts";
import type { Coverage, Recordings } from "./coverage.ts";
import { allowedRequest, calibrate, exactGrant, payloadMarginTokens, quote, Spend } from "./live.ts";
import type { Call, LiveAccess, LiveLimits, Quote } from "./live.ts";
import {
  atomic,
  check,
  codeOf,
  digest,
  durable,
  exists,
  inventory,
  isPin,
  localFile,
  natural,
  object,
  order,
  PipelineError,
  readJson,
  readPin,
  rows,
  Run,
  same,
  word,
} from "./run.ts";
import type { Pin } from "./run.ts";

export { readCandidate } from "./candidate.ts";
export type { Candidate } from "./candidate.ts";
export { PipelineError };
export type { LiveAccess, Pin };

type Adapter = {
  implementationDigest: string;
  import(request: unknown, output: string, base: string): Promise<unknown>;
  memberName?(path: string, request: unknown, base: string): string;
};
export type BuildRequest = {
  version: 1;
  scope: Scope;
  trustedScope: Scope;
  adapter: { name: string; request: unknown; files: (Pin & { member?: string })[]; expected: Record<string, string> };
  schema: Pin;
  anchors: Pin;
  navigation?: Pin;
  extraction: ExtractRequest["provider"];
  review: Omit<Reviewer, "recording"> & { replay: Pin };
  limits: ExtractRequest["limits"] & ResolveRequest["limits"] & { maxPageBytes?: number };
  live?: LiveLimits & { grantDigest?: string };
};
export type BuildOptions = {
  adapters?: ReadonlyMap<string, Adapter>;
  live?: LiveAccess;
  afterStage?: (stage: "extract" | "analyze", artifact: string) => Promise<void>;
  beforeCommit?: (staging: string) => Promise<void>;
};

const here = new URL("./", import.meta.url);
const installed = [
  "../../../adapters/climate/src/",
  "../../../contracts/v1/src/",
  "../../../domains/climate/src/",
  "../../../providers/claude/src/",
  "../../extract/src/",
  "../../resolve/src/",
  "../../verify/src/",
  "../../wiki/src/",
  "../../search/src/",
  "./",
];
const adapterRequired = ["records.jsonl", "sources.jsonl", "reconciliation.json"];
const stageManifests = {
  extract: "manifest.json",
  resolve: "resolution-report.json",
  analyze: "review.json",
  organize: "manifest.json",
  index: "index-report.json",
} as const;

async function implementations() {
  return Object.fromEntries(
    await Promise.all(
      installed.map(async (relative) => {
        const dir = fileURLToPath(new URL(relative, here));
        const names = (await readdir(dir))
          .filter((name) => name.endsWith(".ts") && name !== "smoke.ts" && (relative === "./" || name !== "cli.ts"))
          .sort(order);
        return [
          relative,
          contentDigest(
            await Promise.all(
              names.map(async (name) => {
                const text = await readFile(join(dir, name), "utf8");
                // Git checkout conversion changes upstream source line endings on Windows.
                return [name, sha256(text.replaceAll("\r\n", "\n"))];
              }),
            ),
          ),
        ] as const;
      }),
    ),
  );
}

function readRequest(input: BuildRequest, base: string) {
  const absolute = (pin: Pin) => ({ ...pin, path: resolve(base, pin.path) });
  const request = structuredClone(input);
  check(
    object(request) &&
      request.version === 1 &&
      object(request.adapter) &&
      word(request.adapter.name) &&
      object(request.adapter.expected) &&
      adapterRequired.every((name) => digest(request.adapter.expected[name])) &&
      Object.entries(request.adapter.expected).every(([path, hash]) => localFile(path) && digest(hash)) &&
      Array.isArray(request.adapter.files) &&
      request.adapter.files.length > 0 &&
      request.adapter.files.every(isPin) &&
      [request.schema, request.anchors].every(isPin) &&
      (!request.navigation || isPin(request.navigation)) &&
      object(request.limits) &&
      natural(request.limits.maxPartBytes) &&
      request.limits.maxPartBytes >= 4 &&
      natural(request.limits.maxBatchBytes) &&
      request.limits.maxBatchBytes >= request.limits.maxPartBytes &&
      natural(request.limits.maxQuestions) &&
      natural(request.limits.maxSpend) &&
      (request.limits.maxPageBytes === undefined ||
        (natural(request.limits.maxPageBytes) && request.limits.maxPageBytes >= 1024)),
    "invalid_request",
    2,
  );
  check(
    object(request.scope) &&
      object(request.trustedScope) &&
      Array.isArray(request.scope.outbound) &&
      Array.isArray(request.trustedScope.outbound) &&
      !request.scope.outbound.length &&
      !request.trustedScope.outbound.length,
    "scope",
    2,
  );
  try {
    parseRequest(
      Buffer.from(
        canonical({
          version: 1,
          schema: "ake-contracts/v1",
          artifactRoot: "candidate",
          expected: {
            version: 1,
            schema: "ake-contracts/v1",
            stage: "candidate",
            implementationVersion: "1.0.0",
            kbId: request.scope.kbId,
            inputRevision: request.scope.inputRevision,
            scope: request.scope,
            profileDigest: request.schema.sha256,
            schemaDigest,
            parents: [],
          },
          trustedScope: request.trustedScope,
        }),
      ),
    );
  } catch {
    throw new PipelineError("invalid_scope", 2);
  }
  check(Array.isArray(request.scope.tools) && request.scope.tools.includes("read-evidence"), "scope", 2);
  for (const model of [request.extraction, request.review]) {
    check(
      object(model) &&
        word(model.model) &&
        isPin(model.replay) &&
        object(model.budget) &&
        [
          model.budget.timeoutMs,
          model.budget.maxOutputTokens,
          model.budget.maxCostNanoUsd,
          model.budget.maxTotalTokens,
        ].every(natural) &&
        model.budget.timeoutMs > 0 &&
        model.budget.maxOutputTokens > 0 &&
        object(model.metering) &&
        natural(model.metering.inputTokenCeiling) &&
        model.metering.inputTokenCeiling > 0 &&
        object(model.metering.nanoUsdPerToken) &&
        ["input", "output", "cacheRead", "cacheWrite5m", "cacheWrite1h"].every((name) =>
          natural((model.metering.nanoUsdPerToken as Record<string, unknown>)[name]),
        ),
      "provider_settings",
      2,
    );
  }
  const live = request.live;
  if (live) {
    check(
      object(live) &&
        [live.maxAttempts, live.maxCalls, live.maxCostNanoUsd, live.maxTotalTokens].every(natural) &&
        live.maxAttempts > 0 &&
        live.maxAttempts <= 3 &&
        (live.grantDigest === undefined || digest(live.grantDigest)) &&
        Array.isArray(live.access) &&
        live.access.length > 0 &&
        new Set(live.access).size === live.access.length &&
        live.access.every((value) => request.scope.visibility.includes(value)),
      "live_limits",
      2,
    );
  }
  return {
    request,
    pins: {
      schema: absolute(request.schema),
      anchors: absolute(request.anchors),
      ...(request.navigation ? { navigation: absolute(request.navigation) } : {}),
    },
  };
}

async function bank(base: string, pin: Pin, reviewer = false): Promise<Recordings> {
  const bytes = await readPin(base, pin);
  const value: unknown = JSON.parse(bytes.toString("utf8"));
  check(
    object(value) &&
      canonical(value) === bytes.toString("utf8") &&
      Object.entries(value).every(
        ([key, entry]) =>
          digest(key) &&
          object(entry) &&
          digest(entry.requestDigest) &&
          Object.hasOwn(entry, "response") &&
          (!reviewer || key === entry.requestDigest),
      ),
    "invalid_recordings",
    2,
  );
  return value as Recordings;
}

function batchId(request: InvokeRequest) {
  const control = request.messages[0].content[0];
  check(control.type === "text", "extract_control");
  const data = JSON.parse(control.text);
  check(digest(data.batchId), "extract_control");
  return data.batchId as string;
}

function approvedRawFiles(adapter: BuildRequest["adapter"], binding: Adapter, base: string) {
  const aliases = new Map<string, string>();
  const paths = new Set<string>();
  for (const { path, sha256, member } of adapter.files) {
    const absolute = resolve(base, path);
    const resolved = process.platform === "win32" ? absolute.toLowerCase() : absolute;
    const native = binding.memberName?.(absolute, adapter.request, base);
    const logical = member ?? native;
    check(
      word(logical) &&
        localFile(logical) &&
        (native === undefined || logical === native) &&
        !paths.has(resolved) &&
        !aliases.has(logical),
      "frozen_inventory",
    );
    paths.add(resolved);
    aliases.set(logical, sha256);
  }
  return Object.fromEntries(aliases);
}

type PlanBody = {
  version: 1;
  identity: string;
  adapter: string;
  schema: string;
  inputRoot: string;
  coverage: Coverage;
  calls: Call[];
  perCall: Quote;
  estimated: { calls: number; tokens: number; costNanoUsd: number };
  sequence: string[];
};
type Plan = PlanBody & { contentDigest: string; runId: string };

type PlanResult = { status: "ok"; runId: string; manifest: "plan.json"; contentDigest: string };
type BuildResult = {
  status: "ok";
  runId: string;
  manifest: string;
  candidate: string;
  contentDigest: string;
  reportPending?: true;
};

function execute(
  verb: "plan",
  input: BuildRequest,
  output: string,
  base: string,
  options: BuildOptions,
): Promise<PlanResult>;
function execute(
  verb: "build" | "resume",
  input: BuildRequest,
  output: string,
  base: string,
  options: BuildOptions,
): Promise<BuildResult>;
async function execute(
  verb: "plan" | "build" | "resume",
  input: BuildRequest,
  output: string,
  base: string,
  options: BuildOptions,
): Promise<PlanResult | BuildResult> {
  check(word(output), "output", 2);
  const { request, pins } = readRequest(input, base);
  const { scope, trustedScope, adapter, limits, live } = request;
  const code = await implementations();
  const binding =
    adapter.name === "climate"
      ? {
          implementationDigest: code[installed[0]],
          import: (input: unknown, path: string, base: string) => importArchive(input as ImportRequest, path, base),
          memberName: (path: string, input: unknown, base: string) => {
            const catalogue = (input as ImportRequest)?.catalogPath;
            check(word(catalogue), "frozen_inventory");
            const catalog = resolve(base, catalogue);
            return !relative(catalog, path) ? "catalog.json" : relative(dirname(catalog), path).split(sep).join("/");
          },
        }
      : options.adapters?.get(adapter.name);
  check(binding && digest(binding.implementationDigest), "adapter_not_installed", 2);
  const identity = contentDigest({ request, contract: schemaDigest, code, adapter: binding.implementationDigest });
  const run = new Run(resolve(output), verb === "resume");

  const unlock = await run.lock(verb !== "resume");
  let plan: Plan | undefined;
  let liveSpend: Spend | undefined;
  let evidence: object = {};
  let terminalStage = "build";
  let committed = false;
  const report = async (status: "pending" | "failed" | "ok", reason?: string, candidate?: string) =>
    atomic(join(run.root, "build-report.json"), {
      version: 1,
      status,
      runId: plan?.runId ?? identity.slice(0, 32),
      ...(plan ? { plan: plan.contentDigest } : {}),
      ...(reason ? { reason } : {}),
      ...(candidate ? { candidate } : {}),
      events: await run.events(),
      evidence,
      ...(liveSpend ? { live: await liveSpend.report() } : {}),
    });
  try {
    const bindingFile = join(run.root, "run.json");
    if (await exists(bindingFile)) {
      check(same(await readJson(bindingFile), { version: 1, identity }), "resume_identity");
    } else {
      check(verb !== "resume", "run_identity");
      await atomic(bindingFile, { version: 1, identity });
    }
    if (verb === "resume") await run.cleanAbandoned();
    const frozen = approvedRawFiles(adapter, binding, base);
    const verifyInputs = () =>
      Promise.all([
        ...adapter.files.map((pin) => readPin(base, pin)),
        ...Object.values(pins).map((pin) => readPin(base, pin)),
        readPin(base, request.extraction.replay),
        readPin(base, request.review.replay),
      ]);
    const [recordings, reviewRecordings] = await Promise.all([
      bank(base, request.extraction.replay),
      bank(base, request.review.replay, true),
      verifyInputs(),
    ]);

    const scoped = { version: 1 as const, scope, trustedScope };
    const adapterProof = async (path: string, supplied: string) => {
      const files = await inventory(path);
      check(
        supplied === contentDigest(adapter.expected) &&
          same(Object.fromEntries(files.map(({ path, sha256 }) => [path, sha256])), adapter.expected),
        "adapter_inventory",
      );
    };
    const adapted = await run.stage(
      "adapter",
      identity,
      async (path) => {
        await binding.import(adapter.request, path, base);
        return contentDigest(adapter.expected);
      },
      adapterProof,
    );
    const inputPin = (path: string) => ({ path: join(adapted.directory, path), sha256: adapter.expected[path] });
    const registry = {
      records: inputPin("records.jsonl"),
      sources: inputPin("sources.jsonl"),
      reconciliation: inputPin("reconciliation.json"),
    };
    const reconciliation = await readJson<{
      outputs: Record<string, string>;
      inputs: Record<string, { sha256: string }>;
    }>(registry.reconciliation.path);
    check(
      object(reconciliation.inputs) &&
        same(
          frozen,
          Object.fromEntries(
            Object.entries(reconciliation.inputs).map(([member, pin]) => {
              check(localFile(member) && digest(pin?.sha256), "frozen_inventory");
              return [member, pin.sha256];
            }),
          ),
        ),
      "frozen_inventory",
    );
    const approval = {
      ...registry,
      schema: pins.schema,
      anchors: pins.anchors,
      ...(Object.hasOwn(reconciliation.outputs, "event-groups.jsonl")
        ? { groups: inputPin("event-groups.jsonl") }
        : {}),
    };
    const extraction: ExtractRequest = {
      ...scoped,
      ...registry,
      schema: pins.schema,
      provider: request.extraction,
      limits: { maxPartBytes: limits.maxPartBytes, maxBatchBytes: limits.maxBatchBytes },
    };
    const review: Reviewer = { ...request.review, recording: ({ requestDigest }) => reviewRecordings[requestDigest] };
    const runManifest = async (path: string, stage: keyof typeof stageManifests, digest: string) =>
      manifest(path, stageManifests[stage], digest);

    const census = await run.stage(
      "census",
      identity,
      async (path) => {
        await mkdir(path);
        const noRecording = join(path, "empty.json");
        await durable(noRecording, canonical({}));
        const result = await extract(
          {
            ...extraction,
            provider: { ...request.extraction, replay: { path: noRecording, sha256: sha256(canonical({})) } },
          },
          join(path, "assignments"),
          base,
          async () => {
            throw new PipelineError("unplanned_provider_call");
          },
        );
        return result.contentDigest;
      },
      async (path) => {
        const coverage = await planned(join(path, "assignments"));
        await checkCensus(coverage, registry.sources.path, scope, limits);
      },
    );
    const coverage = await planned(join(census.directory, "assignments"));
    const missing = coverage.batches.filter(({ batchId }) => !Object.hasOwn(recordings, batchId));
    const placeholders: Recordings = Object.fromEntries(
      missing.map(({ batchId }) => [batchId, { requestDigest: "0".repeat(64), response: null }]),
    );
    const sample = async (
      path: string,
      callback: (id: string, invoke: InvokeRequest, exact: string) => Promise<void>,
    ) => {
      const text = canonical(placeholders);
      const replay = join(path, "probe.json");
      await durable(replay, text);
      let failure: unknown;
      await extract(
        { ...extraction, provider: { ...request.extraction, replay: { path: replay, sha256: sha256(text) } } },
        join(path, "probe"),
        base,
        async (invoke, options) => {
          const probe = await invokeClaude(invoke, options);
          if (!failure) {
            try {
              check(probe.status === "replay_mismatch" && probe.receipt, "extract_probe");
              await callback(batchId(invoke), invoke, probe.receipt.requestDigest);
            } catch (error) {
              failure = error;
            }
          }
          return probe;
        },
      );
      if (failure) throw failure;
    };
    const calls: Call[] = [];
    if (live && missing.length) {
      const calibrated = await run.stage(
        "calibrate",
        identity,
        async (path) => {
          await mkdir(path);
          await sample(path, async (id, invoke, requestDigest) => {
            calls.push(await calibrate(id, requestDigest, allowedRequest(invoke, live.access)));
          });
          check(calls.length === missing.length, "live_call_plan");
          await durable(join(path, "calls.json"), canonical(calls));
          return contentDigest(calls);
        },
        async (path, expected) => {
          const persisted = await readJson<Call[]>(join(path, "calls.json"));
          check(
            expected === contentDigest(persisted) &&
              persisted.length === missing.length &&
              persisted.every(
                (call, position) =>
                  call.batchId === missing[position].batchId &&
                  digest(call.requestDigest) &&
                  digest(call.outboundDigest) &&
                  digest(call.wireSha256) &&
                  natural(call.wireBytes) &&
                  call.minInputTokens === call.wireBytes + payloadMarginTokens,
              ),
            "live_call_plan",
          );
        },
      );
      const pinned = await readJson<Call[]>(join(calibrated.directory, "calls.json"));
      calls.splice(0, calls.length, ...pinned);
    }
    const perCall = quote(request.extraction.metering, request.extraction.budget);
    const body: PlanBody = {
      version: 1,
      identity,
      adapter: adapted.contentDigest,
      schema: pins.schema.sha256,
      inputRoot: scope.inputRoot,
      coverage,
      calls,
      perCall,
      estimated: {
        calls: calls.length,
        tokens: calls.length * perCall.tokens,
        costNanoUsd: calls.length * perCall.costNanoUsd,
      },
      sequence: ["adapter", "extract", "resolve", "analyze", "organize", "index", "candidate"],
    };
    plan = { ...body, contentDigest: contentDigest(body), runId: identity.slice(0, 32) };
    const planPath = join(run.root, "plan.json");
    if (await exists(planPath)) check(same(plan, await readJson(planPath)), "plan_changed");
    else await atomic(planPath, plan);
    const planDigest = plan.contentDigest;
    if (verb === "plan")
      return { status: "ok" as const, runId: plan.runId, manifest: "plan.json", contentDigest: planDigest };

    if (live && calls.length) {
      check(
        calls.every(({ minInputTokens }) => minInputTokens <= request.extraction.metering.inputTokenCeiling),
        "preflight_input_bound",
      );
      check(
        natural(body.estimated.tokens) &&
          natural(body.estimated.costNanoUsd) &&
          calls.length <= live.maxCalls &&
          body.estimated.tokens <= live.maxTotalTokens &&
          body.estimated.costNanoUsd <= live.maxCostNanoUsd &&
          perCall.tokens <= request.extraction.budget.maxTotalTokens &&
          perCall.costNanoUsd <= request.extraction.budget.maxCostNanoUsd,
        "preflight_budget",
      );
      check(Object.keys(reviewRecordings).length >= coverage.batches.length, "missing_review_recordings");
      check(live.grantDigest, "outbound_denied");
      const grantDigest = live.grantDigest;
      const spend = new Spend(join(run.root, "live"), live, perCall, calls);
      liveSpend = spend;
      const authorize = () => exactGrant(calls, options.live, grantDigest);
      const liveStage = await run.stage(
        "record",
        planDigest,
        async (path) => {
          await mkdir(path);
          const combined = { ...recordings };
          const callsById = new Map(calls.map((call) => [call.batchId, call]));
          await sample(path, async (id, invoke, exact) => {
            const call = callsById.get(id);
            check(call?.requestDigest === exact, "live_call_plan");
            combined[id] = await spend.recording(call, invoke, request.extraction.metering, authorize);
          });
          check(
            calls.every(({ batchId }) => Object.hasOwn(combined, batchId)),
            "live_call_plan",
          );
          const encoded = canonical(combined);
          await durable(join(path, "replay.json"), encoded);
          return sha256(encoded);
        },
        async (path, sha256) => {
          await bank(base, { path: join(path, "replay.json"), sha256 });
        },
      );
      const mergedPath = join(liveStage.directory, "replay.json");
      extraction.provider = { ...extraction.provider, replay: { path: mergedPath, sha256: liveStage.contentDigest } };
      Object.assign(recordings, await bank(base, extraction.provider.replay));
    }

    const extractAudit = async (path: string, digest: string) => {
      await checkedExtract(path, coverage, recordings);
      await runManifest(path, "extract", digest);
    };
    const extracted = await run.stage(
      "extract",
      [planDigest, adapted.contentDigest],
      async (path) => {
        const output = await extract(extraction, path, base);
        await options.afterStage?.("extract", path);
        return output.contentDigest;
      },
      extractAudit,
    );
    const resolved = await run.stage(
      "resolve",
      [planDigest, extracted.contentDigest],
      async (path) =>
        (
          await resolveDraft(
            {
              ...scoped,
              approval,
              extract: extracted,
              limits: { maxQuestions: limits.maxQuestions, maxSpend: limits.maxSpend },
            },
            path,
            base,
          )
        ).contentDigest,
      async (path, digest) => {
        await runManifest(path, "resolve", digest);
      },
    );
    const analyzeAudit = async (path: string, digest: string) => {
      await checkedReview(path, coverage, reviewRecordings);
      await runManifest(path, "analyze", digest);
    };
    const analyzed = await run.stage(
      "analyze",
      [planDigest, extracted.contentDigest, resolved.contentDigest],
      async (path) => {
        const result = await verify(
          { ...scoped, mode: "build", approval, extract: extracted, resolution: resolved } satisfies ReviewRequest,
          path,
          base,
          { reviewer: review },
        );
        await options.afterStage?.("analyze", path);
        return result.contentDigest;
      },
      analyzeAudit,
    );
    const organized = await run.stage(
      "organize",
      [planDigest, analyzed.contentDigest],
      async (path) =>
        (
          await render(
            {
              ...scoped,
              approval,
              review: analyzed,
              extractManifest: join(extracted.directory, "manifest.json"),
              ...(pins.navigation ? { navigation: pins.navigation } : {}),
              ...(limits.maxPageBytes !== undefined ? { maxPageBytes: limits.maxPageBytes } : {}),
            },
            path,
            base,
          )
        ).contentDigest,
      async (path, digest) => {
        await runManifest(path, "organize", digest);
      },
    );
    const generatedPin = async (directory: string, name: string) => ({
      path: join(directory, name),
      sha256: sha256(await readFile(join(directory, name))),
    });
    const indexed = await run.stage(
      "index",
      [planDigest, organized.contentDigest, analyzed.contentDigest, adapted.contentDigest],
      async (path) =>
        (
          await index(
            {
              ...scoped,
              archive: {
                kbId: scope.kbId,
                inputRevision: scope.inputRevision,
                inputRoot: scope.inputRoot,
                records: approval.records,
                sources: approval.sources,
              },
              wiki: {
                renderScope: scope,
                pageMap: await generatedPin(organized.directory, "page-map.json"),
                fragments: await generatedPin(analyzed.directory, "accepted-fragments.jsonl"),
              },
            },
            path,
            base,
          )
        ).contentDigest,
      async (path, digest) => {
        await runManifest(path, "index", digest);
      },
    );
    const parents = [
      { stage: "adapter", ...adapted },
      { stage: "extract", ...extracted },
      { stage: "resolve", ...resolved },
      { stage: "analyze", ...analyzed },
      { stage: "organize", ...organized },
      { stage: "index", ...indexed },
    ];
    const summary = await readJson<{ counts: unknown; spend: unknown }>(
      join(resolved.directory, stageManifests.resolve),
    );
    const countRows = async (name: string) => {
      const bytes = await readFile(join(analyzed.directory, name));
      return bytes.reduce((count, byte) => count + Number(byte === 10), 0);
    };
    const checkedQuestions = await rows<{ status: string }>(join(analyzed.directory, "reviewed-questions.jsonl"));
    const finalQuestions: Record<string, number> = {};
    for (const { status } of checkedQuestions) finalQuestions[status] = (finalQuestions[status] ?? 0) + 1;
    evidence = {
      parents: parents.map(({ stage, contentDigest }) => ({ stage, contentDigest })),
      sources: coverage.sources.length,
      batches: coverage.batches.length,
      questions: summary.counts,
      resolutionSpend: summary.spend,
      review: {
        questions: finalQuestions,
        verdicts: await countRows("verdicts.jsonl"),
        corrections: await countRows("corrections.jsonl"),
        escalations: await countRows("escalations.jsonl"),
      },
      lint: await readJson(join(organized.directory, "lint.json")),
    };
    terminalStage = "candidate";
    await run.event({ stage: terminalStage, status: "attempted" });
    if (!(await exists(join(run.root, "candidate")))) await report("pending");
    const candidate = await commitCandidate(run.root, {
      plan: planDigest,
      schema: pins.schema.sha256,
      scope,
      trustedScope,
      parents: parents.map(({ directory: _directory, ...parent }) => parent),
      wiki: organized.directory,
      index: indexed.directory,
      sources: approval.sources,
      beforeCommit: async (staging) => {
        await options.beforeCommit?.(staging);
        await verifyInputs();
        await adapterProof(adapted.directory, adapted.contentDigest);
        for (const { stage, directory, contentDigest } of parents.slice(1)) {
          await runManifest(directory, stage as keyof typeof stageManifests, contentDigest);
        }
      },
    });
    committed = true;
    const result = {
      status: "ok" as const,
      runId: plan.runId,
      manifest: "build-report.json",
      candidate: "candidate/candidate.json",
      contentDigest: candidate.contentDigest,
    };
    try {
      await run.event({ stage: terminalStage, status: "ok", digest: candidate.contentDigest, artifact: "candidate" });
      await report("ok", undefined, candidate.contentDigest);
      return result;
    } catch {
      // The directory rename already committed the validated candidate. Resume can restore private bookkeeping.
      return { ...result, manifest: result.candidate, reportPending: true };
    }
  } catch (error) {
    const code = codeOf(error);
    await run.event({ stage: terminalStage, status: "failed", reason: code }).catch(() => {});
    await report("failed", code).catch(() => {});
    if (error instanceof PipelineError) throw error;
    const exit = (error as { exitCode?: number }).exitCode;
    throw new PipelineError(code, exit === 2 || exit === 3 || exit === 4 ? exit : code === "disk_full" ? 4 : 1);
  } finally {
    if (committed) await unlock().catch(() => {});
    else await unlock();
  }
}

export const plan = (request: BuildRequest, output: string, base = process.cwd(), options: BuildOptions = {}) =>
  execute("plan", request, output, base, options);
export const build = (request: BuildRequest, output: string, base = process.cwd(), options: BuildOptions = {}) =>
  execute("build", request, output, base, options);
export const resume = (request: BuildRequest, output: string, base = process.cwd(), options: BuildOptions = {}) =>
  execute("resume", request, output, base, options);
