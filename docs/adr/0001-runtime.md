# ADR 0001 · Node.js and TypeScript for the local pilot

**Status** Accepted

The pilot uses Node.js 24, strict TypeScript ESM, one npm lockfile and the built-in Node test runner. Node executes erasable TypeScript directly while `tsc --noEmit` checks types. This keeps the startup and test path free of a build step. Keep the shared module surface typed, with a separate CLI that accepts JSON and writes JSON artifacts. Callers can use the typed entry point in-process or move work across a process boundary by exchanging the same request and result.

Both pinned upstream examples require Node.js 22.18.0 or later and pin TypeScript 5.9.3. Climate tooling uses `node --test` and has Playwright as a development dependency. Actuarial AI uses `tsc` and Node-driven `.mjs` test scripts. Node.js 24 retains the TypeScript ecosystem used by both while giving this pilot a fixed runtime and direct execution for erasable syntax. [Climate tooling package](https://github.com/ferryhe/AI-climate-monitor/blob/1149bc5b6659b66a9f2ec7dad673f528a9ee91d0/package.json) · [Actuarial AI package](https://github.com/ferryhe/AI-Actuarial-CaseStudy/blob/8b4428044a18bdd409afce310be30abb1612376c/package.json)

The official Anthropic Knowledge Wiki example builds a wiki with Managed Agents over a memory store. The pilot keeps its four roles and their review boundaries.

| Role | Pilot responsibility |
| --- | --- |
| Extractor | Read each assigned source and draft facts, relations, metrics and open questions. |
| Resolver | Check material gaps across drafts and permitted records, then record which questions remain open. |
| Analyzer | Independently reread the sources and correct omissions and qualifications. |
| Organizer | Consolidate drafts as a single writer, preserving provenance, history and links. |

A local TypeScript runner will coordinate the same stages over approved Monitor exports. It can track assigned reads, validate each stage's artifacts and replay recorded responses on the same fixtures used for tests. For live runs, the roadmap calls for Claude Messages behind that runner. Local coordination lets the pilot test stage order, coverage and reproducibility without a managed deployment or changes to either Monitor. This bootstrap provides only the offline workspace example. [Pinned Anthropic Knowledge Wiki](https://github.com/anthropics/claude-quickstarts/tree/e8af19b80b483eb805b54e1559a3498a32006535/managed-agents/knowledge-wiki) · [Official notebook](https://github.com/anthropics/claude-quickstarts/blob/e8af19b80b483eb805b54e1559a3498a32006535/managed-agents/knowledge-wiki/distill_documents_into_knowledge_wiki.ipynb)

The TypeScript choice simplifies integration and maintenance, but CPU-heavy reading or indexing may eventually hit time or memory limits. Consider a Rust experiment only after profiling representative local runs identifies a reader or indexer that misses a CPU or memory budget. Run both implementations through the same JSON and CLI contract on identical fixtures and compare end-to-end time, peak memory and output parity before considering a change.
