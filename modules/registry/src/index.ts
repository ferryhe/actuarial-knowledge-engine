import { canonical, contentDigest } from "../../../contracts/v1/src/index.ts";
import {
  authorization,
  check,
  identifier,
  narrower,
  object,
  parseRequest,
  RegistryError,
  resolvePolicy,
  text,
} from "./policy.ts";
import type {
  ApprovedDescriptors,
  Failure,
  LoadPolicy,
  Resolution,
  ResolveRequest,
  ResolvedScope,
  SendPrompt,
  Trace,
  WikiPage,
  WikiQuery,
  WikiReader,
  WikiResult,
} from "./types.ts";
import { eligibleClaims, projectPage } from "./wiki.ts";

export type * from "./types.ts";

type Binding = ReturnType<typeof resolvePolicy>;
type Session = Binding & { host: LoadPolicy; request: ResolveRequest };
type Projection = { pages: WikiPage[]; prompt: string };
type Namespace = { kbId: string; revision: string; entries: Map<string, Projection> };

function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}

const error = (failure: unknown, trace: Trace): Failure => {
  trace.decision = "denied";
  return failure instanceof RegistryError
    ? { status: failure.status, reason: failure.message, trace }
    : { status: "denied", reason: "policy_unavailable", trace };
};

export function createRegistry(descriptors: ApprovedDescriptors, readers: ReadonlyMap<string, WikiReader> = new Map()) {
  const approved = structuredClone(descriptors);
  const adapters = new Map(readers);
  const sessions = new WeakMap<ResolvedScope, Session>();
  const cache = new Map<string, Namespace>();

  function invalidate(kbId: string, revision: string) {
    for (const [key, entry] of cache) {
      if (entry.kbId === kbId && entry.revision === revision) cache.delete(key);
    }
  }

  function bind(host: LoadPolicy, request: ResolveRequest, trace: Trace) {
    const policy = host();
    const route = policy?.principal?.authorization;
    if (route && authorization(route)) trace.authorization = route;
    check(policy, "denied", "policy_unavailable");
    return resolvePolicy(policy, request, approved, invalidate);
  }

  function resolve(host: LoadPolicy, input: unknown, previous?: ResolvedScope): Resolution {
    const trace: Trace = { decision: "denied", authorization: null, dispatch: [] };
    try {
      const request = parseRequest(input);
      const binding = bind(host, request, trace);
      const scope = freeze(binding.scope);
      if (previous !== undefined) {
        const prior = sessions.get(previous);
        check(prior && prior.subject === binding.subject && narrower(binding, prior), "denied", "follow_up_scope");
        trace.previousNamespace = prior.scope.namespace;
      }
      trace.change =
        previous === undefined ? "initial" : previous.namespace === scope.namespace ? "unchanged" : "narrowed";
      trace.decision = "allowed";
      trace.namespace = scope.namespace;
      sessions.set(scope, { ...binding, scope, host, request: { ...request, revision: scope.scope.inputRevision } });
      return { status: "ok", scope, trace };
    } catch (failure) {
      return error(failure, trace);
    }
  }

  async function queryWiki(handle: ResolvedScope, options: WikiQuery, sendPrompt?: SendPrompt): Promise<WikiResult> {
    const trace: Trace = { decision: "denied", authorization: null, dispatch: [] };
    try {
      const session = sessions.get(handle);
      check(session, "denied", "unknown_scope");
      const { scope, host, request, editions, limits, subject } = session;
      function current() {
        try {
          const live = bind(host, request, trace);
          check(live.subject === subject && live.scope.namespace === scope.namespace, "denied", "scope_changed");
        } catch (failure) {
          cache.delete(scope.namespace);
          throw failure;
        }
      }
      current();
      check(
        object(options) && Object.keys(options).every((key) => ["tool", "question", "provider"].includes(key)),
        "invalid",
        "wiki_query",
      );
      const { tool, question, provider } = options;
      check(
        identifier(tool) &&
          Object.hasOwn(approved.tools, tool) &&
          approved.tools[tool] === "wiki" &&
          scope.scope.tools.includes(tool),
        "denied",
        "tool_scope",
      );
      check(text(question) && question.length <= limits.questionChars, "invalid", "question");
      const outbound =
        provider === undefined ? undefined : scope.scope.outbound.find((rule) => rule.provider === provider);
      check(
        provider === undefined || (identifier(provider) && outbound && typeof sendPrompt === "function"),
        "denied",
        "provider_scope",
      );
      const reader = adapters.get(scope.adapterId);
      check(reader, "denied", "adapter_unavailable");
      trace.namespace = scope.namespace;
      const key = contentDigest([tool, question, provider ?? null]);
      const found = cache.get(scope.namespace)?.entries.get(key);
      let projection: Projection;
      if (found) {
        trace.dispatch.push("cache-hit");
        projection = found;
      } else {
        trace.dispatch.push("wiki-metadata");
        const metadata = await reader.listPages(scope);
        current();
        check(Array.isArray(metadata), "denied", "wiki_metadata");
        const ids = new Set<string>();
        const duplicates = new Set<string>();
        for (const page of metadata) {
          if (!object(page) || !identifier(page.id)) continue;
          if (ids.has(page.id)) duplicates.add(page.id);
          ids.add(page.id);
        }
        const visibility = outbound?.access ?? scope.scope.visibility;
        const pages: WikiPage[] = [];
        let remaining = limits.claims;
        let visited = 0;
        for (const page of metadata) {
          if (visited === limits.pages || remaining === 0) break;
          if (!object(page) || !identifier(page.id) || duplicates.has(page.id)) continue;
          const allowed = eligibleClaims(page, scope, visibility, editions);
          if (!allowed.length || allowed.length > remaining) continue;
          visited++;
          remaining -= allowed.length;
          trace.dispatch.push("wiki-claims");
          const claims = await reader.readClaims(scope, page.id, freeze(allowed.map(({ id }) => id)));
          current();
          const projected = projectPage(scope.scope.kbId, page.id, allowed, claims, question);
          if (projected) pages.push(projected);
        }
        pages.sort((left, right) => right.score - left.score || (left.id < right.id ? -1 : 1));
        projection = { pages, prompt: canonical({ version: 1, question, pages }) };
        let namespace = cache.get(scope.namespace);
        if (!namespace) {
          namespace = { kbId: scope.scope.kbId, revision: scope.scope.inputRevision, entries: new Map() };
          cache.set(scope.namespace, namespace);
        }
        namespace.entries.set(key, projection);
      }
      if (provider !== undefined && sendPrompt) {
        current();
        trace.dispatch.push("provider");
        await sendPrompt(provider, projection.prompt);
        current();
      }
      trace.decision = "allowed";
      return { status: "ok", ...structuredClone(projection), trace };
    } catch (failure) {
      return error(failure, trace);
    }
  }

  return { resolve, queryWiki };
}
