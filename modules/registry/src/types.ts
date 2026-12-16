import type { Access, Json, Scope, Visible } from "../../../contracts/v1/src/index.ts";

export type Authorization = "local" | "public" | "token";
export type RevisionMode = "published" | "candidate";
export type Dimensions = Record<string, string[]>;

export type ApprovedDescriptors = {
  adapters: string[];
  tools: Record<string, "wiki" | "domain">;
  rules: string[];
  evaluations: string[];
};
export type Profile = {
  id: string;
  kbId: string;
  version: number;
  adapterId: string;
  recordKinds: string[];
  aliases: Record<string, string[]>;
  fieldSemantics: Record<string, string>;
  domainRules: { id: string; settings: Record<string, Json> };
  tools: string[];
  languages: { default: string; supported: string[] };
  evaluationSet: string;
  dimensions: Dimensions;
  limits: { pages: number; claims: number; questionChars: number };
};
export type Permissions = {
  latestAsOf: string;
  edition?: string;
  visibility: Visible[];
  tools: string[];
  recordKinds?: string[];
  dimensions?: Dimensions;
  outbound?: Scope["outbound"];
};
export type RegistryPolicy = {
  site: { id: string; kbId: string; activeRevision: string; allowedRevisions?: string[]; permissions: Permissions };
  principal: {
    id: string;
    authorization: Authorization;
    role: string;
    grants: (Permissions & { kbId: string; revision: string; mode: RevisionMode })[];
  };
  profiles: Profile[];
  revisions: {
    kbId: string;
    id: string;
    inputRoot: string;
    mode: RevisionMode;
    status: "available" | "revoked";
    profileId: string;
    profileDigest: string;
    editions: string[];
  }[];
};
export type LoadPolicy = () => RegistryPolicy | null;
export type ResolveRequest = {
  version: 1;
  kbId?: string;
  revision?: string;
  asOf: string;
  edition?: string;
  recordKinds?: string[];
  dimensions?: Dimensions;
  tools?: string[];
  visibility?: Visible[];
};
export type ResolvedScope = {
  version: 1;
  siteId: string;
  authorization: Authorization;
  role: string;
  revisionMode: RevisionMode;
  profileId: string;
  adapterId: string;
  profileDigest: string;
  policyDigest: string;
  namespace: string;
  scope: Scope;
  filters: { edition: string | null; recordKinds: string[]; dimensions: Dimensions };
  timeBasis: { calendar: "UTC"; asOf: string; through: string };
};
export type Trace = {
  decision: "allowed" | "denied";
  authorization: Authorization | null;
  dispatch: ("cache-hit" | "wiki-metadata" | "wiki-claims" | "provider")[];
  change?: "initial" | "unchanged" | "narrowed";
  previousNamespace?: string;
  namespace?: string;
};
export type Failure = { status: "invalid" | "denied"; reason: string; trace: Trace };
export type Resolution = { status: "ok"; scope: ResolvedScope; trace: Trace } | Failure;

export type WikiSourceRef = { id: string; access: Access; day: string; edition: string };
export type WikiClaimRef = WikiSourceRef & {
  kind: string;
  dimensions: Record<string, string>;
  sources: readonly WikiSourceRef[];
};
export type WikiPageRef = { id: string; claims: readonly WikiClaimRef[] };
export type WikiClaim = {
  id: string;
  title: string;
  aliases: string[];
  summary: string;
  text: string;
  citations: { id: string; sourceId: string }[];
};
type Awaitable<T> = T | Promise<T>;
export type WikiReader = {
  listPages(scope: ResolvedScope): Awaitable<readonly WikiPageRef[]>;
  readClaims(scope: ResolvedScope, page: string, ids: readonly string[]): Awaitable<readonly WikiClaim[]>;
};
export type WikiQuery = { tool: string; question: string; provider?: string };
export type SendPrompt = (provider: string, prompt: string) => Awaitable<void>;
export type WikiPage = {
  id: string;
  title: string;
  summary: string;
  aliases: string[];
  count: number;
  score: number;
  snippets: string[];
  citations: WikiClaim["citations"];
};
export type WikiResult = { status: "ok"; pages: WikiPage[]; prompt: string; trace: Trace } | Failure;
