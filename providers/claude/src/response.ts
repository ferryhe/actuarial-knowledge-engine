import { contentDigest } from "../../../contracts/v1/src/index.ts";
import type { EvidenceSpan, Json } from "../../../contracts/v1/src/index.ts";
import type { MappedDocument } from "./request.ts";
import { conforms, count, object, text } from "./schema.ts";
import type { Failure, InvokeRequest, ModelOutput, StopReason } from "./types.ts";

const stopReasons = new Set<unknown>([
  "end_turn",
  "stop_sequence",
  "max_tokens",
  "model_context_window_exceeded",
  "refusal",
  "tool_use",
  "pause_turn",
]);
const markdownLinePrefix = /^[ \t]*(?:>[ \t]*|(?:[-+*]|[0-9]{1,9}[.)])[ \t]+)+/gm;
const wordSegmenter = new Intl.Segmenter("und", { granularity: "word" });

function isThinking(block: unknown): boolean {
  if (!object(block)) return false;
  if (block.type === "thinking") {
    return typeof block.thinking === "string" && block.thinking.isWellFormed() && text(block.signature);
  }
  return block.type === "redacted_thinking" && text(block.data);
}

function stringValues(value: Json): string[] {
  if (typeof value === "string") return [value];
  return value !== null && typeof value === "object" ? Object.values(value).flatMap(stringValues) : [];
}

function compact(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function matchesEcho(candidates: string[], original: string, adjacent = original): boolean {
  if (!original) return false;
  if (/^[\p{L}\p{N}]+$/u.test(original)) {
    const word = wordSegmenter.segment(original).containing(0);
    if (word?.isWordLike && word.segment === original) return candidates.includes(original);
  }
  return candidates.some((candidate) => candidate.includes(original) || candidate.includes(adjacent));
}

function wholeTurn(parts: string[]): RegExp {
  const start = /^[\p{L}\p{M}\p{N}_]/u.test(parts[0]) ? "(?<![\\p{L}\\p{M}\\p{N}_])" : "";
  const end = /[\p{L}\p{M}\p{N}_]$/u.test(parts[parts.length - 1]) ? "(?![\\p{L}\\p{M}\\p{N}_])" : "";
  const literal = parts.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(start + literal.join(" ?") + end, "gu");
}

export function echoesRequest(output: ModelOutput, request: InvokeRequest, sentSystem: string): boolean {
  const generated = output.kind === "answer" ? output.parts.map(({ text }) => text) : stringValues(output.value);
  const assembled = [generated.join(""), generated.join("\n")];
  const messages = request.messages.map(({ content }) =>
    content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
  );
  const plainMarkdown = (text: string) => compact(text.replace(markdownLinePrefix, ""));
  return [compact, plainMarkdown].some((project) => {
    const candidates = assembled.map(project);
    if ([request.prompt.system, sentSystem].some((system) => matchesEcho(candidates, project(system)))) return true;

    const turns = messages.map((message) => message.map(project).filter(Boolean)).filter((turn) => turn.length > 0);
    if (turns.length === 0) return false;
    if (turns.length === 1) return matchesEcho(candidates, turns[0].join(" "), turns[0].join(""));

    const patterns = turns.map(wholeTurn);
    return candidates.some((candidate) => {
      let afterPreviousTurn = 0;
      return patterns.every((pattern) => {
        pattern.lastIndex = afterPreviousTurn;
        if (!pattern.test(candidate)) return false;
        afterPreviousTurn = pattern.lastIndex;
        return true;
      });
    });
  });
}

function remap(citation: unknown, documents: MappedDocument[]): EvidenceSpan[] | undefined {
  if (!object(citation) || !count(citation.document_index) || !text(citation.cited_text)) return;
  const document = documents[citation.document_index];
  if (!document || document.title !== citation.document_title) return;
  if (document.type === "custom" && citation.type === "content_block_location") {
    const { start_block_index: start, end_block_index: end } = citation;
    if (!count(start) || !count(end) || start >= end || end > document.blocks.length) return;
    const blocks = document.blocks.slice(start, end);
    if (blocks.map(({ text }) => text).join("") === citation.cited_text) return blocks.map(({ span }) => span);
  }
  if (document.type === "plain" && citation.type === "char_location") {
    const { start_char_index: start, end_char_index: end } = citation;
    if (!count(start) || !count(end) || start >= end) return;
    const block = document.blocks[0];
    const characters = Array.from(block.text);
    const offsets = new Set<number>();
    if (end <= characters.length && characters.slice(start, end).join("") === citation.cited_text) {
      offsets.add(Buffer.byteLength(characters.slice(0, start).join("")));
    }
    // A well-formed exact quote rules out split surrogate pairs and gives all candidates the same byte length.
    if (end <= block.text.length && block.text.slice(start, end) === citation.cited_text) {
      offsets.add(Buffer.byteLength(block.text.slice(0, start)));
    }
    if (offsets.size !== 1) return;
    const [offset] = offsets;
    const { id: _, ...origin } = block.span;
    const firstByte = origin.start + offset;
    const span = { ...origin, start: firstByte, end: firstByte + Buffer.byteLength(citation.cited_text) };
    return [{ ...span, id: contentDigest(span) }];
  }
}

export function decodeResponse(
  value: unknown,
  request: InvokeRequest,
  documents: MappedDocument[],
): { stopReason: StopReason | null } & ({ output: ModelOutput } | { failure: Failure }) {
  if (
    !object(value) ||
    value.type !== "message" ||
    value.role !== "assistant" ||
    value.model !== request.model ||
    !stopReasons.has(value.stop_reason)
  )
    return { stopReason: null, failure: "invalid_response" };
  const stopReason = value.stop_reason as StopReason;
  if (stopReason === "max_tokens" || stopReason === "model_context_window_exceeded") {
    return { stopReason, failure: "truncated" };
  }
  if (stopReason === "refusal") return { stopReason, failure: "refused" };
  if (stopReason !== "end_turn" && stopReason !== "stop_sequence") return { stopReason, failure: "invalid_response" };
  if (!Array.isArray(value.content)) return { stopReason, failure: "invalid_response" };
  const visible = value.content.filter((block) => !isThinking(block));
  if (visible.length === 0) return { stopReason, failure: "invalid_response" };

  if (request.task !== "answer") {
    const block: unknown = visible[0];
    if (
      visible.length !== 1 ||
      !object(block) ||
      block.type !== "text" ||
      !text(block.text) ||
      (block.citations != null && (!Array.isArray(block.citations) || block.citations.length !== 0))
    ) {
      return { stopReason, failure: "invalid_output" };
    }
    try {
      const parsed: unknown = JSON.parse(block.text);
      if (conforms(parsed, request.schema)) return { stopReason, output: { kind: request.task, value: parsed } };
    } catch {
      /* Report the fixed diagnostic below. */
    }
    return { stopReason, failure: "invalid_output" };
  }

  const parts: { text: string; citations: { spans: EvidenceSpan[] }[] }[] = [];
  for (const block of visible) {
    if (
      !object(block) ||
      block.type !== "text" ||
      !text(block.text) ||
      (block.citations != null && !Array.isArray(block.citations))
    )
      return { stopReason, failure: "invalid_response" };
    const citations = [];
    for (const citation of block.citations ?? []) {
      const spans = remap(citation, documents);
      if (!spans) return { stopReason, failure: "invalid_citation" };
      citations.push({ spans });
    }
    parts.push({ text: block.text, citations });
  }
  return { stopReason, output: { kind: "answer", parts } };
}
