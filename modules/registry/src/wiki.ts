import { contentDigest } from "../../../contracts/v1/src/index.ts";
import type { Visible } from "../../../contracts/v1/src/index.ts";
import { day, identifier, object, text } from "./policy.ts";
import type { ResolvedScope, WikiClaim, WikiClaimRef, WikiPage, WikiSourceRef } from "./types.ts";

const sorted = (values: string[]) => [...new Set(values)].sort();
const tokens = (value: string) =>
  value
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

function eligible(ref: WikiSourceRef, resolved: ResolvedScope, visibility: Visible[], editions: ReadonlySet<string>) {
  return (
    object(ref) &&
    identifier(ref.id) &&
    day(ref.day) &&
    editions.has(ref.edition) &&
    (ref.access === "public" || ref.access === "restricted") &&
    visibility.includes(ref.access) &&
    ref.day <= resolved.timeBasis.asOf &&
    ref.day <= resolved.timeBasis.through &&
    (resolved.filters.edition === null || ref.edition === resolved.filters.edition)
  );
}

export function eligibleClaims(
  page: unknown,
  resolved: ResolvedScope,
  visibility: Visible[],
  editions: ReadonlySet<string>,
) {
  if (!object(page) || !identifier(page.id) || !Array.isArray(page.claims)) return [];
  const claims: WikiClaimRef[] = page.claims;
  const ids = claims.flatMap((claim) => (object(claim) && identifier(claim.id) ? [claim.id] : []));
  if (new Set(ids).size !== ids.length) return [];
  const allowed = claims.filter(
    (claim) =>
      eligible(claim, resolved, visibility, editions) &&
      resolved.filters.recordKinds.includes(claim.kind) &&
      object(claim.dimensions) &&
      Object.entries(resolved.filters.dimensions).every(
        ([key, values]) => Object.hasOwn(claim.dimensions, key) && values.includes(claim.dimensions[key]),
      ) &&
      Array.isArray(claim.sources) &&
      claim.sources.length > 0 &&
      claim.sources.every((source) => eligible(source, resolved, visibility, editions)) &&
      new Set(claim.sources.map(({ id }) => id)).size === claim.sources.length,
  );
  return allowed.sort((left, right) => (left.id < right.id ? -1 : 1));
}

function canProject(claim: unknown, ref: WikiClaimRef): claim is WikiClaim {
  return (
    object(claim) &&
    text(claim.title) &&
    text(claim.summary) &&
    text(claim.text) &&
    Array.isArray(claim.aliases) &&
    claim.aliases.every(text) &&
    Array.isArray(claim.citations) &&
    claim.citations.length > 0 &&
    claim.citations.every(
      (citation) =>
        object(citation) && identifier(citation.id) && ref.sources.some(({ id }) => id === citation.sourceId),
    )
  );
}

export function projectPage(
  kbId: string,
  pageId: string,
  allowed: WikiClaimRef[],
  claims: readonly WikiClaim[],
  question: string,
): WikiPage | undefined {
  if (!Array.isArray(claims) || claims.length !== allowed.length || !claims.every(object)) return;
  const byId = new Map(claims.map((claim) => [claim.id, claim]));
  const safe: WikiClaim[] = [];
  for (const ref of allowed) {
    const claim = byId.get(ref.id);
    if (!claim || !canProject(claim, ref)) return;
    safe.push(claim);
  }
  const query = [...new Set(tokens(question))];
  const score = safe.reduce((sum, claim) => {
    const searchable = new Set(tokens([claim.title, ...claim.aliases, claim.summary, claim.text].join(" ")));
    return sum + query.filter((word) => searchable.has(word)).length;
  }, 0);
  if (!score) return;
  return {
    id: contentDigest([kbId, pageId]),
    title: safe[0].title,
    summary: safe.map(({ summary }) => summary).join("\n"),
    aliases: sorted(safe.flatMap(({ aliases }) => aliases)),
    count: safe.length,
    score,
    snippets: safe.map(({ text }) => text),
    citations: safe.flatMap(({ citations }) => citations.map(({ id, sourceId }) => ({ id, sourceId }))),
  };
}
