export type Filters = {
  asOf?: string; edition?: string; visibility?: readonly ("public" | "restricted")[];
  recordKinds?: readonly string[]; dimensions?: Readonly<Record<string, readonly string[]>>;
};

export type EffectiveFilters = Omit<Required<Filters>, "edition"> & { edition: string | null };
export type Snapshot = { kbId: string; version: number; inputRevision: string; candidateDigest: string; arm: "A" | "B" };
export type Capabilities = { version: 1; status: "ready"; site: string; kbId: string;
  capabilities: readonly string[]; snapshot: Snapshot };
export type Question = { question: string; filters?: Filters; session?: string; transition?: true };
type Verified = { status: "verified"; requestId: string; snapshot: Snapshot; filters: EffectiveFilters };
export type VerifiedAnswer = Verified & { session: string; caller?: string; answers: { text: string; evidence: string }[];
  assessment?: "qualified" | "conflicting" };
export type Failure = { status: "invalid" | "denied" | "rate_limited" | "unavailable" | "insufficient_evidence" |
  "clarification_required"; requestId: string; code: string };
export type Reference = { sourceId: string; sourceDigest: string; edition: string; field: string; start: number;
  end: number; quoteSha256: string; detailId?: string; sourceLabel?: string };
export type VerifiedEvidence = Verified & { evidence: { reference: Reference; quote: string; approvedUrl?: string; page?: number } };
export type SubmitContext = { site: string; question: Question; caller?: string; signal: AbortSignal };
export type TransportFailure = { status: "invalid" | "denied" | "rate_limited" | "unavailable"; requestId?: never; code?: never };
export type SubmitResult = VerifiedAnswer | Failure | TransportFailure;
export type Submit = (context: Readonly<SubmitContext>, send: () => Promise<SubmitResult>) => Promise<SubmitResult>;
export type WidgetConfig = {
  trigger: HTMLButtonElement;
  apiBase: string | URL;
  site: string;
  title: string;
  description?: string;
  locale?: "en" | "zh";
  readFilters?: (site: string) => Filters;
  filterLabels?: Readonly<Record<string, string>>;
  getBearer?: () => string | undefined;
  submit?: Submit;
  scopeSelector?: { choices: readonly { site: string; kbId: string; label: string }[] };
};

type Data = Record<string, unknown>;
const object = (value: unknown): value is Data => value !== null && typeof value === "object" && !Array.isArray(value);
const string = (value: unknown): value is string => typeof value === "string";
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(string);
const integer = (value: unknown, min: number): value is number => Number.isSafeInteger(value) && (value as number) >= min;
const handle = (value: unknown) => string(value) && /^[0-9a-f]{48}$/u.test(value);
const digest = (value: unknown) => string(value) && /^[0-9a-f]{64}$/u.test(value);

function readFailure(value: unknown): Failure | undefined {
  if (!object(value)) return;
  const { status, requestId, code } = value;
  if (typeof requestId === "string" && handle(requestId) && typeof code === "string" &&
      (status === "invalid" || status === "denied" || status === "rate_limited" || status === "unavailable" ||
        status === "insufficient_evidence" || status === "clarification_required")) {
    return { status, requestId, code };
  }
}

function snapshotOf(value: unknown): value is Snapshot {
  return object(value) && string(value.kbId) && integer(value.version, 1) && string(value.inputRevision) &&
    digest(value.candidateDigest) && (value.arm === "A" || value.arm === "B");
}

function effectiveOf(value: unknown): value is EffectiveFilters {
  return object(value) && string(value.asOf) && /^\d{4}-\d{2}-\d{2}$/u.test(value.asOf) &&
    (value.edition === null || string(value.edition)) && strings(value.recordKinds) && strings(value.visibility) &&
    value.visibility.every((item) => item === "public" || item === "restricted") && object(value.dimensions) &&
    Object.values(value.dimensions).every(strings);
}

function matchesSelection(effective: EffectiveFilters, requested: Filters): boolean {
  return scopeFiltersEqual(effective, { ...effective, ...requested,
    dimensions: { ...effective.dimensions, ...requested.dimensions } });
}

function verified(value: unknown): value is Data & Verified {
  return object(value) && value.status === "verified" && handle(value.requestId) &&
    snapshotOf(value.snapshot) && effectiveOf(value.filters);
}

export function readAnswer(value: unknown): VerifiedAnswer | undefined {
  if (verified(value) && handle(value.session) && (value.caller === undefined || handle(value.caller)) &&
      Array.isArray(value.answers) && value.answers.length >= 1 && value.answers.length <= 8 &&
      value.answers.every((item: unknown) => object(item) && string(item.text) && handle(item.evidence))) {
    return value as unknown as VerifiedAnswer;
  }
}

export function readEvidence(value: unknown): VerifiedEvidence | undefined {
  if (!verified(value) || !object(value.evidence) || !string(value.evidence.quote)) return;
  const ref = value.evidence.reference;
  if (object(ref) && digest(ref.sourceId) && digest(ref.sourceDigest) && digest(ref.quoteSha256) &&
      string(ref.edition) && (!value.filters.edition || ref.edition === value.filters.edition) &&
      string(ref.field) && integer(ref.start, 0) && integer(ref.end, ref.start + 1)) {
    return value as unknown as VerifiedEvidence;
  }
}

export function readCapabilities(value: unknown, site: string): Capabilities | undefined {
  if (object(value) && value.version === 1 && value.status === "ready" && value.site === site &&
      snapshotOf(value.snapshot) && value.snapshot.kbId === value.kbId && strings(value.capabilities)) {
    return value as unknown as Capabilities;
  }
}

export function sameSnapshot(a: Snapshot, b: Snapshot): boolean {
  return a.kbId === b.kbId && a.version === b.version && a.inputRevision === b.inputRevision &&
    a.candidateDigest === b.candidateDigest && a.arm === b.arm;
}

export function scopeFiltersEqual(a: Filters | EffectiveFilters, b: Filters | EffectiveFilters): boolean {
  const sets = (left?: readonly string[], right?: readonly string[]) =>
    JSON.stringify(left?.slice().sort()) === JSON.stringify(right?.slice().sort());
  const left = a.dimensions ?? {};
  const right = b.dimensions ?? {};
  return a.asOf === b.asOf && a.edition === b.edition && sets(a.visibility, b.visibility) &&
    sets(a.recordKinds, b.recordKinds) && Object.keys(left).length === Object.keys(right).length &&
    Object.keys(left).every((key) => Object.hasOwn(right, key) && sets(left[key], right[key]));
}

export function approvedLink(value: unknown): string | undefined {
  if (!string(value) || !/^https?:\/\//iu.test(value) || /[\s\\]/u.test(value)) return;
  try {
    const url = new URL(value);
    if (!url.username && !url.password) return url.href;
  } catch {
    return;
  }
}

const copy = {
  en: {
    close: "Close chat", resize: "Resize chat panel", question: "Your question", submitted: "Question", sourceId: "Source identifier", placeholder: "Ask about the selected scope",
    send: "Ask", retry: "Retry", reset: "Reset scope", source: "Source", category: "Category", knowledge: "Knowledge base", version: "Release",
    edition: "Edition", date: "As of", all: "All permitted", archive: "Archive reference",
    evidence: "View evidence", external: "Open approved source", page: "Page", result: "Verified response",
    ready: "Ready for your question.", progress: "Checking the published scope…", asking: "Checking published evidence…",
    expanding: "Checking the citation…", unavailable: "Chat or its published scope is unavailable. You can try again.",
    denied: "This scope, session or citation is no longer available. Previous results were cleared.",
    rate_limited: "The chat limit has been reached. Try again later.",
    invalid: "The question or scope was rejected. Review your selections and try again.",
    insufficient_evidence: "The published scope has insufficient evidence to answer this question.",
    clarification_required: "Please clarify the question or narrow the scope.",
    transition: "A different release is available. Confirm before using it.",
    accept: "Use the new release", resetDone: "Scope reset.", qualified: "Qualified conclusion",
    conflicting: "Conflicting evidence", selectScope: "Knowledge base", choose: "Choose a scope",
  },
  zh: {
    close: "关闭问答", resize: "调整问答面板宽度", question: "你的问题", submitted: "问题", sourceId: "来源标识", placeholder: "询问所选范围内的内容",
    send: "提问", retry: "重试", reset: "重置范围", source: "来源", category: "类别", knowledge: "知识库", version: "发布版本",
    edition: "期次", date: "截至", all: "全部获准", archive: "档案引用",
    evidence: "查看证据", external: "打开获准来源", page: "页码", result: "已核验回答",
    ready: "可以提问。", progress: "正在检查发布范围…", asking: "正在核查发布证据…",
    expanding: "正在核查引用…", unavailable: "问答或其发布范围暂不可用。请重试。",
    denied: "此范围、会话或引用已不可用。已清除之前的结果。", rate_limited: "问答额度已用尽。请稍后重试。",
    invalid: "问题或范围被拒绝。请检查选择后重试。", insufficient_evidence: "发布范围内没有足够证据回答这个问题。",
    clarification_required: "请进一步说明问题或缩小范围。", transition: "有其他发布版本。请确认后使用。",
    accept: "使用新发布版本", resetDone: "已重置范围。", qualified: "有限定的结论", conflicting: "证据相互冲突",
    selectScope: "知识库", choose: "选择范围",
  },
};

type Status = "ready" | "progress" | "asking" | "expanding" | "transition" | "resetDone" | Failure["status"];
type Binding = { session: string; caller?: string; snapshot: Snapshot; filters: EffectiveFilters };
type Operation = { controller: AbortController; dispatched: boolean; closed: boolean };

export async function createWidget(config: WidgetConfig) {
  const base = new URL(config.apiBase, document.baseURI);
  if (!["https:", "http:"].includes(base.protocol) || base.username || base.password ||
      !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(config.site)) throw new Error("Invalid chat route.");
  const text = copy[config.locale ?? "en"];
  const el = document.createElement("ake-chat");
  el.lang = config.locale ?? "en";
  const shadow = el.attachShadow({ mode: "open" });
  const css = document.createElement("link");
  css.rel = "stylesheet";
  css.href = new URL("./widget.v1.css", import.meta.url).href;
  const styled = new Promise<void>((resolve, reject) => {
    css.onload = () => resolve();
    css.onerror = () => reject(new Error("Chat styles are unavailable."));
  });
  shadow.innerHTML = '<dialog aria-labelledby="title"><div id="resize" role="separator" aria-orientation="vertical" tabindex="0"></div>' +
    '<header><h2 id="title"></h2><button id="close" type="button">×</button></header>' +
    '<section id="scope"><label id="chooser" hidden><span></span><select id="scopes"></select></label>' +
    '<p id="description" hidden></p><dl id="filters"></dl><button id="reset" type="button"></button><button id="accept" type="button" hidden></button></section>' +
    '<div id="body"><div id="result" aria-live="polite"></div><div id="outcome"></div></div>' +
    '<div id="feedback"><p id="status" role="status" aria-live="polite" aria-atomic="true"></p>' +
    '<button id="retry" type="button" hidden></button></div>' +
    '<form><label for="question"></label><div><textarea id="question" rows="2" required maxlength="4000"></textarea>' +
    '<button id="send" type="submit"></button></div></form></dialog>';
  shadow.prepend(css);
  document.body.append(el);
  try { await styled; } catch (error) { el.remove(); throw error; }

  const get = <T extends HTMLElement>(selector: string) => shadow.querySelector<T>(selector)!;
  const dialog = get<HTMLDialogElement>("dialog");
  const question = get<HTMLTextAreaElement>("#question");
  const form = get<HTMLFormElement>("form");
  const close = get<HTMLButtonElement>("#close");
  const reset = get<HTMLButtonElement>("#reset");
  const change = get<HTMLButtonElement>("#accept");
  const send = get<HTMLButtonElement>("#send");
  const retry = get<HTMLButtonElement>("#retry");
  const resize = get<HTMLDivElement>("#resize");
  const result = get<HTMLDivElement>("#result");
  const outcome = get<HTMLDivElement>("#outcome");
  const transcript = get<HTMLDivElement>("#body");
  const status = get<HTMLParagraphElement>("#status");
  const scope = get<HTMLDListElement>("#filters");
  const scopes = get<HTMLSelectElement>("#scopes");
  const chooser = get<HTMLLabelElement>("#chooser");
  get("h2").textContent = config.title;
  if (config.description) {
    const description = get("#description");
    description.textContent = config.description;
    description.hidden = false;
    dialog.setAttribute("aria-describedby", description.id);
  }
  close.setAttribute("aria-label", text.close);
  resize.setAttribute("aria-label", text.resize);
  reset.textContent = text.reset;
  send.textContent = text.send;
  retry.textContent = text.retry;
  question.placeholder = text.placeholder;
  get("form label").textContent = text.question;
  get("#chooser span").textContent = text.selectScope;
  config.trigger.setAttribute("aria-haspopup", "dialog");
  config.trigger.setAttribute("aria-expanded", "false");

  let site = config.site;
  let expected: Capabilities | undefined;
  let pending: Capabilities | undefined;
  let binding: Binding | undefined;
  let turn: VerifiedAnswer | undefined;
  let request: Operation | undefined;
  let selected = filtersForSite();
  let allowSelector = false;
  const small = matchMedia("(max-width: 680px), (pointer: coarse) and (max-width: 1024px)");

  function filtersForSite(): Filters {
    return JSON.parse(JSON.stringify(config.readFilters?.(site) ?? {})) as Filters;
  }

  function reporting(state: Status) {
    status.dataset.state = state;
    status.textContent = text[state];
    retry.hidden = state !== "unavailable" && state !== "denied" && state !== "rate_limited";
  }

  function showScope() {
    scope.replaceChildren();
    const add = (name: string, value: string) => {
      const pair = document.createElement("div");
      const label = document.createElement("dt");
      const data = document.createElement("dd");
      label.textContent = name;
      data.textContent = value;
      pair.append(label, data);
      scope.append(pair);
    };
    const effective = binding && expected && sameSnapshot(binding.snapshot, expected.snapshot) ? binding.filters : selected;
    add(text.knowledge, expected?.kbId ?? site);
    if (expected) add(text.version, "v" + expected.snapshot.version);
    add(text.edition, effective.edition ?? text.all);
    if (effective.asOf) add(text.date, effective.asOf);
    if (effective.recordKinds?.length) add(text.category, effective.recordKinds.join(", "));
    for (const [key, values] of Object.entries(effective.dimensions ?? {})) {
      if (values.length) add(config.filterLabels?.[key] ?? key, values.join(", "));
    }
    change.hidden = !pending;
    change.textContent = pending ? text.accept + " (v" + pending.snapshot.version + ")" : "";
  }

  function updateSelector(live: Capabilities | undefined) {
    allowSelector = Boolean(config.scopeSelector?.choices.length && live?.capabilities.includes("multi-kb"));
    chooser.hidden = !allowSelector;
  }

  async function http(routeSite: string, path: string, signal?: AbortSignal, caller?: string, body?: Question, method = "GET"):
    Promise<{ ok: true; value: unknown } | { ok: false; value: Failure | TransportFailure }> {
    const url = new URL(base.href);
    url.pathname = url.pathname.replace(/\/$/u, "") + "/v1/sites/" + encodeURIComponent(routeSite) + "/" + path;
    url.search = "";
    url.hash = "";
    const headers = new Headers();
    const token = config.getBearer?.();
    if (token) headers.set("Authorization", "Bearer " + token);
    if (caller) headers.set("X-Chat-Caller", caller);
    if (body) headers.set("Content-Type", "application/json");
    const response = await fetch(url, { method, signal, body: body && JSON.stringify(body), headers,
      cache: "no-store", credentials: "omit", redirect: "error" }).catch(() => undefined);
    const value: unknown = await response?.json().catch(() => undefined);
    signal?.throwIfAborted();
    if (response?.ok && value !== undefined) return { ok: true, value };
    const status = response?.status === 429 ? "rate_limited" :
      value !== undefined && response?.status === 403 ? "denied" :
      value !== undefined && (response?.status === 400 || response?.status === 413) ? "invalid" : "unavailable";
    return { ok: false, value: readFailure(value) ?? { status } };
  }

  function forgetResult() {
    if (dialog.open && result.contains(shadow.activeElement)) question.focus({ preventScroll: true });
    turn = undefined;
    result.replaceChildren();
    outcome.replaceChildren();
  }

  function enableCitations(enabled: boolean) {
    for (const details of result.querySelectorAll<HTMLDetailsElement>(".citation")) {
      if (!enabled) {
        if (dialog.open && details.contains(shadow.activeElement)) question.focus({ preventScroll: true });
        details.open = false;
        details.querySelector("div")?.replaceChildren();
      }
      details.hidden = !enabled;
    }
  }

  function questionTurn(input: string) {
    const group = document.createElement("div");
    group.className = "turn";
    const submitted = document.createElement("h3");
    submitted.textContent = text.submitted;
    const prompt = document.createElement("p");
    prompt.className = "turn-question";
    prompt.textContent = input;
    group.append(submitted, prompt);
    return group;
  }

  function showOutcome(input: string) {
    const group = questionTurn(input);
    const message = document.createElement("p");
    message.className = "turn-status";
    message.textContent = status.textContent;
    group.append(message);
    outcome.hidden = !canShowResults();
    outcome.replaceChildren(group);
    transcript.scrollTop = transcript.scrollHeight;
  }

  function forgetSession() {
    const old = binding;
    binding = undefined;
    forgetResult();
    if (old) void http(site, "sessions/" + old.session, undefined, old.caller, undefined, "DELETE").catch(() => {});
  }

  function syncScope() {
    const now = filtersForSite();
    if (scopeFiltersEqual(now, selected)) return;
    cancel();
    forgetSession();
    question.value = "";
    selected = now;
    showScope();
    if (dialOpen() && status.dataset.state === "progress") void run("progress", readCurrentTurn);
    else if (status.dataset.state !== "unavailable") reporting(pending ? "transition" : "resetDone");
  }

  function refreshControls() {
    form.setAttribute("aria-busy", String(Boolean(request)));
    send.disabled = Boolean(request || pending);
  }

  function cancel() {
    request?.controller.abort();
    request = undefined;
    refreshControls();
  }

  async function run(
    state: Status,
    work: (signal: AbortSignal, stillCurrent: () => boolean, dispatch: () => void) => Promise<unknown>,
    submitted?: string,
  ) {
    if (request) return;
    const operation: Operation = { controller: new AbortController(), dispatched: false, closed: false };
    request = operation;
    refreshControls();
    reporting(state);
    const current = () => request === operation && (dialOpen() || operation.dispatched) &&
      scopeFiltersEqual(selected, filtersForSite());
    try {
      await work(operation.controller.signal, current, () => { operation.dispatched = true; });
    } catch {
      if (current()) failure({ status: "unavailable" });
    } finally {
      if (request === operation) {
        if (submitted && current() && !["ready", "transition"].includes(status.dataset.state ?? "")) showOutcome(submitted);
        request = undefined;
        if (dialOpen()) {
          syncScope();
          if (operation.closed) {
            if (turn) void run("progress", readCurrentTurn);
            else outcome.hidden = false;
          }
        }
        refreshControls();
      }
    }
  }

  function failure(value: unknown) {
    if (object(value) && value.status === "rate_limited") {
      enableCitations(false);
      reporting("rate_limited");
      return;
    }
    if (object(value) && value.status === "unavailable" && value.code !== "current_scope") {
      enableCitations(false);
      if (result.contains(shadow.activeElement)) question.focus({ preventScroll: true });
      result.hidden = true;
      reporting("unavailable");
      return;
    }
    forgetResult();
    if (object(value)) {
      if (value.status === "denied") {
        if (value.code !== "transition") forgetSession();
        showScope();
        reporting("denied");
        return;
      }
      if (value.status === "insufficient_evidence" || value.status === "invalid" || value.status === "clarification_required") {
        reporting(value.status);
        return;
      }
    }
    reporting("unavailable");
  }

  async function refresh(signal: AbortSignal, current: () => boolean): Promise<boolean> {
    const { value } = await http(site, "capabilities", signal);
    if (!current()) return false;
    const live = readCapabilities(value, site);
    if (site === config.site) updateSelector(live);
    if (!live) {
      failure(value);
      return false;
    }
    if (expected && !sameSnapshot(expected.snapshot, live.snapshot)) {
      pending = live;
      forgetResult();
      showScope();
      reporting("transition");
      return false;
    }
    pending = undefined;
    expected = live;
    showScope();
    return true;
  }

  retry.addEventListener("click", () => {
    void run("progress", async (signal, current) => {
      if (await readCurrentTurn(signal, current)) question.focus();
    });
  });

  change.addEventListener("click", () => {
    if (!pending) return;
    cancel();
    expected = pending;
    pending = undefined;
    forgetResult();
    question.value = "";
    showScope();
    refreshControls();
    reporting("ready");
    question.focus();
  });

  reset.addEventListener("click", () => {
    cancel();
    forgetSession();
    question.value = "";
    selected = filtersForSite();
    showScope();
    reporting(pending ? "transition" : "resetDone");
    question.focus();
  });

  function matchesTurn(proof: VerifiedEvidence | undefined, answer: VerifiedAnswer): proof is VerifiedEvidence {
    return Boolean(proof && sameSnapshot(proof.snapshot, answer.snapshot) && scopeFiltersEqual(proof.filters, answer.filters));
  }

  async function revalidateLatest(signal: AbortSignal, current: () => boolean): Promise<boolean> {
    const answer = turn;
    if (answer) {
      for (const entry of answer.answers) {
        const { value } = await http(site, "evidence/" + answer.session + "/" + entry.evidence, signal, binding?.caller);
        if (!current() || turn !== answer) return false;
        if (!matchesTurn(readEvidence(value), answer)) {
          failure(value);
          if (object(value) && value.status === "denied" && value.code === "transition") await refresh(signal, current);
          return false;
        }
      }
    }
    if (!current()) return false;
    if (canShowResults()) {
      enableCitations(true);
      result.hidden = false;
    }
    return true;
  }

  async function readCurrentTurn(signal: AbortSignal, current: () => boolean) {
    enableCitations(false);
    if (!await refresh(signal, current) || !await revalidateLatest(signal, current)) return false;
    outcome.hidden = false;
    reporting("ready");
    return true;
  }

  function pick(group: HTMLElement, answer: VerifiedAnswer, entry: VerifiedAnswer["answers"][number], index: number) {
    const card = document.createElement("article");
    const paragraph = document.createElement("p");
    paragraph.textContent = entry.text;
    const details = document.createElement("details");
    details.className = "citation";
    details.hidden = !canShowResults();
    const summary = document.createElement("summary");
    summary.textContent = text.evidence + (answer.answers.length > 1 ? " " + (index + 1) : "");
    const content = document.createElement("div");
    details.append(summary, content);
    card.append(paragraph, details);
    details.addEventListener("toggle", () => {
      content.replaceChildren();
      if (!details.open || turn !== answer) return;
      if (request) { details.open = false; return; }
      syncScope();
      if (turn !== answer) return;
      void run("expanding", async (signal, current) => {
        if (!await refresh(signal, current) || turn !== answer) return;
        const { value } = await http(site, "evidence/" + answer.session + "/" + entry.evidence, signal, binding?.caller);
        if (!current() || turn !== answer) return;
        const proof = readEvidence(value);
        if (!matchesTurn(proof, answer)) {
          failure(value);
          if (object(value) && value.status === "denied" && value.code === "transition") await refresh(signal, current);
          return;
        }
        reporting("ready");
        if (!details.open) return;
        const { reference, quote, page, approvedUrl } = proof.evidence;
        const metadata = document.createElement("p");
        metadata.className = "reference";
        metadata.textContent = text.archive + " · " + reference.edition + " · " + reference.field + " · " +
          (string(reference.sourceLabel) && reference.sourceLabel.trim() ? reference.sourceLabel : text.source + " " + reference.sourceId.slice(0, 8)) +
          (string(reference.detailId) ? " · " + reference.detailId : "") +
          (integer(page, 1) ? " · " + text.page + " " + page : "");
        const excerpt = document.createElement("blockquote");
        excerpt.textContent = quote;
        const identity = document.createElement("details");
        identity.className = "source-id";
        const identifierLabel = document.createElement("summary");
        identifierLabel.textContent = text.sourceId;
        const identifier = document.createElement("code");
        identifier.textContent = reference.sourceId;
        identity.append(identifierLabel, identifier);
        content.append(excerpt, metadata, identity);
        const href = approvedLink(approvedUrl);
        if (href) {
          const link = document.createElement("a");
          link.href = href;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.textContent = text.external;
          content.append(link);
        }
      });
    });
    group.append(card);
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    syncScope();
    const input = question.value.trim();
    if (!input || pending || request) return;
    question.focus({ preventScroll: true });
    question.value = "";
    outcome.replaceChildren();
    enableCitations(false);
    void run("asking", async (signal, current, dispatch) => {
      if (!await refresh(signal, current) || !expected) return;
      if (turn && result.hidden) {
        if (!await revalidateLatest(signal, current)) return;
        enableCitations(false);
      }
      reporting("asking");
      const previous = binding;
      const scopeAtSubmit = expected.snapshot;
      const transitioned = previous && !sameSnapshot(previous.snapshot, scopeAtSubmit);
      const body: Question = previous
        ? { question: input, session: previous.session, ...(transitioned ? { transition: true } : {}) }
        : { question: input, filters: selected };
      const context: SubmitContext = { site, question: structuredClone(body), caller: previous?.caller, signal };
      const deliver = async (): Promise<SubmitResult> => {
        const response = await http(site, "questions", signal, previous?.caller, body, "POST");
        if (!response.ok) return response.value;
        return readAnswer(response.value) ?? readFailure(response.value) ?? { status: "unavailable" };
      };
      dispatch();
      const value = await (config.submit ? config.submit(context, deliver) : deliver());
      if (!current()) return;
      const answer = readAnswer(value);
      if (!answer) {
        if (object(value) && turn && (value.status === "invalid" || value.status === "insufficient_evidence" ||
            value.status === "clarification_required" || value.status === "rate_limited")) {
          if (request?.closed || await revalidateLatest(signal, current)) reporting(value.status);
        } else {
          failure(value);
          if (object(value) && value.status === "denied" && value.code === "transition") await refresh(signal, current);
        }
        return;
      }
      const matchingRelease = sameSnapshot(answer.snapshot, scopeAtSubmit);
      if (!matchingRelease || !matchesSelection(answer.filters, selected) ||
          (previous && (transitioned ? answer.session === previous.session :
            answer.session !== previous.session || !scopeFiltersEqual(answer.filters, previous.filters)))) {
        if (answer.session !== previous?.session) {
          void http(site, "sessions/" + answer.session, undefined, answer.caller ?? previous?.caller, undefined, "DELETE").catch(() => {});
        }
        if (matchingRelease || await refresh(signal, current)) failure(undefined);
        return;
      }
      binding = { session: answer.session, caller: answer.caller ?? previous?.caller, snapshot: answer.snapshot, filters: answer.filters };
      turn = answer;
      for (const citation of result.querySelectorAll(".citation")) citation.remove();
      showScope();
      const heading = document.createElement("h3");
      heading.textContent = answer.assessment === "qualified" || answer.assessment === "conflicting"
        ? text[answer.assessment] : text.result;
      const group = questionTurn(input);
      group.append(heading);
      answer.answers.forEach((entry, index) => pick(group, answer, entry, index));
      result.hidden = !canShowResults();
      result.append(group);
      transcript.scrollTop = transcript.scrollHeight;
      reporting("ready");
    }, input);
  });

  for (const choice of config.scopeSelector?.choices ?? []) scopes.add(new Option(choice.label, choice.site));
  scopes.prepend(new Option(text.choose, ""));
  scopes.value = "";
  scopes.addEventListener("change", () => {
    const choice = config.scopeSelector?.choices.find((item) => item.site === scopes.value);
    if (!allowSelector || !choice || choice.site === site) return;
    scopes.value = config.scopeSelector?.choices.some((item) => item.site === site) ? site : "";
    cancel();
    void run("progress", async (signal, current) => {
      if (site === config.site) {
        if (!await refresh(signal, current)) return;
      } else {
        const { value } = await http(config.site, "capabilities", signal);
        if (!current()) return;
        updateSelector(readCapabilities(value, config.site));
      }
      if (!allowSelector) {
        reporting("ready");
        return;
      }
      const { value } = await http(choice.site, "capabilities", signal);
      if (!current()) return;
      const accepted = readCapabilities(value, choice.site);
      if (!accepted || accepted.kbId !== choice.kbId) {
        reporting("unavailable");
        return;
      }
      forgetSession();
      question.value = "";
      site = choice.site;
      scopes.value = site;
      selected = filtersForSite();
      pending = undefined;
      expected = accepted;
      showScope();
      reporting("ready");
    });
  });

  const dialOpen = () => dialog.open;
  const canShowResults = () => dialOpen() && !request?.closed;

  async function open() {
    if (dialOpen()) return;
    syncScope();
    if (small.matches) dialog.showModal();
    else dialog.show();
    config.trigger.setAttribute("aria-expanded", "true");
    question.focus();
    showScope();
    if (!request?.dispatched) await run("progress", readCurrentTurn);
  }

  close.addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => {
    if (dialOpen()) return;
    if (request?.dispatched) request.closed = true;
    else cancel();
    result.hidden = true;
    outcome.hidden = true;
    enableCitations(false);
    if (!turn) forgetResult();
    question.value = "";
    config.trigger.setAttribute("aria-expanded", "false");
    config.trigger.focus();
  });
  dialog.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    dialog.close();
  });
  let width = 450;
  const minWidth = 340;
  const maxWidth = () => Math.max(minWidth, innerWidth - 48);
  function size(value: number) {
    width = Math.round(Math.min(maxWidth(), Math.max(minWidth, value)));
    dialog.style.setProperty("--panel-width", width + "px");
    resize.setAttribute("aria-valuemin", String(minWidth));
    resize.setAttribute("aria-valuemax", String(maxWidth()));
    resize.setAttribute("aria-valuenow", String(width));
    resize.setAttribute("aria-valuetext", width + " px");
  }
  size(width);
  resize.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    resize.setPointerCapture(event.pointerId);
  });
  resize.addEventListener("pointermove", (event) => {
    if (resize.hasPointerCapture(event.pointerId)) size(dialog.getBoundingClientRect().right - event.clientX);
  });
  resize.addEventListener("keydown", (event) => {
    const widths: Record<string, number> = { ArrowLeft: width + 24, ArrowRight: width - 24, Home: minWidth, End: maxWidth() };
    if (!Object.hasOwn(widths, event.key)) return;
    event.preventDefault();
    size(widths[event.key]);
  });
  window.addEventListener("resize", () => size(width));
  small.addEventListener("change", () => {
    if (!dialOpen()) return;
    dialog.close();
    if (small.matches) dialog.showModal();
    else dialog.show();
    question.focus();
  });
  window.addEventListener("focus", () => {
    if (!dialOpen() || !turn) return;
    void run("progress", readCurrentTurn);
  });
  return { open, syncScope };
}
