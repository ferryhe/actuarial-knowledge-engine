import { contentDigest } from "../../../contracts/v1/src/index.ts";
import type { Claim, EvidenceSpan, Source } from "../../../contracts/v1/src/index.ts";
import { climateProfile } from "../../../domains/climate/src/index.ts";
import {
  calendarDate,
  climateNamespace,
  fieldInScope,
  latestDay,
  locator,
  meta,
  quote,
  requireInput,
  sorted,
} from "./input.ts";
import type { Inputs } from "./input.ts";

export const normalized = (text: string) => text.trim().normalize("NFC").replace(/\s+/gu, " ").toLowerCase();

export const escape = (phrase: string) => phrase.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
export const mentions = (phrase: string, text: string) =>
  new RegExp("(?:^|[^\\p{L}\\p{N}])" + escape(normalized(phrase)) + "(?=$|[^\\p{L}\\p{N}])", "u").test(
    normalized(text),
  );

export function citation(inputs: Inputs, source: Source, field: string, start: number, end: number) {
  const origin = {
    kbId: source.kbId,
    scopeDigest: inputs.anchors.scopeDigest,
    sourceId: source.id,
    sourceDigest: source.digest,
    field,
    start,
    end,
  };
  return {
    ...origin,
    id: contentDigest(origin),
    quote: quote(source, field, start, end),
    edition: source.edition,
    revision: source.revision,
    locator: locator(source),
  };
}

export function cited(inputs: Inputs, span: EvidenceSpan) {
  return citation(inputs, inputs.permitted.get(span.sourceId)!, span.field, span.start, span.end);
}

export function claimEvidence(inputs: Inputs, claim: Claim) {
  return [...claim.evidenceIds].sort().map((id) => cited(inputs, inputs.evidence.get(id)!));
}

export const rowId = <T extends object>(row: T) => ({ ...row, id: contentDigest(row) });
export const details = (claim: Claim) => meta(claim).details as Record<string, unknown>;
const known = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "" && !/^(?:unknown|n\/a|未明确|未知)$/iu.test(value.trim());

export function identities(inputs: Inputs) {
  const names = new Map<string, Set<string>>();
  const aliases = new Map<string, Set<string>>();
  const put = (index: Map<string, Set<string>>, text: string, id: string) => {
    const key = normalized(text);
    const matches = index.get(key) ?? new Set<string>();
    matches.add(id);
    index.set(key, matches);
  };
  const entries = [...inputs.anchors.entities];
  for (const [short, names] of Object.entries(climateProfile.sources)) {
    const approved = entries.filter(({ name }) => names.some((full) => normalized(full) === normalized(name)));
    if (approved.length === 1) {
      for (const entry of [short, ...names]) put(aliases, entry, approved[0].id);
    } else if (!approved.length) {
      const id = contentDigest([inputs.identity.kbId, "climate-entity", names[0]]);
      entries.push({ id, name: names[0], aliases: [short, ...names.slice(1)] });
    } else {
      for (const anchor of approved) put(aliases, short, anchor.id);
    }
  }
  for (const anchor of entries) {
    put(names, anchor.name, anchor.id);
    for (const alias of anchor.aliases) put(aliases, alias, anchor.id);
  }
  const matches = (term: string) => {
    const key = normalized(term);
    return new Set([...(names.get(key) ?? []), ...(aliases.get(key) ?? [])]);
  };
  const terms = [...new Set([...names.keys(), ...aliases.keys()])].sort();

  function identify(term: unknown, context: string[] = []) {
    if (!known(term)) return;
    const ids = matches(term);
    if (ids.size === 1) return [...ids][0];
    if (!ids.size) return;
    const explicit = new Set(
      entries.filter(({ id, name }) => ids.has(id) && context.some((text) => mentions(name, text))).map(({ id }) => id),
    );
    if (explicit.size === 1) return [...explicit][0];
  }

  function sharedNames(term: string) {
    const ids = matches(term);
    return ids.size > 1 ? entries.filter(({ id }) => ids.has(id)).map(({ name }) => name) : [];
  }

  function onlyNamed(statement: string) {
    const names = terms.filter((label) => mentions(label, statement));
    const found = new Set(names.map((label) => identify(label, [statement])));
    if (found.size === 1) return [...found][0];
  }

  return { identify, matches, sharedNames, terms, onlyNamed };
}

export function linkDraft(inputs: Inputs, { identify, onlyNamed } = identities(inputs)) {
  const { kbId, scope } = inputs.identity;
  const claims = sorted([...inputs.claims.values()]);
  const revisions = new Map<string, ReturnType<typeof recordRevision>>();
  const relations = [];
  const conflicts = [];
  const supersession = new Map<string, Set<string>>();
  const reviewed = new Map<string, { newer: string; older: string }>();
  const relatedVersions = new Map<string, Set<string>>();
  const recordIdByClaim = new Map(
    claims.map((claim) => [claim.id, inputs.bySource.get(String(meta(claim).sourceId))?.id]),
  );

  function recordRevision(id: string) {
    const record = inputs.records.get(id);
    const source = record && inputs.permitted.get(record.sourceIds[0]);
    if (!record || !source) return;
    const field = ["labels", "title", "text"].find(
      (field) => fieldInScope(source, field, scope) && source.fields[field].text.length,
    );
    if (!field) return;
    const archive = record.extensions?.[climateNamespace];
    return {
      recordId: id,
      sourceId: source.id,
      revision: record.revision,
      edition: source.edition,
      recordedAsOf: source.date,
      date: record.date,
      eventPeriod: archive?.eventPeriod ?? null,
      evidence: citation(inputs, source, field, 0, Buffer.byteLength(source.fields[field].text)),
    };
  }

  for (const group of inputs.groups) {
    for (let i = 1; i < group.recordIds.length; i++) {
      const older = group.recordIds[i - 1];
      const newer = group.recordIds[i];
      reviewed.set(newer + "/" + older, { newer, older });
    }
  }
  for (const edge of inputs.anchors.replacements) {
    requireInput(edge.kbId === kbId, "cross_kb_replacement");
    requireInput(inputs.records.has(edge.older) && inputs.records.has(edge.newer), "unknown_replacement_record");
    requireInput(recordRevision(edge.older) && recordRevision(edge.newer), "replacement_out_of_scope");
    reviewed.set(edge.newer + "/" + edge.older, { newer: edge.newer, older: edge.older });
  }
  for (const { newer, older } of reviewed.values()) {
    const edges = supersession.get(newer) ?? new Set<string>();
    edges.add(older);
    supersession.set(newer, edges);
  }

  function reaches(from: string, to: string, validatedOnly = true): boolean {
    const queue = [...(supersession.get(from) ?? [])];
    const seen = new Set<string>();
    while (queue.length) {
      const id = queue.pop()!;
      if (validatedOnly && !revisions.get(id)) continue;
      if (id === to) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      for (const next of supersession.get(id) ?? []) queue.push(next);
    }
    return false;
  }

  for (const [newer] of supersession) requireInput(!reaches(newer, newer, false), "cyclic_replacement");
  for (const { newer, older } of reviewed.values()) {
    if (!revisions.has(older)) revisions.set(older, recordRevision(older));
    if (!revisions.has(newer)) revisions.set(newer, recordRevision(newer));
    const oldRevision = revisions.get(older);
    const newRevision = revisions.get(newer);
    if (!oldRevision || !newRevision) continue;
    const date = (revision: NonNullable<typeof newRevision>) =>
      revision.recordedAsOf.status === "known" ? latestDay(revision.recordedAsOf.value)! : "";
    requireInput(date(oldRevision) <= date(newRevision), "replacement_date_order");
    for (const [sourceId, revision] of [
      [newRevision.sourceId, oldRevision.sourceId],
      [oldRevision.sourceId, newRevision.sourceId],
    ]) {
      const otherVersions = relatedVersions.get(sourceId) ?? new Set<string>();
      otherVersions.add(revision);
      relatedVersions.set(sourceId, otherVersions);
    }
    relations.push(
      rowId({
        kbId,
        predicate: "supersedes",
        subjectId: newer,
        objectId: older,
        newer: newRevision,
        older: oldRevision,
        publication: "proposed",
      }),
    );
  }

  const supersedes = (newer: string, older: string) => !!revisions.get(newer) && reaches(newer, older);

  const groups = new Map<
    string,
    { basis: Record<string, string>; claim: Claim; value: string; comparison: string }[]
  >();
  const sourcesBySubject = new Map<string, Map<string, Set<string>>>();
  for (const claim of claims) {
    const { kind, role, status, sourceId } = meta(claim);
    const fields = details(claim);
    // Route by reviewed identity and field names. Values and evidence are checked after charging the batch.
    const named = fields.subject ?? fields.instrument;
    const routedSubject = known(named) ? identify(named, [claim.text]) : onlyNamed(claim.text);
    if (routedSubject) {
      const subjectFields = sourcesBySubject.get(routedSubject) ?? new Map<string, Set<string>>();
      for (const key of Object.keys(fields)) {
        const sources = subjectFields.get(key) ?? new Set<string>();
        sources.add(String(sourceId));
        subjectFields.set(key, sources);
      }
      sourcesBySubject.set(routedSubject, subjectFields);
    }
    if (kind === "entity") {
      const entity = identify(fields.name);
      if (entity)
        relations.push(
          rowId({
            kbId,
            predicate: "identifies",
            subjectId: claim.id,
            objectId: entity,
            asOf: claim.date,
            evidence: claimEvidence(inputs, claim),
            publication: "proposed",
          }),
        );
    }
    if (kind === "relation") {
      const subject = identify(fields.subject);
      const object = identify(fields.object);
      if (subject && object && known(fields.predicate) && !/supersed|replac/iu.test(fields.predicate)) {
        relations.push(
          rowId({
            kbId,
            predicate: fields.predicate,
            subjectId: subject,
            objectId: object,
            claimId: claim.id,
            asOf: claim.date,
            evidence: claimEvidence(inputs, claim),
            publication: "proposed",
          }),
        );
      }
    }

    // shortcut: compare only explicitly qualified values, extend when the schema supplies typed measurement bases.
    let value = fields.value;
    let comparison: string | undefined;
    let basis: Record<string, unknown> | undefined;
    if (
      kind === "metric" &&
      known(value) &&
      /^[+-]?\d+(?:\.\d+)?$/u.test(value) &&
      Number.isFinite(Number(value)) &&
      ["measured", "observed", "estimated", "projected", "modelled"].includes(String(status))
    ) {
      const dimensions = [
        "metric",
        "units",
        "denominator",
        "geography",
        "population",
        "period",
        "baseline",
        "scenario",
      ];
      if (dimensions.every((key) => known(fields[key]))) {
        basis = { ...fields, role, status };
        delete basis.value;
        value = String(Number(value));
      }
    } else if (kind === "claim" && /close|deadline|effective|adopt|in-force/iu.test(String(role))) {
      const issuer = identify(fields.issuer);
      const instrument = identify(fields.instrument);
      if (issuer && instrument && known(fields.jurisdiction)) {
        const { endpoint, issuer: _issuer, instrument: _instrument, status: _detailStatus, ...context } = fields;
        if (known(endpoint) && known(status)) {
          comparison = calendarDate(endpoint);
          if (comparison) {
            basis = { ...context, issuer, instrument, role, status };
            value = endpoint;
          }
        }
        if (!basis && ["proposed", "consultative", "adopted", "in-force"].includes(String(status))) {
          basis = { ...context, issuer, instrument, role };
          value = status;
        }
      }
    }
    if (!basis || !known(value) || claim.date.status !== "known" || !Object.values(basis).every(known)) continue;
    const normalizedBasis = Object.fromEntries(Object.entries(basis).map(([key, v]) => [key, normalized(v as string)]));
    const key = contentDigest([kind, normalizedBasis]);
    const group = groups.get(key) ?? [];
    group.push({ basis: normalizedBasis, claim, value, comparison: comparison ?? value });
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    for (const [index, left] of group.entries()) {
      for (const right of group.slice(index + 1)) {
        const a = recordIdByClaim.get(left.claim.id);
        const b = recordIdByClaim.get(right.claim.id);
        if (left.comparison === right.comparison || (a && b && (supersedes(a, b) || supersedes(b, a)))) continue;
        const sides = [left, right].map(({ claim, value }) => ({
          claimId: claim.id,
          value,
          asOf: claim.date,
          evidence: claimEvidence(inputs, claim),
        }));
        conflicts.push(rowId({ kbId, kind: "draft_disagreement", basis: left.basis, sides }));
      }
    }
  }
  return { relations: sorted(relations), conflicts: sorted(conflicts), relatedVersions, supersedes, sourcesBySubject };
}
