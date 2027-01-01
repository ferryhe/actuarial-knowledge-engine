import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { canonical, contentDigest } from "../../../contracts/v1/src/index.ts";
import { check, local, object, ReaderError } from "./core.ts";
import {
  createQuery,
  index,
  publish,
  readEvidence,
  readSection,
  safeOutput,
  searchRecords,
  searchWiki,
} from "./index.ts";
import type {
  EvidenceRequest,
  IndexRequest,
  OriginalHandle,
  QueryOptions,
  SectionKey,
  Terms,
  WikiHandle,
} from "./index.ts";

type Request = QueryOptions & {
  version: 1;
  wiki?: WikiHandle;
  originals?: OriginalHandle;
  search?: Terms;
  section?: SectionKey;
  evidence?: EvidenceRequest;
};
const exit = { ok: 0, end: 0, budget: 0, invalid: 2, denied: 3, corrupt: 3, unavailable: 4 };

try {
  const [verb, requestFlag, path, outFlag, out] = process.argv.slice(2);
  check(
    process.argv.length === 7 &&
      ["index", "search-wiki", "read-section", "search-records", "read-evidence"].includes(verb) &&
      requestFlag === "--request" &&
      outFlag === "--out" &&
      local(path) &&
      local(out),
    "invalid",
    "usage",
  );
  const file = resolve(path);
  const base = dirname(file);
  const input = await readFile(file, "utf8").catch(() => {
    throw new ReaderError("unavailable", "request_file");
  });
  const request: Request = JSON.parse(input);
  check(object(request) && request.version === 1, "invalid", "request");
  if (verb === "index") {
    const { status, runId, manifest } = await index(request as unknown as IndexRequest, out, base);
    console.log(JSON.stringify({ status, runId, manifest }));
  } else {
    const query = createQuery(request);
    const paths: string[] = [];
    const wiki = request.wiki;
    const originals = request.originals;
    if (wiki && local(wiki.map?.path)) {
      wiki.map.path = resolve(base, wiki.map.path);
      paths.push(wiki.map.path);
    }
    if (originals && local(originals.index?.path) && local(originals.sources)) {
      originals.index.path = resolve(base, originals.index.path);
      originals.sources = resolve(base, originals.sources);
      paths.push(originals.index.path, originals.sources);
    }
    const target = safeOutput(out, paths);
    const result =
      verb === "search-wiki"
        ? await searchWiki(query, wiki!, request.search!)
        : verb === "read-section"
          ? await readSection(query, wiki!, request.section!)
          : verb === "search-records"
            ? await searchRecords(query, originals!, request.search!)
            : await readEvidence(query, originals!, request.evidence!);
    const manifest = "result.json";
    const runId = contentDigest(result).slice(0, 32);
    await publish(target, new Map([[manifest, canonical({ version: 1, runId, ...result })]]));
    console.log(JSON.stringify({ status: result.status, runId, manifest }));
    process.exitCode = exit[result.status];
  }
} catch (error) {
  process.exitCode = error instanceof ReaderError ? exit[error.code] : error instanceof SyntaxError ? 2 : 1;
  console.error(
    error instanceof ReaderError ? error.message : error instanceof SyntaxError ? "invalid_json" : "unexpected_error",
  );
}
