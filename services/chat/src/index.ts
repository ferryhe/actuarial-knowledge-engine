import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { contentDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import { createRegistry } from "../../../modules/registry/src/index.ts";
import type { ResolvedScope } from "../../../modules/registry/src/index.ts";
import { createRuntime, ReleaseError } from "../../../modules/release/src/index.ts";
import { budget, ChatError, digest, exact, handle, natural, object } from "./budget.ts";
import { isReference, referenceKey, scopedReader } from "./reader.ts";
import type {
  Access,
  Capabilities,
  Config,
  Diagnostic,
  EffectiveFilters,
  Entitlement,
  ExportRequest,
  Failure,
  Filters,
  Readiness,
  Reset,
  Limits,
  Outcome,
  Question,
  Reference,
  Site,
  Version,
} from "./types.ts";

export type * from "./types.ts";
export { claudeExtract } from "./claude.ts";

type Session = {
  id: string;
  site: string;
  owner: string;
  access: Access;
  expires: number;
  snapshot: Version;
  namespace: string;
  filters: Partial<Filters>;
  evidence: Map<string, Reference>;
  pending?: AbortController;
};
const id = () => randomBytes(24).toString("hex");
const isSlug = (value: string) => /^[a-z0-9][a-z0-9-]{0,63}$/u.test(value);
const isPositive = (value: unknown) => natural(value) && value > 0;
const filterKeys = ["asOf", "edition", "recordKinds", "dimensions", "visibility"];
const statuses: Record<Failure, number> = {
  invalid: 400,
  denied: 403,
  rate_limited: 429,
  unavailable: 503,
  insufficient_evidence: 200,
};

function limitsValid(limits: Limits) {
  return [limits.requestsPerMinute, limits.concurrent, limits.dailyNanoUsd].every(isPositive);
}

function validate(config: Config) {
  const { limits, readLimits } = config;
  if (
    !["live", "rehearsal"].includes(config.mode) ||
    !config.mountRoot ||
    !Object.keys(config.sites).length ||
    ![
      limits.maxTokens,
      limits.maxCostNanoUsd,
      limits.timeoutMs,
      limits.requestBytes,
      limits.sessionMs,
      limits.diagnosticMs,
      limits.sessions,
      readLimits.bytes,
      readLimits.pages,
      readLimits.hits,
      readLimits.sourceReads,
    ].every(isPositive) ||
    limits.timeoutMs > 2_147_483_647
  )
    throw new Error("Invalid chat configuration.");
  for (const [slug, site] of Object.entries(config.sites)) {
    if (
      !isSlug(slug) ||
      !isSlug(site.kbId) ||
      !limitsValid(site.limits) ||
      !site.origins.every((origin) => {
        const url = new URL(origin);
        return (
          url.origin === origin &&
          (url.protocol === "https:" ||
            (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
        );
      })
    )
      throw new Error("Invalid chat site configuration.");
  }
}

function parseQuestion(value: unknown): Question {
  if (
    !exact(value, ["question", "filters", "session", "transition"]) ||
    typeof value.question !== "string" ||
    !value.question.trim() ||
    !value.question.isWellFormed() ||
    value.question.length > 4000 ||
    (value.filters !== undefined && !exact(value.filters, filterKeys)) ||
    (value.session !== undefined && !handle(value.session)) ||
    (value.transition !== undefined && (value.transition !== true || !handle(value.session)))
  )
    throw new ChatError("invalid");
  return value as unknown as Question;
}

function reply(response: ServerResponse, status: number, value: object) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(value));
}

function readBody(request: IncomingMessage, limit: number, signal: AbortSignal) {
  if (request.headers["content-type"]?.split(";")[0].trim() !== "application/json") throw new ChatError("invalid");
  const length = request.headers["content-length"];
  if (length && Number(length) > limit) throw new ChatError("size");
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  const chunks: Buffer[] = [];
  let size = 0;
  const abort = () => reject(signal.reason);
  const onData = (chunk: Buffer) => {
    size += chunk.length;
    if (size > limit) {
      request.pause();
      reject(new ChatError("size"));
    } else chunks.push(chunk);
  };
  const onEnd = () => {
    try {
      resolve(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))));
    } catch {
      reject(new ChatError("invalid"));
    }
  };
  signal.throwIfAborted();
  signal.addEventListener("abort", abort, { once: true });
  request.on("data", onData).once("end", onEnd);
  return promise.finally(() => {
    request.off("data", onData).off("end", onEnd);
    signal.removeEventListener("abort", abort);
  });
}

async function withAbort<T>(work: Promise<T>, signal: AbortSignal) {
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([work, cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function authenticate(site: Site, header: string | undefined): { access: Access; entitlement: Entitlement } {
  if (header === undefined) {
    if (site.public?.principal.authorization === "public" && limitsValid(site.public.limits)) {
      return { access: "public", entitlement: site.public };
    }
  } else if (/^Bearer [!-~]{16,512}$/u.test(header)) {
    const candidate = Buffer.from(sha256(header.slice(7)), "hex");
    const grant = site
      .tokens?.()
      .find((entry) => digest(entry.sha256) && timingSafeEqual(candidate, Buffer.from(entry.sha256, "hex")));
    if (grant?.principal.authorization === "token" && limitsValid(grant.limits))
      return { access: "token", entitlement: grant };
  }
  throw new ChatError("denied");
}

function versionOf(session: Session, snapshot: Version) {
  return (
    session.snapshot.version === snapshot.version &&
    session.snapshot.candidateDigest === snapshot.candidateDigest &&
    session.snapshot.inputRevision === snapshot.inputRevision &&
    session.snapshot.arm === snapshot.arm &&
    session.snapshot.kbId === snapshot.kbId
  );
}

function scopeFor(
  registry: ReturnType<typeof createRegistry>,
  site: Site,
  slug: string,
  header: string | undefined,
  filters: Partial<Filters>,
) {
  const { access, entitlement } = authenticate(site, header);
  const mount = site.mount();
  if (!mount) throw new ChatError("mount");
  const policy = site.registry();
  if (policy.site.id !== slug || policy.site.kbId !== site.kbId) throw new ChatError("denied");
  const pinned = mount.scope;
  const mountDate =
    pinned.cutoff.kind === "history" && pinned.cutoff.through < pinned.asOf ? pinned.cutoff.through : pinned.asOf;
  const principal = entitlement.principal;
  const grant = Array.isArray(principal.grants)
    ? principal.grants.find((item) => item?.kbId === site.kbId && item.revision === policy.site.activeRevision)
    : undefined;
  const defaultDate = [mountDate, policy.site.permissions?.latestAsOf, grant?.latestAsOf]
    .filter((date): date is string => typeof date === "string")
    .sort()[0];
  const resolution = registry.resolve(() => ({ ...policy, principal }), {
    version: 1,
    kbId: site.kbId,
    asOf: defaultDate,
    ...(pinned.cutoff.kind === "edition" && filters.edition === undefined ? { edition: pinned.cutoff.ref } : {}),
    ...filters,
  });
  if (resolution.status !== "ok") throw new ChatError(resolution.status);
  const { scope, filters: effective, namespace } = resolution.scope;
  const visibility = scope.visibility.filter((value) => pinned.visibility.includes(value));
  if (
    resolution.scope.revisionMode !== "published" ||
    scope.kbId !== pinned.kbId ||
    scope.inputRevision !== pinned.inputRevision ||
    scope.inputRoot !== pinned.inputRoot ||
    scope.asOf > mountDate ||
    (filters.visibility === undefined ? !visibility.length : visibility.length !== scope.visibility.length) ||
    !scope.tools.includes("read-evidence") ||
    !pinned.tools.includes("read-evidence") ||
    (pinned.cutoff.kind === "edition" && (scope.cutoff.kind !== "edition" || scope.cutoff.ref !== pinned.cutoff.ref))
  ) {
    throw new ChatError("denied");
  }
  const cutoff =
    pinned.cutoff.kind === "history" && scope.cutoff.kind === "history" && pinned.cutoff.through < scope.cutoff.through
      ? pinned.cutoff
      : scope.cutoff;
  // #5 validates the unique available revision and binds its edition inventory into the namespace.
  const revision = policy.revisions.find(({ kbId, id }) => kbId === scope.kbId && id === scope.inputRevision);
  if (!revision) throw new ChatError("denied");
  const editions = new Set(revision.editions);
  const outbound = scope.outbound.flatMap(({ provider, access }) => {
    const allowed = pinned.outbound.find((rule) => rule.provider === provider);
    const narrowed = access.filter((item) => visibility.includes(item) && allowed?.access.includes(item));
    return narrowed.length ? [{ provider, access: narrowed }] : [];
  });
  const result: ResolvedScope["scope"] = { ...scope, visibility, cutoff, tools: ["read-evidence"], outbound };
  const effectiveFilters: EffectiveFilters = { ...effective, asOf: scope.asOf, visibility };
  return { mount, scope: result, effectiveFilters, editions, namespace: contentDigest([namespace, mount]), access };
}

const unavailable = new Set(["mount", "timeout", "provider", "reader", "handler", "cancelled"]);
function failure(error: unknown): { status: Failure; code: string } {
  if (error instanceof ChatError) {
    if (["invalid", "size"].includes(error.code)) return { status: "invalid", code: error.code };
    if (["denied", "session", "transition", "origin", "evidence"].includes(error.code))
      return { status: "denied", code: error.code };
    if (["budget", "rate", "busy"].includes(error.code)) return { status: "rate_limited", code: error.code };
    if (unavailable.has(error.code)) return { status: "unavailable", code: error.code };
  }
  return { status: "unavailable", code: "current_scope" };
}

export function createChat(config: Config) {
  validate(config);
  const registry = createRegistry(config.descriptors);
  const now = config.now ?? Date.now;
  const limits = Object.freeze({ ...config.limits });
  const ledger = budget(now);
  const sessions = new Map<string, Session>();
  const diagnostics = new Map<string, { site: string; access: Access; record: Diagnostic; expires: number }>();

  function sweep() {
    const time = now();
    for (const [key, value] of diagnostics) if (value.expires <= time) diagnostics.delete(key);
    for (const [key, value] of sessions) {
      if (value.expires > time) continue;
      value.pending?.abort(new ChatError("session"));
      sessions.delete(key);
    }
    ledger.sweep();
  }

  function approve(request: ExportRequest) {
    sweep();
    if (
      !exact(request, ["site", "access", "requests", "review"]) ||
      !Object.hasOwn(config.sites, request.site) ||
      !["public", "token"].includes(request.access) ||
      !Array.isArray(request.requests) ||
      !request.requests.length ||
      request.requests.length > 10000 ||
      !request.requests.every(handle) ||
      typeof request.review !== "string" ||
      !/^[a-zA-Z0-9._-]{1,128}$/u.test(request.review) ||
      !config.reviewExport?.(structuredClone(request))
    )
      throw new ChatError("denied");
    return request.requests.flatMap((key) => {
      const item = diagnostics.get(key);
      return item?.site === request.site && item.access === request.access ? [{ key, item }] : [];
    });
  }

  async function serve(request: IncomingMessage, response: ServerResponse) {
    const requestId = id();
    const started = now();
    const deadline = new AbortController();
    const disconnected = () => {
      if (!response.writableFinished) deadline.abort(new ChatError("cancelled"));
    };
    response.on("close", disconnected);
    request.on("error", disconnected);
    const timer = setTimeout(() => deadline.abort(new ChatError("timeout")), limits.timeoutMs);
    const { signal } = deadline;
    let siteSlug: string | undefined;
    let access: Access | undefined;
    let acquired: Session | undefined;
    let snapshot: Version | undefined;
    let reservation: ReturnType<typeof ledger.reserve> | undefined;
    let status: Diagnostic["status"] = "unavailable";

    function send<T extends Outcome>(body: T, http: number) {
      signal.throwIfAborted();
      reply(response, http, body);
      status = body.status;
    }

    try {
      sweep();
      const url = request.url ?? "";
      if (request.method === "GET" && url === "/healthz") return reply(response, 200, { status: "ok" });
      if (request.method === "GET" && url === "/readyz") {
        const sites = Object.fromEntries(
          Object.entries(config.sites).map(([name, site]) => {
            try {
              createRuntime(config.mountRoot, config.mode, () => site.mount(), config.readLimits).open(site.kbId);
              return [name, true];
            } catch {
              return [name, false];
            }
          }),
        );
        const ready = Object.values(sites).some(Boolean);
        return reply(response, ready ? 200 : 503, {
          status: ready ? "ready" : "unavailable",
          sites,
        } satisfies Readiness);
      }
      const route =
        /^\/v1\/sites\/([a-z0-9][a-z0-9-]{0,63})\/(questions|capabilities|evidence\/([a-f0-9]{48})\/([a-f0-9]{48})|sessions\/([a-f0-9]{48}))$/u.exec(
          url,
        );
      if (!route || !Object.hasOwn(config.sites, route[1])) throw new ChatError("denied");
      const [, slug, operation, evidenceSession, evidenceId, resetSession] = route;
      siteSlug = slug;
      const site = config.sites[slug];
      const origin = request.headers.origin;
      if (origin !== undefined && !site.origins.includes(origin)) throw new ChatError("origin");
      if (origin !== undefined) {
        response.setHeader("Vary", "Origin");
        response.setHeader("Access-Control-Allow-Origin", origin);
      }
      const method = operation === "questions" ? "POST" : resetSession ? "DELETE" : "GET";
      if (request.method === "OPTIONS" && origin !== undefined) {
        if (request.headers["access-control-request-method"] !== method) throw new ChatError("origin");
        response.writeHead(204, {
          "Access-Control-Allow-Methods": method,
          "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Chat-Caller",
          "Cache-Control": "no-store",
        });
        return response.end();
      }
      if (request.method !== method) throw new ChatError("invalid");
      const header = request.headers.authorization;
      const auth = authenticate(site, header);
      access = auth.access;
      const accessKey = access === "public" ? slug + ":public" : slug + ":token:" + auth.entitlement.principal.id;
      const keys: [string, Limits][] = [
        [slug, site.limits],
        [accessKey, auth.entitlement.limits],
      ];
      for (const [key, policy] of keys) ledger.rate(key, policy.requestsPerMinute);

      const question =
        operation === "questions" ? parseQuestion(await readBody(request, limits.requestBytes, signal)) : undefined;
      const sessionId = question?.session ?? evidenceSession ?? resetSession;
      const previous = sessionId === undefined ? undefined : sessions.get(sessionId);
      const caller = access === "public" && !sessionId ? id() : undefined;
      const callerHeader = request.headers["x-chat-caller"];
      const owner =
        access === "token" ? auth.entitlement.principal.id : handle(callerHeader) ? sha256(callerHeader) : "";
      if (
        sessionId &&
        (!previous || previous.site !== slug || previous.access !== access || !owner || owner !== previous.owner)
      )
        throw new ChatError("session");
      if (resetSession && previous) {
        sessions.delete(previous.id);
        previous.pending?.abort(new ChatError("session"));
        status = "verified";
        return reply(response, 200, { status: "reset", requestId, session: previous.id } satisfies Reset);
      }
      if (previous?.pending && question) throw new ChatError("busy");
      const filters = question?.filters ?? previous?.filters ?? {};
      const bound = scopeFor(registry, site, slug, header, filters);
      const live = () => scopeFor(registry, site, slug, header, filters);
      const runtime = createRuntime(
        config.mountRoot,
        config.mode,
        (kbId) => {
          const current = live();
          return current.namespace === bound.namespace && kbId === site.kbId ? current.mount : null;
        },
        config.readLimits,
      );
      snapshot = runtime.open(site.kbId);
      const changed = previous && !versionOf(previous, snapshot);
      if (changed && !question?.transition) throw new ChatError("transition");
      if (question?.transition && !changed) throw new ChatError("transition");
      if (previous && !changed && previous.namespace !== bound.namespace) throw new ChatError("session");

      function validSession() {
        signal.throwIfAborted();
        if (
          previous &&
          (sessions.get(previous.id) !== previous ||
            previous.expires <= now() ||
            (acquired && acquired.pending !== deadline))
        )
          throw new ChatError("session");
      }

      async function emit(commit: () => void) {
        for (let attempt = 0; ; attempt++) {
          validSession();
          try {
            await runtime.emit(snapshot!, () => {
              validSession();
              commit();
              return undefined;
            });
            return;
          } catch (error) {
            if (!(error instanceof ReleaseError) || error.message !== "release_busy" || attempt >= 2) throw error;
            await delay(10, undefined, { signal });
          }
        }
      }

      if (operation === "capabilities") {
        return await withAbort(
          emit(() =>
            reply(response, 200, {
              version: 1,
              status: "ready",
              site: slug,
              kbId: site.kbId,
              capabilities: ["single-kb", "sessions", "evidence"],
              snapshot: snapshot!,
            } satisfies Capabilities),
          ),
          signal,
        );
      }

      if (evidenceId && previous) {
        const reference = previous.evidence.get(evidenceId);
        if (!reference) throw new ChatError("evidence");
        return await withAbort(
          (async () => {
            const evidence = await runtime.run(snapshot!, async (reader) => {
              const scoped = await scopedReader(
                reader,
                bound.scope,
                bound.mount.scope.visibility,
                bound.effectiveFilters,
                bound.editions,
                site.classify,
                config.readLimits.bytes,
                signal,
              );
              return scoped.expand(reference);
            });
            if (!evidence) throw new ChatError("evidence");
            await emit(() => {
              if (previous.evidence.get(evidenceId) !== reference) throw new ChatError("evidence");
              send(
                {
                  status: "verified",
                  requestId,
                  snapshot: snapshot!,
                  filters: bound.effectiveFilters,
                  evidence: { reference: evidence.reference, quote: evidence.quote },
                },
                200,
              );
            });
          })(),
          signal,
        );
      }

      if (!question) throw new ChatError("invalid");
      if (!previous && sessions.size >= limits.sessions) throw new ChatError("busy");
      if (previous) {
        previous.pending = deadline;
        acquired = previous;
      }
      const reservationForTurn = ledger.reserve(keys, limits, signal);
      reservation = reservationForTurn;
      const observed = new Set<string>();
      const work = (async () => {
        try {
          const proposed = await runtime.run(snapshot!, async (reader) => {
            const scoped = await scopedReader(
              reader,
              bound.scope,
              bound.mount.scope.visibility,
              bound.effectiveFilters,
              bound.editions,
              site.classify,
              config.readLimits.bytes,
              signal,
            );
            const prior = [];
            if (!changed && previous) {
              for (const reference of previous.evidence.values()) {
                const passage = await scoped.expand(reference);
                if (passage) {
                  prior.push(passage);
                  observed.add(referenceKey(passage.reference));
                }
              }
            }
            validSession();
            return site.handler(
              Object.freeze({
                question: question.question,
                scope: structuredClone(bound.scope),
                version: { ...snapshot! },
                filters: structuredClone(bound.effectiveFilters),
                previous: prior,
                search: async (text: string) => {
                  const passages = await scoped.search(text);
                  for (const passage of passages) observed.add(referenceKey(passage.reference));
                  return passages;
                },
                call: async (operation) => {
                  validSession();
                  runtime.assertCurrent(snapshot!);
                  return reservationForTurn.call(operation);
                },
                signal,
              }),
            );
          });
          await reservationForTurn.finish();
          validSession();
          if (reservationForTurn.exceeded()) throw new ChatError("provider");
          if (!object(proposed)) throw new ChatError("handler");
          if (proposed.kind === "unavailable" && exact(proposed, ["kind"])) throw new ChatError("provider");
          if (proposed.kind === "insufficient_evidence" && exact(proposed, ["kind"])) {
            return await emit(() =>
              send({ status: "insufficient_evidence", requestId, code: "insufficient_evidence" }, 200),
            );
          }
          if (
            proposed.kind !== "extracts" ||
            !exact(proposed, ["kind", "references"]) ||
            !Array.isArray(proposed.references) ||
            !proposed.references.length ||
            proposed.references.length > 8 ||
            !proposed.references.every(isReference) ||
            new Set(proposed.references.map(referenceKey)).size !== proposed.references.length ||
            !proposed.references.every((reference) => observed.has(referenceKey(reference)))
          )
            throw new ChatError("handler");
          const references = structuredClone(proposed.references);
          const evidence = await runtime.run(snapshot!, async (reader) => {
            const scoped = await scopedReader(
              reader,
              bound.scope,
              bound.mount.scope.visibility,
              bound.effectiveFilters,
              bound.editions,
              site.classify,
              config.readLimits.bytes,
              signal,
            );
            return Promise.all(references.map(scoped.expand));
          });
          await emit(() => {
            if (evidence.some((item) => !item)) throw new ChatError("evidence");
            const session =
              previous && !changed
                ? previous
                : {
                    id: id(),
                    site: slug,
                    owner: previous?.owner ?? (caller ? sha256(caller) : owner),
                    access: auth.access,
                    expires: now() + limits.sessionMs,
                    snapshot: snapshot!,
                    namespace: bound.namespace,
                    filters: structuredClone(filters),
                    evidence: new Map<string, Reference>(),
                  };
            if (changed) sessions.delete(previous!.id);
            if (session !== previous && sessions.size >= limits.sessions) throw new ChatError("busy");
            const entries = evidence.map((entry) => ({
              evidence: id(),
              reference: entry!.reference,
              text: entry!.quote,
            }));
            session.evidence = new Map(entries.map(({ evidence, reference }) => [evidence, reference]));
            sessions.set(session.id, session);
            send(
              {
                status: "verified",
                requestId,
                snapshot: snapshot!,
                filters: bound.effectiveFilters,
                session: session.id,
                ...(caller ? { caller } : {}),
                answers: entries.map(({ evidence, text }) => ({ evidence, text })),
              },
              200,
            );
          });
        } finally {
          await reservationForTurn.finish();
        }
      })();
      await withAbort(work, signal);
    } catch (error) {
      const cause = signal.aborted ? signal.reason : error;
      const result = failure(cause);
      status = cause instanceof ChatError && cause.code === "cancelled" ? "cancelled" : result.status;
      if (!response.destroyed && !response.headersSent) {
        if (!request.complete) response.setHeader("Connection", "close");
        reply(response, result.code === "size" ? 413 : statuses[result.status], { ...result, requestId });
      }
    } finally {
      if (acquired?.pending === deadline) delete acquired.pending;
      const turn = reservation;
      const settlement = signal.aborted ? turn?.finish() : undefined;
      clearTimeout(timer);
      response.off("close", disconnected);
      if (siteSlug && access) {
        const metrics = turn?.metrics() ?? { calls: 0, usage: { tokens: 0, costNanoUsd: 0 } };
        if (diagnostics.size >= 10000) diagnostics.delete(diagnostics.keys().next().value!);
        const item = {
          site: siteSlug,
          access,
          expires: now() + limits.diagnosticMs,
          record: {
            requestId,
            status,
            durationMs: Math.max(0, now() - started),
            version: snapshot?.version,
            ...metrics,
          },
        };
        diagnostics.set(requestId, item);
        if (settlement && turn) {
          void settlement.then(() => {
            if (diagnostics.get(requestId) === item && item.expires > now()) Object.assign(item.record, turn.metrics());
          });
        }
      }
    }
  }

  const server = createServer(
    { requestTimeout: limits.timeoutMs, headersTimeout: Math.min(10000, limits.timeoutMs) },
    (request, response) => {
      void serve(request, response);
    },
  );
  const cleanup = setInterval(sweep, Math.min(60000, limits.sessionMs, limits.diagnosticMs));
  cleanup.unref();
  server.once("close", () => clearInterval(cleanup));

  return {
    server,
    exportReviewed: (request: ExportRequest) => approve(request).map(({ item }) => structuredClone(item.record)),
    deleteReviewed: (request: ExportRequest) => approve(request).map(({ key }) => diagnostics.delete(key)).length,
  };
}
