import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { Filters, EffectiveFilters } from "../chat/src/types.ts";
import {
  browseIntent,
  browseRecords,
  comparisonRows,
  eventPeriod,
  futureCalendar,
  futureEventTopic,
  isDay,
  loadPublicArchive,
  needsSearchPlan,
  requestedCountry,
  retrieve,
  sourceOnly,
  sourceRows,
  topicalOverview,
} from "./archive.ts";
import type { Record as PublicRecord } from "./archive.ts";
import { openBudget } from "./budget.ts";
import { answer, browseAnswers, BudgetLimit, searchPlan, sourceAnswer } from "./model.ts";
import type { Evidence } from "./model.ts";

const prefix = "/v1/sites/climate/";
const iaaOrigin = "https://aiclimate.aiforactuaries.org";
const origins = new Set(["https://ferryhe.github.io", iaaOrigin]);
const maxBody = 16_384;
const sessionMs = 15 * 60_000;
const timeoutMs = 12_000;
const maxSessions = 256;
const maxConcurrent = 3;
const opaque = () => randomBytes(24).toString("hex");
const handle = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{48}$/u.test(value);
const object = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const only = (value: unknown, fields: string[]): value is Record<string, unknown> =>
  object(value) && Object.keys(value).every((key) => fields.includes(key));
const enumList = (value: unknown, allowed: Set<string>): value is string[] =>
  Array.isArray(value) && new Set(value).size === value.length && value.every((item) => allowed.has(item));
const kinds = new Set(["updates", "events", "summary"]);
type PublicFilters = EffectiveFilters & { dimensions: { source?: string[]; region?: string[] } };
type Session = {
  caller: string;
  origin: string | undefined;
  filters: PublicFilters;
  explicitCutoff: boolean;
  expires: number;
  evidence: Map<string, Evidence>;
  prior: PublicRecord[];
  pending?: AbortController;
};

class Failure extends Error {
  readonly http: number;
  readonly status: string;
  readonly code: string;
  constructor(http: number, status: string, code: string) {
    super(code);
    this.http = http;
    this.status = status;
    this.code = code;
  }
}
const invalid = (code: string) => new Failure(400, "invalid", code);
const denied = (code: string) => new Failure(403, "denied", code);
const limited = (code: string) => new Failure(429, "rate_limited", code);
const unavailable = (code: string) => new Failure(503, "unavailable", code);

async function readQuestion(req: IncomingMessage) {
  if (!/^application\/json(?:\s*;.*)?$/i.test(req.headers["content-type"] ?? "")) throw invalid("request");
  const advertised = Number(req.headers["content-length"] ?? 0);
  if (advertised > maxBody) throw new Failure(413, "invalid", "request_bytes");
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBody) throw new Failure(413, "invalid", "request_bytes");
    chunks.push(chunk);
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw invalid("request");
  }
  if (
    !only(value, ["question", "session", "transition", "filters"]) ||
    typeof value.question !== "string" ||
    !value.question.trim() ||
    value.question.length > 4000 ||
    !value.question.isWellFormed() ||
    (value.session !== undefined && !handle(value.session)) ||
    (value.transition !== undefined && (value.transition !== true || !handle(value.session))) ||
    (value.filters !== undefined &&
      !only(value.filters, ["asOf", "edition", "visibility", "recordKinds", "dimensions"]))
  ) {
    throw invalid("request");
  }
  return {
    question: value.question.trim(),
    session: value.session as string | undefined,
    transition: value.transition,
    filters: value.filters as Partial<Filters> | undefined,
  };
}

export function createPublicChat(
  archive: Awaited<ReturnType<typeof loadPublicArchive>>,
  budget: ReturnType<typeof openBudget>,
  apiKey: string,
  transport = fetch,
  now = Date.now,
) {
  if (!apiKey.trim() || /[\r\n]/u.test(apiKey)) throw new Error("Provider key is unavailable");
  const sessions = new Map<string, Session>();
  const minuteSecret = randomBytes(32);
  const limits = new Map<string, number>();
  let minute = -1;
  let concurrent = 0;
  let opening = 0;
  const { records, editions, snapshot } = archive;
  const sources = new Set(records.map(({ item }) => item.source));
  const regions = new Set(records.map(({ item }) => item.country));
  function filtersFor(requested: Partial<Filters>, time: number): PublicFilters {
    const asOf = new Date(time).toISOString().slice(0, 10);
    if (requested.asOf !== undefined && (!isDay(requested.asOf) || requested.asOf > asOf)) throw denied("filters");
    if (requested.edition !== undefined && !editions.has(requested.edition)) throw denied("filters");
    if (
      requested.visibility !== undefined &&
      (!enumList(requested.visibility, new Set(["public"])) || !requested.visibility.length)
    )
      throw denied("filters");
    if (requested.recordKinds !== undefined && !enumList(requested.recordKinds, kinds)) throw denied("filters");
    if (
      requested.dimensions !== undefined &&
      (!only(requested.dimensions, ["source", "region"]) ||
        (requested.dimensions.source !== undefined && !enumList(requested.dimensions.source, sources)) ||
        (requested.dimensions.region !== undefined && !enumList(requested.dimensions.region, regions)))
    )
      throw denied("filters");
    return {
      asOf: requested.asOf ?? asOf,
      edition: requested.edition ?? null,
      visibility: ["public"],
      recordKinds: [...(requested.recordKinds ?? [])].sort(),
      dimensions: {
        ...(requested.dimensions?.source && { source: [...requested.dimensions.source].sort() }),
        ...(requested.dimensions?.region && { region: [...requested.dimensions.region].sort() }),
      },
    };
  }
  function prune(time: number) {
    for (const [key, entry] of sessions) {
      if (entry.expires > time) continue;
      sessions.delete(key);
      entry.pending?.abort(denied("session"));
    }
  }
  function rate(req: IncomingMessage, time: number, paid: boolean) {
    const bucket = Math.floor(time / 60_000);
    if (bucket !== minute) {
      minute = bucket;
      limits.clear();
    }
    const remote = createHmac("sha256", minuteSecret)
      .update(req.socket.remoteAddress ?? "")
      .digest("hex");
    if (limits.size > 2_000) throw limited("rate");
    for (const [key, max] of paid
      ? ([
          ["paid", 36],
          ["paid:" + remote, 24],
        ] as const)
      : ([
          ["api", 360],
          ["api:" + remote, 180],
        ] as const)) {
      const count = (limits.get(key) ?? 0) + 1;
      if (count > max) throw limited("rate");
      limits.set(key, count);
    }
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    const requestId = opaque();
    const send = (http: number, value: object) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(http, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(JSON.stringify(value));
    };
    const origin = req.headers.origin;
    const time = now();
    try {
      res.setHeader("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
      if (origin !== undefined && !origins.has(origin)) throw denied("origin");
      if (origin) res.setHeader("Access-Control-Allow-Origin", origin);
      if (req.method === "GET" && req.url === "/healthz") return send(200, { status: "ok" });
      if (req.method === "GET" && req.url === "/readyz") {
        const available = budget.ready();
        return send(available ? 200 : 503, {
          status: available ? "ready" : "unavailable",
          sites: { climate: available },
        });
      }

      if (!req.url?.startsWith(prefix)) throw denied("site");
      const path = req.url.slice(prefix.length).split("/");
      const evidenceRoute = path[0] === "evidence" && path.length === 3 && path.slice(1).every(handle);
      const reset = path[0] === "sessions" && path.length === 2 && handle(path[1]);
      const capabilities = path.length === 1 && path[0] === "capabilities";
      const questions = path.length === 1 && path[0] === "questions";
      const method = capabilities || evidenceRoute ? "GET" : questions ? "POST" : reset ? "DELETE" : undefined;
      if (!method) throw denied("route");
      if (req.method === "OPTIONS") {
        const headers = req.headers["access-control-request-headers"]
          ?.toLowerCase()
          .split(",")
          .map((name) => name.trim());
        if (
          !origin ||
          req.headers["access-control-request-method"] !== method ||
          headers?.some((name) => !["authorization", "x-chat-caller", "content-type"].includes(name))
        )
          throw denied("preflight");
        res.writeHead(204, {
          "Access-Control-Allow-Methods": method,
          "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Chat-Caller",
          "Cache-Control": "no-store",
        });
        return res.end();
      }
      if (req.method !== method) throw denied("method");
      if (req.headers.authorization !== undefined) throw denied("authorization");
      rate(req, time, false);
      if (capabilities) {
        if (!budget.ready()) throw unavailable("provider");
        return send(200, {
          version: 1,
          status: "ready",
          site: "climate",
          kbId: "climate",
          capabilities: ["single-kb", "sessions", "evidence"],
          snapshot,
        });
      }
      const question = questions ? await readQuestion(req) : undefined;
      const caller = req.headers["x-chat-caller"];
      const key = questions ? question?.session : path[1];
      prune(now());
      const previous = key ? sessions.get(key) : undefined;
      // Same-origin browser GETs can omit Origin. The original IAA session still requires its caller.
      const sameOriginEvidence = evidenceRoute && origin === undefined && previous?.origin === iaaOrigin;
      if (
        (key &&
          (!previous ||
            (previous.origin !== origin && !sameOriginEvidence) ||
            !handle(caller) ||
            !timingSafeEqual(Buffer.from(previous.caller), Buffer.from(caller)))) ||
        (!key && caller !== undefined)
      )
        throw denied("session");
      if (reset) {
        sessions.delete(key!);
        previous!.pending?.abort(denied("session"));
        return send(200, { status: "reset", requestId, session: key });
      }
      if (evidenceRoute) {
        const proof = previous!.evidence.get(path[2]);
        if (!proof) throw denied("evidence");
        return send(200, { status: "verified", requestId, snapshot, filters: previous!.filters, evidence: proof });
      }

      if (question!.transition) throw denied("transition");
      const requested = question!.filters;
      const filters = requested || !previous ? filtersFor(requested ?? {}, time) : previous.filters;
      const explicitCutoff = requested ? requested.asOf !== undefined : (previous?.explicitCutoff ?? false);
      if (previous && (!isDeepStrictEqual(filters, previous.filters) || explicitCutoff !== previous.explicitCutoff))
        throw denied("filters");
      if (!budget.ready()) throw unavailable("provider");
      const prior = previous?.prior ?? [];
      const lookup = sourceRows(question!.question, records, filters, prior, explicitCutoff);
      if (lookup && lookup.length > 1)
        return send(200, { status: "clarification_required", requestId, code: "ambiguous_source" });
      const comparison = comparisonRows(question!.question, records, filters, explicitCutoff);
      const direct = lookup || comparison ? undefined : browseIntent(question!.question, records);
      let rows =
        lookup ??
        comparison ??
        (direct
          ? browseRecords(question!.question, direct, records, filters, explicitCutoff)
          : retrieve(records, question!.question, filters, prior, explicitCutoff));
      const calendar = futureCalendar(question!.question)
        ? {
            kind: "events" as const,
            country: requestedCountry(question!.question, records).country,
          }
        : undefined;
      const calendarRows = calendar
        ? browseRecords(question!.question, calendar, records, filters, explicitCutoff)
        : undefined;
      if (calendarRows && !calendarRows.length)
        return send(200, { status: "insufficient_evidence", requestId, code: "no_evidence" });
      if (calendar && !rows.length && futureEventTopic(question!.question, records).length) {
        const period = eventPeriod(question!.question);
        if (period.year || period.month)
          return send(200, { status: "insufficient_evidence", requestId, code: "no_evidence" });
      }
      const eventAnswers =
        !direct && calendar && futureEventTopic(question!.question, records).length
          ? browseAnswers(question!.question, calendar, calendarRows!)
          : [];
      const needsPlan =
        !lookup && !comparison && !direct && !eventAnswers.length && needsSearchPlan(question!.question, rows, prior);
      if (!rows.length && !eventAnswers.length && !needsPlan)
        return send(200, { status: "insufficient_evidence", requestId, code: "no_evidence" });
      if (concurrent >= maxConcurrent || previous?.pending || (!previous && sessions.size + opening >= maxSessions)) {
        throw limited("concurrency");
      }
      const beforeCall = () => rate(req, now(), true);
      const controller = new AbortController();
      const disconnect = () => controller.abort();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]);
      res.once("close", disconnect);
      if (res.destroyed) controller.abort();
      concurrent++;
      if (previous) previous.pending = controller;
      else opening++;
      try {
        let browse = direct;
        let keywords: readonly string[] = [];
        if (needsPlan) {
          const plan = await searchPlan(question!.question, apiKey, budget, signal, transport, beforeCall);
          if (
            !plan ||
            ((topicalOverview(question!.question) || futureCalendar(question!.question)) && plan.intent !== "search")
          ) {
            return send(200, { status: "insufficient_evidence", requestId, code: "no_evidence" });
          }
          if (plan.intent === "search") {
            keywords = plan.keywords;
            rows = retrieve(records, question!.question, filters, prior, explicitCutoff, keywords);
          } else {
            browse = { kind: plan.intent, country: requestedCountry(question!.question, records).country };
            rows = browseRecords(question!.question, browse, records, filters, explicitCutoff);
          }
        }
        if (!rows.length && !eventAnswers.length)
          return send(200, { status: "insufficient_evidence", requestId, code: "no_evidence" });
        const results =
          lookup && sourceOnly(question!.question, lookup[0])
            ? [sourceAnswer(question!.question, lookup[0])]
            : eventAnswers.length
              ? eventAnswers
              : browse
                ? browseAnswers(question!.question, browse, rows)
                : await answer(
                    question!.question,
                    rows,
                    apiKey,
                    budget,
                    signal,
                    transport,
                    previous?.evidence.values() ?? [],
                    beforeCall,
                    keywords,
                    Boolean(comparison),
                  );
        if (res.destroyed) return;
        if (controller.signal.reason instanceof Failure) throw controller.signal.reason;
        if (signal.aborted) throw unavailable("timeout");
        if (previous && (sessions.get(key!) !== previous || previous.expires <= now())) throw denied("session");
        if (comparison && new Set(results.map(({ row }) => row.item.issue)).size !== 2)
          return send(200, { status: "insufficient_evidence", requestId, code: "no_evidence" });
        if (!results.length) return send(200, { status: "insufficient_evidence", requestId, code: "no_evidence" });
        const entry = previous ?? {
          caller: opaque(),
          origin,
          filters,
          explicitCutoff,
          expires: 0,
          evidence: new Map(),
          prior: [],
        };
        entry.prior = results.map(({ row }) => row);
        entry.evidence = new Map();
        const answers = results.map(({ text, evidence }) => {
          const proof = opaque();
          entry.evidence.set(proof, evidence);
          return { text, evidence: proof };
        });
        entry.expires = now() + sessionMs;
        const session = key ?? opaque();
        sessions.set(session, entry);
        return send(200, {
          status: "verified",
          requestId,
          snapshot,
          filters,
          session,
          answers,
          ...(results.some((result) => "generated" in result) && { assessment: "qualified" }),
          ...(!previous && { caller: entry.caller }),
        });
      } catch (error) {
        if (res.destroyed) return;
        if (controller.signal.reason instanceof Failure) throw controller.signal.reason;
        if (error instanceof BudgetLimit) throw limited("budget");
        if (error instanceof Failure) throw error;
        throw unavailable(signal.aborted ? "timeout" : "provider");
      } finally {
        res.removeListener("close", disconnect);
        concurrent--;
        if (previous) delete previous.pending;
        else opening--;
      }
    } catch (error) {
      const failure = error instanceof Failure ? error : unavailable("service");
      if (!req.complete) {
        res.setHeader("Connection", "close");
        req.resume();
      }
      send(failure.http, { status: failure.status, requestId, code: failure.code });
    }
  }
  const server = createServer(
    {
      requestTimeout: 15_000,
      headersTimeout: 8_000,
      connectionsCheckingInterval: 1000,
      keepAliveTimeout: 5000,
      maxHeaderSize: 8192,
    },
    (req, res) => {
      const requestTimer = setTimeout(() => {
        if (!req.complete) req.destroy();
      }, 5000).unref();
      res.once("close", () => clearTimeout(requestTimer));
      void route(req, res);
    },
  );
  server.maxConnections = 64;
  return server;
}

async function main() {
  const ledger = process.env.AKE_PUBLIC_LEDGER ?? "/var/lib/ake-public/budget.sqlite";
  if (!isAbsolute(ledger)) throw new Error("Budget file needs an absolute path");
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "init-ledger") {
    const baseline = process.env.AKE_PUBLIC_INITIAL_NANOUSD ?? "0";
    if (!/^\d+$/u.test(baseline)) throw new Error("Invalid initial spend");
    openBudget(ledger, Number(baseline)).close();
    return;
  }
  if (args.length) throw new Error("Unexpected command");
  const directory = process.env.AKE_PUBLIC_ARCHIVE ?? "/srv/ake/public-data";
  const secret = process.env.AKE_PUBLIC_KEY_FILE ?? "/run/secrets/anthropic_api_key";
  if (!isAbsolute(directory) || !isAbsolute(secret)) throw new Error("Archive and secret need absolute paths");
  const [archive, key] = await Promise.all([loadPublicArchive(directory), readFile(secret, "utf8")]);
  const budget = openBudget(ledger);
  const server = createPublicChat(archive, budget, key.trim());
  server.once("close", () => budget.close());
  server.on("error", () => {
    process.stderr.write("Public Climate listener failed\n");
    process.exitCode = 1;
  });
  server.listen(8787, "0.0.0.0", () => process.stdout.write("Public Climate ready on port 8787\n"));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    process.stderr.write(
      "Public Climate startup failed. Check the read-only archive and secret mounts and the initialized budget file.\n",
    );
    process.exitCode = 1;
  });
}
