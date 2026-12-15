# Artifact contracts v1

From this directory, run either request against a fresh output path. Both use the same offline synthetic artifact.

~~~sh
node src/cli.ts validate --request fixtures/validate.json --out ./out/demo
node src/cli.ts validate --request fixtures/validate.invalid.json --out ./out/changed-parent
~~~

The first command exits 0. The second exits 3 with IDENTITY_MISMATCH at /parents. Both emit one JSON object on stdout and write validation.json to their fresh output directory. The success report gives the manifest content digest and the verified file, byte and row counts. On failure the diagnostic includes a stable code and a JSON pointer, plus the relative file and one-based row when available. An invalid request or output path exits 2. Unexpected I/O or execution errors exit 1. This offline command has no transient dependencies.

Run `npm run verify -- contracts/v1` from the repository root to type-check, test and run the example in a clean copy.

## Public entry point

Import from src/index.ts. The versioned request contains the named schema, a root relative to the request directory or an absolute local root, the expected stage and implementation version, KB, input revision, schema/profile digests, parent stage/digest pairs and effective scope. The caller supplies trustedScope independently of the artifact. A handoff can pin expectedContentDigest as well. Use a digest from the trusted producer or independent verification.

- parseRequest validates the canonical request bytes, including rejection of duplicate JSON keys. verifyArtifact checks the authorized request before touching the root, verifies the inventory and every declared row, and returns the manifest and aggregate counts.
- writeArtifact writes to a fresh directory from typed synchronous or asynchronous row iterables. It writes the manifest after all payloads close. Consumers verify the completed result before using it. A failed writer may leave an incomplete directory for its caller to discard.
- readArtifactRows validates the entire artifact before reading a listed file. It filters inaccessible rows and known dates outside the effective as-of day or history cutoff. Rows with explicitly unknown dates can be returned under the visibility policy. Undated scoped results use their scope digest. Source rows require a known date, the matching edition for edition scopes, the evidence tool and permission to read every field.
- readEvidence requires the read-evidence tool, a unique span ID with content matching its declaration in the verified artifact, a unique matching source, and permission for that source and field. It returns the exact text in the half-open UTF-8 range of the declared field. The original field's bytes come from its JSON string value before JSON escaping. It rejects partial code points, invalid ranges and mismatched source digests.

Inputs must be immutable for the duration of a read. A frozen input root is bound by digest, KB and revision in the trusted scope. The question scope can narrow the day, history window, visibility, tools and outbound grants. It must retain the same frozen root and edition for edition scopes. Known dates use a role and explicit calendar precision. For a partial date to be within an evidence cutoff, its entire interval must fit. Unknown dates have an explicit status. A new policy has a different scope digest, so its receipts, answers and spans must be recomputed. Outbound grants name providers and allowed access classes independently of local reads. The reader performs no outbound transfer.

## Wire format

The JSON Schema 2020-12 bundle is in fixtures/schema/contracts-v1.json. Use its $defs fragments for Request, Manifest, Record, Source, EvidenceSpan, Claim, Relation, OpenQuestion, Finding, QueryReceipt and Answer. The TypeScript interfaces are in src/types.ts. The typed examples in tests/examples.ts produce the portable files in fixtures/artifact. Dates also undergo calendar and precision checks in the native reader. Extensions are JSON objects under reverse-DNS namespace keys.

Each JSON document or JSONL row is compact UTF-8 with no BOM and exactly one trailing LF. Object keys sort recursively by ascending UTF-16 code units. Strings use JSON escapes for quotes, backslashes and controls, with other Unicode characters preserved as input. Lone surrogates are invalid. Numbers use the ECMAScript JSON serialization of finite IEEE-754 binary64 values, including shortest round-trip decimals and zero for negative zero. Offsets and counts are safe integers. Canonical request encoding preserves array order, including parent references, scope allowlists and outbound grants. The manifest sorts files by path and parent references by stage then digest. The manifest scope and scope digest sort outbound rules by provider and sort scope allowlists and outbound access classes by value. Receipt selections sort by value. JSONL rows retain their supplied order.

Digests are lowercase SHA-256 hex. A payload digest covers its exact file bytes, including line endings. The manifest content digest covers the canonical manifest with contentDigest and runId omitted. Run IDs identify individual executions. An input record ID is the digest of the canonical array [kbId, nativeKey, revision]. A source digest covers its canonical object without digest. The schema digest covers the canonical parsed schema bundle. A scope digest covers the normalized scope object.

Payload paths use portable slash-separated names and end in .jsonl. Readers reject linked, missing and undeclared files, including files beneath unlisted directories. Limits are 256 KiB per request or manifest, 128 payloads, 64 KiB per row including LF, 64 MiB per payload, and 256 MiB and one million rows per artifact. The verifier holds one row and a stream chunk at a time. An approved parent is identified by its stage and content digest from the request.

Additive changes can introduce optional fields and new schema definitions without changing the meaning of existing fields. A changed schema bundle gets a new digest and must be explicitly selected by consumers. Existing bytes keep their original schema digest. A different major is incompatible. Candidate commit, concurrency and crash recovery belong to the build coordinator.

## Independent check

Run this Python 3 snippet from this directory. The fixture uses ASCII object keys and integral numbers, so Python's standard JSON encoder produces the documented bytes for this example. The assertion gives an independent check of the schema and payload digests as well as the manifest content digest.

~~~python
import hashlib
import json
from pathlib import Path

def encoded(value):
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")

root = Path("fixtures/artifact")
manifest = json.loads((root / "manifest.json").read_bytes())
assert encoded(manifest) == (root / "manifest.json").read_bytes()
schema = json.loads(Path("fixtures/schema/contracts-v1.json").read_bytes())
assert hashlib.sha256(encoded(schema)).hexdigest() == manifest["schemaDigest"]
digest = manifest.pop("contentDigest")
manifest.pop("runId")
assert hashlib.sha256(encoded(manifest)).hexdigest() == digest
for entry in manifest["files"]:
    payload = (root / entry["path"]).read_bytes()
    assert len(payload) == entry["bytes"] and payload.count(b"\n") == entry["rows"]
    assert hashlib.sha256(payload).hexdigest() == entry["sha256"]
print(digest)
~~~

Follow the numeric answer's receiptId to the receipt and its three selectedIds in records.jsonl. Follow the narrative answer's evidenceIds to evidence.jsonl and the sourceId in sources.jsonl. The byte range [8, 18) of the body field decodes to 氣候🌊.
