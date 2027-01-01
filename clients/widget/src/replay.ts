import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Capabilities, EffectiveFilters, Filters, Question, Reference, Snapshot } from "./index.ts";

export const questions = {
  climate: "What published example data is available?",
  larkspur: "What do the published claims figures show?",
  chineseClimate: "有哪些已发布的示例数据？",
  chineseLarkspur: "已发布的理赔数据说明了什么？",
  followUp: "What does it say?",
};

const records = {
  climate: {
    text: "The synthetic climate bulletin records a 14-day reporting window.",
    historical: "The June climate bulletin lists a 10-day reporting window.",
    correction: "The corrected climate bulletin records a 12-day reporting window.",
    conflicting: "The alternate climate bulletin reports an 11-day window.",
    chinese: "合成气候简报记录了十四天的报告期。",
    kind: "bulletin",
    dimension: "region",
    source: "global",
  },
  larkspur: {
    text: "The Larkspur claims brief reports a median settlement time of 18 days.",
    historical: "The June Larkspur claims brief reports a 20-day median settlement time.",
    correction: "The corrected Larkspur claims brief records a median of 16 days.",
    conflicting: "Pine Ward Research reports a median settlement time of 21 days.",
    chinese: "虚构的云雀互助理赔简报显示，结案时间的中位数为十八天。",
    kind: "brief",
    dimension: "source",
    source: "Larkspur Survey Office",
  },
};

const publications = [
  { edition: "2025-07", publishedOn: "2025-07-31" },
  { edition: "2025-06", publishedOn: "2025-06-30" },
];

export type DemoSite = keyof typeof records;
export type Mode =
  | "healthy"
  | "outage"
  | "provider"
  | "draft"
  | "unsafe"
  | "linked"
  | "quota"
  | "quota-all"
  | "corrected"
  | "revoked"
  | "revoked-source"
  | "race"
  | "clarify"
  | "conflict"
  | "delayed-evidence"
  | "wrong-scope";
export const demoSites = ["climate", "larkspur"] as const;

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const handle = (value: string) => hash(value).slice(0, 48);
type Turn = {
  caller: string;
  snapshot: Snapshot;
  filters: EffectiveFilters;
  entries: Map<string, { quote: string; edition: string }>;
};
type Seen = { site: DemoSite; method: string; operation: string; question?: Question; caller: boolean };

export function replay() {
  const modes: Record<DemoSite, Mode> = { climate: "healthy", larkspur: "healthy" };
  const sessions = { climate: new Map<string, Turn>(), larkspur: new Map<string, Turn>() };
  const seen: Seen[] = [];
  let counter = 0;
  let releaseDelay: (() => void) | undefined;

  async function respond(site: DemoSite, operation: string, request: IncomingMessage, response: ServerResponse) {
    const requestId = handle("request" + ++counter);
    const data = records[site];
    const mode = modes[site];
    const method = request.method ?? "";
    const caller = request.headers["x-chat-caller"];
    const seenRequest: Seen = { site, method, operation, caller: typeof caller === "string" };
    seen.push(seenRequest);
    function send(status: number, body: object) {
      response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      response.end(JSON.stringify(body));
    }
    const failure = (http: number, status: string, code = status) => send(http, { status, code, requestId });
    if (mode === "outage") return failure(503, "unavailable");
    if (mode === "provider") return failure(503, "unavailable", "provider");
    if (mode === "revoked") return failure(503, "unavailable", "current_scope");
    if (mode === "quota-all" || (mode === "quota" && operation !== "capabilities")) return failure(429, "rate_limited");
    const version =
      mode === "race" && operation === "questions"
        ? 2
        : ["corrected", "revoked-source", "delayed-evidence"].includes(mode)
          ? 2
          : 1;
    const snapshot: Snapshot = {
      kbId: site,
      version,
      inputRevision: site + "-fixture-" + version,
      candidateDigest: hash(site + "-publication-" + version),
      arm: "A",
    };
    if (operation === "capabilities" && method === "GET") {
      return send(200, {
        version: 1,
        status: "ready",
        site,
        kbId: site,
        capabilities: ["single-kb", "sessions", "evidence"],
        snapshot,
      } satisfies Capabilities);
    }

    const oldId = operation.split("/")[1];
    if (oldId) {
      const turn = sessions[site].get(oldId);
      if (!turn || turn.caller !== caller) return failure(403, "denied", "session");
      if (method === "DELETE" && operation.startsWith("sessions/")) {
        sessions[site].delete(oldId);
        return send(200, { status: "reset", requestId, session: oldId });
      }
      if (method === "GET" && operation.startsWith("evidence/")) {
        if (mode === "revoked-source") return failure(403, "denied", "evidence");
        if (turn.snapshot.version !== version) return failure(403, "denied", "transition");
        const entry = turn.entries.get(operation.split("/")[2]);
        if (!entry) return failure(403, "denied", "evidence");
        const { quote, edition } = entry;
        if (mode === "delayed-evidence")
          await new Promise<void>((done) => {
            releaseDelay = done;
          });
        const sourceId = hash(site + "-source-" + edition);
        const reference: Reference = {
          sourceId,
          sourceDigest: hash(sourceId),
          edition,
          field: "text",
          start: 0,
          end: Buffer.byteLength(quote),
          quoteSha256: hash(quote),
        };
        const approvedUrl =
          mode === "unsafe"
            ? "javascript:globalThis.executed = true"
            : mode === "linked"
              ? "https://evidence.example/approved-record"
              : undefined;
        return send(200, {
          status: "verified",
          requestId,
          snapshot,
          filters: turn.filters,
          evidence: { reference, quote, ...(approvedUrl ? { approvedUrl, page: 7 } : {}) },
        });
      }
      return failure(400, "invalid");
    }

    if (operation !== "questions" || method !== "POST") return failure(404, "invalid");
    try {
      let bytes = 0;
      const parts = [];
      for await (const chunk of request) {
        const buffer = Buffer.from(chunk);
        bytes += buffer.length;
        if (bytes > 8192) return failure(413, "invalid");
        parts.push(buffer);
      }
      const question = JSON.parse(Buffer.concat(parts).toString("utf8")) as Question;
      seenRequest.question = question;
      if (typeof question.question !== "string") return failure(400, "invalid");
      const previous = question.session ? sessions[site].get(question.session) : undefined;
      if (question.session && (!previous || previous.caller !== caller)) return failure(403, "denied", "session");
      const changed = previous && previous.snapshot.version !== version;
      if (Boolean(changed) !== Boolean(question.transition)) return failure(403, "denied", "transition");
      if (mode === "draft")
        return send(200, { status: "draft", snapshot, answers: [{ text: "UNVERIFIED DRAFT SENTINEL" }] });
      if (mode === "clarify") return failure(200, "clarification_required");
      const selected: Filters | EffectiveFilters = question.filters ?? previous?.filters ?? {};
      const asOf = selected.asOf ?? publications[0].publishedOn;
      const publication = publications.find(
        ({ edition, publishedOn }) => publishedOn <= asOf && (!selected.edition || edition === selected.edition),
      );
      if (!publication) return failure(200, "insufficient_evidence");
      const filters: EffectiveFilters = {
        edition: publication.edition,
        asOf,
        visibility: ["public"],
        recordKinds: selected.recordKinds ?? [data.kind],
        dimensions: selected.dimensions ?? { [data.dimension]: [data.source] },
      };
      if (
        mode === "revoked-source" ||
        !filters.recordKinds.includes(data.kind) ||
        !filters.dimensions[data.dimension]?.includes(data.source)
      )
        return failure(200, "insufficient_evidence");
      const historical = publication.edition === "2025-06";
      const malicious = "Published text [unsafe](javascript:alert(1)) <img src=x onerror=globalThis.executed=true>";
      const chinese = question.question === questions.chineseClimate || question.question === questions.chineseLarkspur;
      const quote = historical
        ? data.historical
        : mode === "unsafe"
          ? malicious
          : version === 2
            ? data.correction
            : chinese
              ? data.chinese
              : data.text;
      const entries = [quote];
      if (mode === "conflict" && !historical) entries.push(data.conflicting);
      const validSession = previous && !changed;
      const session = validSession ? question.session! : handle("session" + requestId);
      const owner = previous?.caller ?? handle("caller" + requestId);
      const answers = entries.map((text, index) => ({ text, evidence: handle("evidence" + requestId + index) }));
      sessions[site].set(session, {
        caller: owner,
        snapshot,
        filters,
        entries: new Map(
          answers.map(({ evidence, text }) => [evidence, { quote: text, edition: publication.edition }]),
        ),
      });
      if (changed) sessions[site].delete(question.session!);
      return send(200, {
        status: "verified",
        requestId,
        snapshot,
        filters: mode === "wrong-scope" ? { ...filters, edition: "2026-01" } : filters,
        session,
        ...(previous ? {} : { caller: owner }),
        answers,
        ...(mode === "conflict" ? { assessment: "conflicting" } : historical ? { assessment: "qualified" } : {}),
      });
    } catch {
      return failure(400, "invalid");
    }
  }

  return {
    respond,
    setMode: (site: DemoSite, mode: Mode) => {
      modes[site] = mode;
    },
    seen,
    completeEvidence: () => {
      releaseDelay?.();
      releaseDelay = undefined;
    },
  };
}
