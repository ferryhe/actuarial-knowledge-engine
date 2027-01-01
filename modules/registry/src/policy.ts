import { contentDigest } from "../../../contracts/v1/src/index.ts";
import type {
  ApprovedDescriptors,
  Dimensions,
  Permissions,
  Profile,
  RegistryPolicy,
  ResolveRequest,
  ResolvedScope,
} from "./types.ts";

export class RegistryError extends Error {
  readonly status: "invalid" | "denied";
  constructor(status: "invalid" | "denied", reason: string) {
    super(reason);
    this.status = status;
  }
}

export function check(value: unknown, status: RegistryError["status"], reason: string): asserts value {
  if (!value) throw new RegistryError(status, reason);
}

export const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value));
export const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z0-9][a-z0-9._:-]{0,127}$/iu.test(value);
export const text = (value: unknown): value is string =>
  typeof value === "string" && value.isWellFormed() && value.trim().length > 0;
const hash = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const visible = (value: unknown): value is "public" | "restricted" => value === "public" || value === "restricted";
export const authorization = (value: unknown) => value === "public" || value === "local" || value === "token";
const mode = (value: unknown) => value === "candidate" || value === "published";
const positive = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const list = (value: unknown, test: (item: unknown) => boolean) =>
  Array.isArray(value) &&
  value.every(test) &&
  Object.keys(value).length === value.length &&
  new Set(value).size === value.length;
const map = (value: unknown, test: (item: unknown) => boolean) =>
  object(value) && Object.entries(value).every(([key, item]) => identifier(key) && test(item));
const dimensions = (value: unknown) => map(value, (item) => list(item, identifier));
const subset = <T>(list: readonly T[], allowed: readonly T[]) => list.every((item) => allowed.includes(item));
const intersect = <T extends string>(first: readonly T[], ...rest: readonly T[][]): T[] =>
  first.filter((item) => rest.every((values) => values.includes(item))).sort();
const earlier = (a: string, b: string) => (a < b ? a : b);

export function day(value: unknown): value is string {
  if (typeof value !== "string" || !/^(?!0000)\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function parseRequest(value: unknown): ResolveRequest {
  check(
    object(value) &&
      Object.keys(value).every((key) =>
        ["version", "kbId", "revision", "asOf", "edition", "recordKinds", "dimensions", "tools", "visibility"].includes(
          key,
        ),
      ) &&
      value.version === 1 &&
      day(value.asOf) &&
      [value.kbId, value.revision, value.edition].every((item) => item === undefined || identifier(item)) &&
      [value.recordKinds, value.tools].every((item) => item === undefined || list(item, identifier)) &&
      (value.dimensions === undefined || dimensions(value.dimensions)) &&
      (value.visibility === undefined || list(value.visibility, visible)),
    "invalid",
    "request",
  );
  return structuredClone(value) as ResolveRequest;
}

function checkProfile(profile: Profile, approved: ApprovedDescriptors) {
  check(
    object(profile) &&
      identifier(profile.id) &&
      identifier(profile.kbId) &&
      positive(profile.version) &&
      identifier(profile.adapterId) &&
      list(profile.recordKinds, identifier) &&
      profile.recordKinds.length &&
      map(profile.aliases, (item) => list(item, text)) &&
      map(profile.fieldSemantics, text) &&
      object(profile.domainRules) &&
      identifier(profile.domainRules.id) &&
      object(profile.domainRules.settings) &&
      list(profile.tools, identifier) &&
      object(profile.languages) &&
      identifier(profile.languages.default) &&
      list(profile.languages.supported, identifier) &&
      profile.languages.supported.includes(profile.languages.default) &&
      identifier(profile.evaluationSet) &&
      dimensions(profile.dimensions) &&
      object(profile.limits) &&
      [profile.limits.pages, profile.limits.claims, profile.limits.questionChars].every(positive),
    "denied",
    "profile_policy",
  );
  check(
    approved.adapters.includes(profile.adapterId) &&
      approved.rules.includes(profile.domainRules.id) &&
      approved.evaluations.includes(profile.evaluationSet) &&
      profile.tools.every((id) => Object.hasOwn(approved.tools, id) && ["wiki", "domain"].includes(approved.tools[id])),
    "denied",
    "unapproved_descriptor",
  );
}

const permissionOptionals = [
  "edition",
  "recordKinds",
  "dimensions",
  "outbound",
] as const satisfies readonly (keyof Permissions)[];

function omitUnset<T extends object>(value: T, fields: readonly (keyof T)[]): T {
  const copy = { ...value };
  for (const field of fields) {
    if (copy[field] === undefined) delete copy[field];
  }
  Object.setPrototypeOf(copy, Object.getPrototypeOf(value));
  return copy;
}

function checkPermissions(value: Permissions) {
  check(
    object(value) &&
      day(value.latestAsOf) &&
      (value.edition === undefined || identifier(value.edition)) &&
      list(value.visibility, visible) &&
      list(value.tools, identifier) &&
      (value.recordKinds === undefined || list(value.recordKinds, identifier)) &&
      (value.dimensions === undefined || dimensions(value.dimensions)) &&
      (value.outbound === undefined ||
        (Array.isArray(value.outbound) &&
          value.outbound.every((rule) => object(rule) && identifier(rule.provider) && list(rule.access, visible)) &&
          new Set(value.outbound.map(({ provider }) => provider)).size === value.outbound.length)),
    "denied",
    "invalid_policy",
  );
}

function requested<T extends string>(values: T[] | undefined, allowed: T[], reason: string): T[] {
  check(values === undefined || subset(values, allowed), "denied", reason);
  return values === undefined ? allowed : [...values].sort();
}

function effectiveDimensions(profile: Dimensions, site: Dimensions, grant: Dimensions, input: Dimensions) {
  for (const field of [site, grant, input]) {
    check(
      Object.keys(field).every((key) => Object.hasOwn(profile, key)),
      "denied",
      "filter_scope",
    );
  }
  return Object.fromEntries(
    Object.entries(profile).map(([key, defaults]) => {
      const bound = intersect(
        defaults,
        Object.hasOwn(site, key) ? site[key] : defaults,
        Object.hasOwn(grant, key) ? grant[key] : defaults,
      );
      return [key, requested(Object.hasOwn(input, key) ? input[key] : undefined, bound, "filter_scope")];
    }),
  );
}

export function resolvePolicy(
  policy: RegistryPolicy,
  value: ResolveRequest,
  approved: ApprovedDescriptors,
  invalidate: (kbId: string, revision: string) => void,
) {
  const { site, principal } = policy;
  check(
    identifier(site.id) &&
      identifier(site.kbId) &&
      identifier(site.activeRevision) &&
      (site.allowedRevisions === undefined || list(site.allowedRevisions, identifier)) &&
      identifier(principal.id) &&
      authorization(principal.authorization) &&
      identifier(principal.role) &&
      Array.isArray(policy.revisions) &&
      Array.isArray(principal.grants) &&
      Array.isArray(policy.profiles),
    "denied",
    "invalid_policy",
  );
  const inventory = new Map<string, RegistryPolicy["revisions"][number] | null>();
  for (const entry of policy.revisions) {
    if (!identifier(entry?.kbId) || !identifier(entry.id)) continue;
    const key = entry.kbId + "\0" + entry.id;
    inventory.set(key, inventory.has(key) ? null : entry);
  }
  for (const entry of inventory.values()) {
    if (entry?.status === "revoked") invalidate(entry.kbId, entry.id);
  }

  const kbId = site.kbId;
  check(value.kbId === undefined || value.kbId === kbId, "denied", "site_kb");
  const revisionId = value.revision ?? site.activeRevision;
  const siteAllowsRevision = (site.allowedRevisions ?? [site.activeRevision]).includes(revisionId);
  const revision = inventory.get(kbId + "\0" + revisionId);
  if (siteAllowsRevision && revision?.status !== "available" && revision?.status !== "revoked") {
    invalidate(kbId, revisionId);
  }
  check(siteAllowsRevision, "denied", "site_revision");
  check(
    revision?.status === "available",
    "denied",
    revision?.status === "revoked" ? "revision_revoked" : "revision_unavailable",
  );
  check(
    mode(revision.mode) &&
      hash(revision.inputRoot) &&
      identifier(revision.profileId) &&
      hash(revision.profileDigest) &&
      list(revision.editions, identifier),
    "denied",
    "invalid_policy",
  );
  const grants = principal.grants.filter((grant) => grant.kbId === kbId && grant.revision === revisionId);
  check(
    grants.length === 1 &&
      grants[0].mode === revision.mode &&
      (revision.mode === "published" || principal.authorization === "local"),
    "denied",
    "revision_grant",
  );

  const grant = grants[0];
  const binding = site.permissions;
  checkPermissions(binding);
  checkPermissions(grant);
  const profiles = policy.profiles.filter((profile) => profile.kbId === kbId && profile.id === revision.profileId);
  check(profiles.length === 1, "denied", "profile_policy");
  const profile = profiles[0];
  checkProfile(profile, approved);
  const profileDigest = contentDigest(profile);
  check(profileDigest === revision.profileDigest, "denied", "profile_digest");

  const through = earlier(binding.latestAsOf, grant.latestAsOf);
  check(value.asOf <= through, "denied", "time_scope");
  const editions = new Set(revision.editions);
  const edition = value.edition ?? binding.edition ?? grant.edition ?? null;
  check(
    (edition === null || editions.has(edition)) &&
      (!binding.edition || binding.edition === edition) &&
      (!grant.edition || grant.edition === edition),
    "denied",
    "edition_scope",
  );
  const tools = requested(value.tools, intersect(profile.tools, binding.tools, grant.tools), "tool_scope");
  const visibility = requested(
    value.visibility,
    intersect(
      binding.visibility,
      grant.visibility,
      principal.authorization === "public" ? ["public"] : ["public", "restricted"],
    ),
    "visibility_scope",
  );
  const recordKinds = requested(
    value.recordKinds,
    intersect(
      profile.recordKinds,
      binding.recordKinds ?? profile.recordKinds,
      grant.recordKinds ?? profile.recordKinds,
    ),
    "filter_scope",
  );
  const filters = {
    edition,
    recordKinds,
    dimensions: effectiveDimensions(
      profile.dimensions,
      binding.dimensions ?? {},
      grant.dimensions ?? {},
      value.dimensions ?? {},
    ),
  };
  const outbound = (binding.outbound ?? [])
    .flatMap(({ provider, access }) => {
      const other = grant.outbound?.find((rule) => rule.provider === provider);
      const allowed = other ? intersect(access, other.access, visibility) : [];
      return allowed.length ? [{ provider, access: allowed }] : [];
    })
    .sort((left, right) => (left.provider < right.provider ? -1 : 1));
  const siteForDigest = omitUnset(site, ["allowedRevisions"]);
  siteForDigest.permissions = omitUnset(binding, permissionOptionals);
  const policyDigest = contentDigest({
    site: siteForDigest,
    principal: principal.id,
    authorization: principal.authorization,
    role: principal.role,
    grant: omitUnset(grant, permissionOptionals),
    revision,
    profileDigest,
  });
  const details: Omit<ResolvedScope, "namespace"> = {
    version: 1,
    siteId: site.id,
    authorization: principal.authorization,
    role: principal.role,
    revisionMode: revision.mode,
    profileId: profile.id,
    adapterId: profile.adapterId,
    profileDigest,
    policyDigest,
    scope: {
      kbId,
      inputRevision: revisionId,
      inputRoot: revision.inputRoot,
      cutoff: edition === null ? { kind: "history", through } : { kind: "edition", ref: edition },
      asOf: value.asOf,
      visibility,
      tools,
      outbound,
    },
    filters,
    timeBasis: { calendar: "UTC", asOf: value.asOf, through },
  };
  return {
    scope: { ...details, namespace: contentDigest(details) },
    editions: edition === null ? editions : new Set([edition]),
    limits: { ...profile.limits },
    subject: principal.id,
  };
}

export function narrower(
  { scope: next, editions }: ReturnType<typeof resolvePolicy>,
  { scope: prior, editions: priorEditions }: ReturnType<typeof resolvePolicy>,
): boolean {
  const { scope, filters } = next;
  return (
    next.siteId === prior.siteId &&
    next.authorization === prior.authorization &&
    next.role === prior.role &&
    next.revisionMode === prior.revisionMode &&
    next.profileDigest === prior.profileDigest &&
    scope.kbId === prior.scope.kbId &&
    scope.inputRevision === prior.scope.inputRevision &&
    scope.inputRoot === prior.scope.inputRoot &&
    scope.asOf <= prior.scope.asOf &&
    next.timeBasis.through <= prior.timeBasis.through &&
    (prior.filters.edition === null || filters.edition === prior.filters.edition) &&
    editions.isSubsetOf(priorEditions) &&
    subset(scope.visibility, prior.scope.visibility) &&
    subset(scope.tools, prior.scope.tools) &&
    subset(filters.recordKinds, prior.filters.recordKinds) &&
    Object.entries(prior.filters.dimensions).every(
      ([key, bounds]) => Object.hasOwn(filters.dimensions, key) && subset(filters.dimensions[key], bounds),
    ) &&
    scope.outbound.every(({ provider, access }) =>
      subset(access, prior.scope.outbound.find((entry) => entry.provider === provider)?.access ?? []),
    )
  );
}
