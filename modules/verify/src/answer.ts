import { contentDigest, scopeDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import type { Scope } from "../../../contracts/v1/src/index.ts";
import { query_calendar } from "../../../domains/climate/src/index.ts";
import type { QueryRequest } from "../../../domains/climate/src/index.ts";
import {
  checkedScope,
  digest,
  equal,
  evidence,
  integer,
  lastDay,
  localPath,
  object,
  permitted,
  pinned,
  registry,
  requireCheck,
  VerifyError,
  visible,
  word,
} from "./evidence.ts";
import type { Citation, Location, ObservedEvidence, RegistryApproval } from "./evidence.ts";
import { assess } from "./reviewer.ts";
import type { Assertion, Reviewer, VerdictName } from "./reviewer.ts";
import { resolve } from "node:path";

type Calendar = Pick<QueryRequest, "archiveDirectory" | "catalogPath">;
type CalendarCriteria = Pick<QueryRequest, "period" | "filters">;
type CalendarReceipt = { id: string; result: Awaited<ReturnType<typeof query_calendar>> };
type Count = { id: string; criteria: CalendarCriteria; value: number; selectedIds: string[]; receiptId: string };
type Read = { receiptId: string; citation: Citation };
type DraftCitation = Read & { language?: string; url?: string };
type Narrative = Assertion & { id: string; citations: DraftCitation[] };
export type AnswerRequest = { version: 1; mode: "answer"; turnId: string; assertions: Narrative[]; counts: Count[] };
export type TurnConfig = {
  id: string;
  scope: Scope;
  trustedScope: Scope;
  approval: RegistryApproval;
  currentScope(): Scope | null;
  calendar?: Calendar;
};
type Registry = Awaited<ReturnType<typeof registry>>;

export class AnswerTurn {
  readonly id: string;
  readonly #scope: Scope;
  readonly #scopeDigest: string;
  readonly #currentScope: TurnConfig["currentScope"];
  readonly #base: string;
  readonly #approval: RegistryApproval;
  readonly #calendar: Calendar | undefined;
  readonly #registry: Registry;
  readonly #reads = new Map<string, ObservedEvidence>();
  readonly #counts = new Map<string, CalendarReceipt>();
  #revoked = false;

  constructor(config: TurnConfig, base: string, approved: Registry) {
    this.id = config.id;
    this.#scope = structuredClone(config.scope);
    this.#scopeDigest = scopeDigest(this.#scope);
    this.#currentScope = config.currentScope;
    this.#base = base;
    this.#approval = structuredClone(config.approval);
    this.#calendar = config.calendar && structuredClone(config.calendar);
    this.#registry = approved;
  }

  active() {
    if (!this.#revoked) {
      try {
        const current = this.#currentScope();
        this.#revoked = current === null || scopeDigest(current) !== this.#scopeDigest;
      } catch {
        this.#revoked = true;
      }
    }
    return !this.#revoked;
  }

  scope() {
    return structuredClone(this.#scope);
  }

  read(location: Location): Read & { fieldText: string } {
    requireCheck(this.active(), "turn_revoked");
    const source = this.#registry.sources.get(location.sourceId);
    const observed = evidence(this.#scope, source, location);
    const records = this.#registry.bySource.get(location.sourceId) ?? [];
    requireCheck(!records.length || records.some(({ access }) => visible(access, this.#scope)), "record_access");
    // This is one full authorized field read. The requested citation is a UTF-8 slice of that observation.
    const fieldText = source!.fields[location.field].text;
    const receiptId = contentDigest([this.id, this.#scopeDigest, observed.citation.id, contentDigest(fieldText)]);
    this.#reads.set(receiptId, observed);
    return structuredClone({ receiptId, citation: observed.citation, fieldText });
  }

  matchRead(reference: DraftCitation) {
    requireCheck(this.active(), "turn_revoked");
    requireCheck(object(reference) && digest(reference.receiptId), "evidence_unread");
    const observed = this.#reads.get(reference.receiptId);
    requireCheck(observed, "evidence_unread");
    requireCheck(equal(reference.citation, observed.citation), "citation_location");
    requireCheck(
      reference.url === undefined ||
        (typeof reference.url === "string" && observed.citation.locator.urls.includes(reference.url)),
      "citation_origin",
    );
    if (reference.language !== undefined) {
      try {
        requireCheck(
          word(reference.language) && Intl.getCanonicalLocales(reference.language).length === 1,
          "citation_language",
        );
      } catch {
        throw new VerifyError("citation_language");
      }
    }
    return {
      observed: structuredClone(observed),
      ...(reference.language ? { language: reference.language } : {}),
      ...(reference.url ? { url: reference.url } : {}),
    };
  }

  async #calculate(criteria: CalendarCriteria) {
    requireCheck(this.active(), "turn_revoked");
    requireCheck(this.#calendar && this.#scope.tools.includes("query_calendar"), "calendar_unavailable");
    requireCheck(visible("public", this.#scope), "calendar_access");
    requireCheck(
      object(criteria) && Object.keys(criteria).every((key) => key === "period" || key === "filters"),
      "calendar_filters",
    );
    const { archiveDirectory, catalogPath } = this.#calendar;
    const { inputRoot: catalogSha256, inputRevision, cutoff, asOf } = this.#scope;
    const approvedThrough = cutoff.kind === "history" && cutoff.through < asOf ? cutoff.through : asOf;
    let edition: QueryRequest["edition"];
    // Query_calendar accepts a single edition selector. Select the latest allowed prefix for history.
    const raw = JSON.parse(await pinned(resolve(this.#base, catalogPath), catalogSha256)) as {
      editions: { month: string; issue: string }[];
    };
    requireCheck(
      Array.isArray(raw.editions) && raw.editions.every(({ month, issue }) => lastDay(month) && word(issue)),
      "calendar_catalog",
    );
    if (cutoff.kind === "edition") {
      requireCheck(
        raw.editions.some(({ issue, month }) => issue === cutoff.ref && lastDay(month) <= approvedThrough),
        "calendar_scope",
      );
      edition = { mode: "exact", id: cutoff.ref };
    } else {
      const allowed = raw.editions.filter(({ month }) => lastDay(month) <= approvedThrough);
      requireCheck(allowed.length > 0 && allowed.every((row, index) => raw.editions[index] === row), "calendar_scope");
      edition = { mode: "as-known-by", id: allowed.at(-1)!.issue };
    }
    const result = await query_calendar(
      {
        ...criteria,
        version: 1,
        archiveDirectory,
        catalogPath,
        catalogSha256,
        reconciliationSha256: this.#approval.reconciliation.sha256,
        inputRevision,
        asOf,
        edition,
      },
      this.#base,
    );
    requireCheck(this.active(), "turn_revoked");
    requireCheck(
      result.input.outputDigests["records.jsonl"] === this.#approval.records.sha256 &&
        result.input.outputDigests["sources.jsonl"] === this.#approval.sources.sha256 &&
        result.selectedRecordIds.every((id) => {
          const record = this.#registry.records.get(id);
          return (
            record &&
            visible(record.access, this.#scope) &&
            record.sourceIds.every((sourceId) => {
              const source = this.#registry.sources.get(sourceId);
              return source && permitted(source, this.#scope);
            })
          );
        }),
      "calendar_registry",
    );
    return { id: contentDigest([this.id, this.#scopeDigest, result]), result };
  }

  async count(criteria: CalendarCriteria) {
    const receipt = await this.#calculate(structuredClone(criteria));
    this.#counts.set(receipt.id, receipt);
    return structuredClone(receipt);
  }

  async matchCount(count: Count) {
    requireCheck(this.active(), "turn_revoked");
    const recorded = this.#counts.get(count.receiptId);
    requireCheck(recorded, "query_unobserved");
    const replayed = await this.#calculate(count.criteria);
    requireCheck(replayed.id === recorded.id && equal(replayed.result, recorded.result), "query_receipt_mismatch");
    requireCheck(
      count.value === replayed.result.selectedCount && equal(count.selectedIds, replayed.result.selectedRecordIds),
      "query_selection_mismatch",
    );
    return replayed;
  }
}

export async function openAnswerTurn(config: TurnConfig, base = process.cwd()) {
  requireCheck(object(config) && word(config.id) && typeof config.currentScope === "function", "turn_config", 2);
  const { currentScope, ...data } = config;
  const captured = structuredClone(data);
  checkedScope(captured.scope, captured.trustedScope);
  requireCheck(
    !captured.calendar ||
      (object(captured.calendar) &&
        localPath(captured.calendar.archiveDirectory) &&
        localPath(captured.calendar.catalogPath)),
    "calendar_config",
    2,
  );
  const turn = new AnswerTurn(
    { ...captured, currentScope },
    base,
    await registry(captured.approval, captured.scope, base),
  );
  requireCheck(turn.active(), "turn_revoked");
  return turn;
}

function errorStatus(error: unknown): { verdict: VerdictName; reason: string } {
  const reason = error instanceof VerifyError ? error.code : "observation_unavailable";
  return {
    reason,
    verdict: [
      "turn_revoked",
      "turn_unavailable",
      "evidence_unread",
      "query_unobserved",
      "calendar_unavailable",
      "observation_unavailable",
      "input_unavailable",
    ].includes(reason)
      ? "unavailable"
      : "unsupported",
  };
}

export async function reviewAnswer(
  request: AnswerRequest,
  turn: AnswerTurn | undefined,
  reviewer: Reviewer | undefined,
) {
  requireCheck(
    word(request.turnId) &&
      Array.isArray(request.assertions) &&
      Array.isArray(request.counts) &&
      request.assertions.every(
        (row) =>
          object(row) &&
          word(row.id) &&
          word(row.text) &&
          Array.isArray(row.citations) &&
          (row.language === undefined || word(row.language)) &&
          (row.dimensions === undefined || (object(row.dimensions) && Object.values(row.dimensions).every(word))),
      ) &&
      request.counts.every(
        (row) =>
          object(row) &&
          word(row.id) &&
          integer(row.value) &&
          digest(row.receiptId) &&
          Array.isArray(row.selectedIds) &&
          row.selectedIds.every(digest),
      ),
    "answer_request",
    2,
  );
  const entries = [...request.assertions, ...request.counts];
  requireCheck(new Set(entries.map(({ id }) => id)).size === entries.length && entries.length, "answer_ids", 2);
  const verdicts = [];
  const acceptedAnswers = [];
  const reads = new Map<string, object>();
  const current = turn instanceof AnswerTurn && turn.id === request.turnId ? turn : undefined;
  for (const draft of request.assertions) {
    const { id, text, language, dimensions } = draft;
    try {
      requireCheck(current, "turn_unavailable");
      requireCheck(draft.citations.length, "evidence_unread");
      const observations = draft.citations.map((reference) => current.matchRead(reference));
      requireCheck(
        new Set(observations.map(({ observed }) => observed.citation.id)).size === observations.length,
        "duplicate_citation",
      );
      for (const [index, { observed }] of observations.entries()) {
        const { receiptId } = draft.citations[index];
        reads.set(receiptId, {
          receiptId,
          turnId: current.id,
          citationId: observed.citation.id,
          sourceDigest: observed.citation.sourceDigest,
          field: observed.citation.field,
          bytes: Buffer.byteLength(observed.block.source.fields[observed.citation.field].text),
          sha256: sha256(observed.block.source.fields[observed.citation.field].text),
        });
      }
      const statement = { text, ...(dimensions ? { dimensions } : {}), ...(language ? { language } : {}) };
      const result = await assess(current.scope(), reviewer, statement, observations);
      requireCheck(current.active(), "turn_revoked");
      verdicts.push({ id, kind: "narrative", ...result });
      if (result.verdict === "supported")
        acceptedAnswers.push({
          id,
          kind: "narrative",
          ...statement,
          citations: observations.map(({ observed, ...details }) => ({ ...observed.citation, ...details })),
        });
    } catch (error) {
      verdicts.push({ id, kind: "narrative", ...errorStatus(error), references: [], requestDigest: null });
    }
  }
  for (const count of request.counts) {
    try {
      requireCheck(current, "turn_unavailable");
      const { id: receiptId, result } = await current.matchCount(count);
      const {
        input,
        localDay,
        edition,
        period,
        filters,
        periodTotals,
        categoryTotals,
        selectedCount,
        selectedRecordIds,
        selectedNativeKeys,
      } = result;
      const calculation = {
        input,
        localDay,
        edition,
        period,
        filters,
        periodTotals,
        categoryTotals,
        selectedCount,
        selectedRecordIds,
        selectedNativeKeys,
        receiptId,
      };
      reads.set(receiptId, { ...calculation, turnId: current.id });
      acceptedAnswers.push({ id: count.id, kind: "count", value: selectedCount, calculation });
      verdicts.push({
        id: count.id,
        kind: "count",
        verdict: "supported",
        reason: "reproduced_full_selection",
        references: [],
        requestDigest: null,
        receiptId,
      });
    } catch (error) {
      verdicts.push({ id: count.id, kind: "count", ...errorStatus(error), references: [], requestDigest: null });
    }
  }
  // Authorization can change while a later assertion or count is awaiting its independent check.
  if (!current?.active()) {
    acceptedAnswers.length = 0;
    reads.clear();
    for (const verdict of verdicts) {
      Object.assign(verdict, {
        verdict: "unavailable",
        reason: current ? "turn_revoked" : "turn_unavailable",
        references: [],
        requestDigest: null,
      });
    }
  }
  const failed = verdicts.some(({ verdict }) => verdict !== "supported");
  return {
    status: failed ? ("failed" as const) : ("ok" as const),
    coverage: { assertions: request.assertions.length, counts: request.counts.length },
    rows: {
      "corrections.jsonl": [],
      "escalations.jsonl": verdicts.filter((row) => row.verdict !== "supported"),
      "verdicts.jsonl": verdicts,
      "reviewed-questions.jsonl": [],
      "read-receipts.jsonl": [...reads.values()],
      "accepted-answers.jsonl": acceptedAnswers,
    },
  };
}
