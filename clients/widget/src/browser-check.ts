import assert from "node:assert/strict";
import { chrome } from "./chrome.ts";
import { paths, startPreview } from "./preview.ts";
import { demoSites, questions } from "./replay.ts";
import type { DemoSite } from "./replay.ts";

type Preview = Awaited<ReturnType<typeof startPreview>>;
const shadow = 'document.querySelector("ake-chat")?.shadowRoot';
const q = (selector: string) => shadow + "?.querySelector(" + JSON.stringify(selector) + ")";
const status = (state: string) => q("#status") + "?.dataset.state === " + JSON.stringify(state);
const result = q("#result") + "?.textContent";
const cite = "details.citation > summary";
const scope = q("#filters") + "?.textContent";
const question = "(" + q("#question") + ")";
const pane = q("dialog");
const outline = q("#resize");
const forbiddenNavigation = /\/v1\/sites\/|widget\.v1\.|archive|publications\.json/iu;

export async function checkBrowser(preview: Preview, executable?: string, climateApi?: string, port = 0) {
  const browser = await chrome(executable);
  const matrix = [];
  let sequence = 0;
  const click = (selector: string) => browser.evaluate(q(selector) + ".click()");
  const hostClick = (selector: string) =>
    browser.evaluate("document.querySelector(" + JSON.stringify(selector) + ").click()");
  const focus = (selector: string) => browser.evaluate(q(selector) + ".focus()");
  const wait = (state: string) => browser.until(status(state), state);
  const text = (expression: string) => browser.evaluate<string>(expression);
  const calls = (name: string) => preview.scenario.seen.filter(({ operation }) => operation.startsWith(name));
  const net = () => [
    ...new Set(
      browser.requests.flatMap(({ method, url }) => {
        const request = new URL(url);
        if (!["http:", "https:"].includes(request.protocol)) return [];
        return [method + " " + request.pathname.replace(/\/[a-f0-9]{48}(?=\/|$)/gu, "/:handle")];
      }),
    ),
  ];
  const expectNoResult = async () => assert.equal(await text(result), "");
  const ask = async (input: string) => {
    await browser.evaluate(question + ".value = " + JSON.stringify(input));
    await click("#send");
  };
  const setHost = async (selector: string, value: string) => {
    const field = "document.querySelector(" + JSON.stringify(selector) + ")";
    await browser.evaluate(
      field + ".value = " + JSON.stringify(value) + "; " + field + '.dispatchEvent(new Event("change"))',
    );
  };
  const assertNothingLeaked = async (needle: string) => {
    const content = await browser.evaluate<string>(shadow + ".querySelector('dialog').innerText");
    assert.ok(!content.includes(needle), needle + " was rendered");
  };

  const metrics = (width: number, height: number, mobile = width <= 680) =>
    browser.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile,
      screenWidth: width,
      screenHeight: height,
    });

  async function navigate(
    site: DemoSite,
    theme: string,
    width: number,
    height: number,
    origin = preview.origin,
    language = "en",
    mobile = width <= 680,
  ) {
    await metrics(width, height, mobile);
    await browser.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    browser.requests.length = 0;
    const url = origin + paths[site] + "?theme=" + theme + "&lang=" + language + "&case=" + ++sequence;
    await browser.send("Page.navigate", { url });
    await browser.until(
      "location.href === " + JSON.stringify(url) + ' && document.readyState === "complete"',
      "cold navigation",
    );
    assert.equal(await text("document.documentElement.dataset.theme"), theme);
    const cold = net();
    assert.ok(
      cold.every((line) => !forbiddenNavigation.test(line)),
      JSON.stringify(cold),
    );
    assert.equal(await browser.evaluate('document.querySelector("ake-chat") === null'), true);
    return cold;
  }

  async function launch() {
    await browser.evaluate('document.querySelector("#ask-widget").focus()');
    await browser.key("Enter");
  }

  async function open() {
    await launch();
    await wait("ready");
    assert.equal(await browser.evaluate(shadow + '.activeElement?.id === "question"'), true);
  }

  async function evidence() {
    await focus(cite);
    await browser.key("Enter");
    await browser.until(q("blockquote") + "?.textContent.length > 0", "verified evidence");
  }

  async function pointerResize() {
    const point = await browser.evaluate<{ x: number; y: number }>(
      "(() => { const box = " + outline + ".getBoundingClientRect(); return { x: box.x + 5, y: box.y + 65 }; })()",
    );
    await browser.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
    await browser.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      button: "left",
      buttons: 1,
      clickCount: 1,
      ...point,
    });
    await browser.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      button: "left",
      buttons: 1,
      x: point.x - 60,
      y: point.y,
    });
    await browser.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      button: "left",
      buttons: 0,
      clickCount: 1,
      x: point.x - 60,
      y: point.y,
    });
  }

  async function reopenCommittedQuestion() {
    await browser.evaluate(`(() => {
      const original = globalThis.fetch;
      let intercept = true;
      globalThis.fetch = async (url, options) => {
        const response = await original(url, options);
        if (!intercept || options.method !== "POST") return response;
        intercept = false;
        const payload = await response.clone().json();
        if (payload.status !== "verified") throw new Error("Expected a committed verified turn");
        globalThis.committedTurn = { session: payload.session, evidence: payload.answers[0].evidence };
        await new Promise((resolve, reject) => {
          globalThis.finishDelivery = resolve;
          options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
        });
        return response;
      };
    })()`);
    await ask(questions.followUp);
    await browser.until("Boolean(globalThis.finishDelivery)", "service committed the follow-up before close");
    const { session, evidence: token } = await browser.evaluate<{ session: string; evidence: string }>(
      "globalThis.committedTurn",
    );
    const fromClose = browser.requests.length;
    await click("#close");
    await browser.until('document.activeElement?.id === "ask-widget"', "focus returned during committed question");
    await launch();
    await browser.until(pane + ".open", "quick reopen during committed question");
    const wasHidden = await browser.evaluate(q("#result") + ".hidden");
    const earlyProof = browser.requests
      .slice(fromClose)
      .some(({ method, url }) => method === "GET" && url.includes("/evidence/"));
    await browser.evaluate("globalThis.finishDelivery()");
    await browser.until(
      "(" +
        status("ready") +
        " || " +
        status("denied") +
        ") && " +
        q("form") +
        '.getAttribute("aria-busy") === "false"',
      "committed follow-up restored or denied",
    );
    assert.equal(await text(q("#status") + ".dataset.state"), "ready");
    assert.equal(wasHidden, true);
    assert.equal(earlyProof, false);
    assert.equal(await browser.evaluate(shadow + '.querySelectorAll("#result .turn").length'), 2);
    assert.equal(await browser.evaluate(shadow + '.querySelectorAll(".citation:not([hidden])").length'), 1);
    const afterClose = browser.requests.slice(fromClose);
    const proof = "/evidence/" + session + "/" + token;
    assert.deepEqual(
      afterClose
        .filter(({ method, url }) => method === "GET" && url.includes("/evidence/"))
        .map(({ url }) => new URL(url).pathname.split("/evidence")[1]),
      [proof.slice("/evidence".length)],
    );
    assert.equal(
      afterClose.some(({ method }) => method === "DELETE"),
      false,
    );
    await evidence();
    assert.ok(browser.requests.at(-1)?.url.endsWith(proof));
  }

  async function reviewRegressions() {
    const site = "larkspur";
    const set = preview.scenario.setMode;
    const passed: string[] = [];
    const failed: string[] = [];
    async function scenario(name: string, check: () => Promise<void>) {
      set(site, "healthy");
      try {
        await check();
        passed.push(name);
      } catch (error) {
        failed.push(name + ": " + (error instanceof Error ? error.message : String(error)));
      }
    }

    const citations = () => browser.evaluate(shadow + '.querySelectorAll(".citation:not([hidden])").length');
    const outcome = async (input: string, message: string) => {
      assert.ok(await browser.evaluate(q("#outcome .turn") + " !== null"), "missing submitted question and status");
      assert.equal(await text(q("#outcome .turn-question") + ".textContent"), input);
      assert.ok((await text(q("#outcome .turn-status") + ".textContent")).includes(message));
    };
    const firstAnswer = async () => {
      await navigate(site, "light", 1200, 830);
      await open();
      await ask(questions[site]);
      await wait("ready");
      assert.match(await text(result), /18 days/u);
    };
    const closeAndReturn = async () => {
      await click("#close");
      await browser.until('document.activeElement?.id === "ask-widget"', "focus after close");
      await launch();
    };

    await scenario("F1 touch landscape and rotation", async () => {
      await browser.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      const measure = async (width: number, height: number) => {
        const value = await browser.evaluate(
          shadow +
            ` && (() => {
          const root = document.querySelector("ake-chat").shadowRoot;
          const dialog = root.querySelector("dialog");
          const box = dialog.getBoundingClientRect();
          const fields = ["#question", "#send"].map((id) => root.querySelector(id).getBoundingClientRect());
          return { modal: dialog.matches(":modal"), box: [box.x, box.y, box.width, box.height],
            reachable: fields.every((field) => field.top >= 0 && field.bottom <= innerHeight && field.height >= 32) };
        })()`,
        );
        assert.deepEqual(value, { modal: true, box: [0, 0, width, height], reachable: true });
      };
      try {
        await navigate("climate", "dark", 844, 390, preview.origin, "en", true);
        assert.equal(await browser.evaluate('matchMedia("(pointer: coarse)").matches'), true);
        const point = await browser.evaluate<{ x: number; y: number }>(
          '(() => { const box = document.querySelector("#ask-widget").getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()',
        );
        await browser.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
        await browser.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await wait("ready");
        await measure(844, 390);
        await metrics(390, 844, true);
        await browser.until("innerWidth === 390", "rotate portrait");
        await measure(390, 844);
        await metrics(844, 390, true);
        await browser.until("innerWidth === 844", "rotate landscape");
        await measure(844, 390);
      } finally {
        await browser.send("Emulation.setTouchEmulationEnabled", { enabled: false });
      }
    });

    await scenario("F2 submitted clarification prompt", async () => {
      await firstAnswer();
      set(site, "clarify");
      const followup = "What does following up mean?";
      await ask(followup);
      await wait("clarification_required");
      await outcome(followup, "Please clarify");
      assert.match(await text(result), /18 days/u);
    });

    await scenario("F3 quota preserves history and retry revalidates", async () => {
      await firstAnswer();
      await evidence();
      const session = calls("evidence").at(-1)?.operation.split("/")[1];
      assert.ok(session);
      set(site, "quota");
      const followup = "What happens under a temporary limit?";
      await ask(followup);
      await wait("rate_limited");
      assert.match(await text(result), /18 days/u);
      await outcome(followup, "chat limit");
      assert.equal(await citations(), 0);
      assert.equal(await browser.evaluate(q("blockquote") + " === null"), true);
      set(site, "quota-all");
      await closeAndReturn();
      await wait("rate_limited");
      assert.equal(await browser.evaluate(q("#result") + ".hidden"), true);
      set(site, "quota");
      await click("#retry");
      await wait("rate_limited");
      assert.equal(await browser.evaluate(q("#result") + ".hidden"), true);
      set(site, "healthy");
      await click("#retry");
      await wait("ready");
      assert.equal(await browser.evaluate(q("#result") + ".hidden"), false);
      assert.equal(await citations(), 1);
      await evidence();
      await ask(questions.followUp);
      await wait("ready");
      assert.equal(calls("questions").at(-1)?.question?.session, session);
      assert.equal(calls("questions").at(-1)?.caller, true);
      assert.equal(await browser.evaluate(shadow + '.querySelectorAll("#result .turn").length'), 2);
      assert.equal(await citations(), 1);
      set(site, "quota-all");
      await closeAndReturn();
      await wait("rate_limited");
      set(site, "clarify");
      await ask(followup);
      await wait("clarification_required");
      await outcome(followup, "Please clarify");
      assert.equal(await browser.evaluate(q("#result") + ".hidden"), false);
      assert.equal(await browser.evaluate(shadow + '.querySelectorAll("#result .turn").length'), 2);
      assert.equal(await citations(), 1);
    });

    await scenario("F4 cancelled question restores current evidence", async () => {
      await firstAnswer();
      const before = calls("questions").length;
      const proofCalls = calls("evidence").length;
      await browser.evaluate(`(() => {
        const original = globalThis.fetch;
        let intercept = true;
        globalThis.fetch = (url, options) => {
          if (!intercept || !String(url).endsWith("/capabilities")) return original(url, options);
          intercept = false;
          globalThis.waitingBeforeSend = true;
          return new Promise((resolve, reject) =>
            options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
        };
      })()`);
      await ask(questions.followUp);
      await browser.until("globalThis.waitingBeforeSend === true", "follow-up paused before send");
      await closeAndReturn();
      await wait("ready");
      assert.equal(calls("questions").length, before);
      assert.equal(calls("evidence").length, proofCalls + 1);
      assert.equal(await citations(), 1);
      await evidence();
      assert.match(await text(q("blockquote") + ".textContent"), /18 days/u);
    });

    await scenario("R2-1 omitted and explicit undefined filters are equivalent", async () => {
      await navigate(site, "light", 1200, 830);
      await browser.evaluate(`(async () => {
        const { createWidget } = await import("./widget.v1.js");
        globalThis.omitUnsetFilters = false;
        const widget = await createWidget({
          trigger: document.querySelector("#ask-widget"), site: "larkspur", apiBase: "/", title: "Larkspur",
          readFilters: () => ({
            ...(globalThis.omitUnsetFilters ? {} : { edition: undefined, asOf: undefined }),
            recordKinds: ["brief"], dimensions: { source: ["Larkspur Survey Office"] },
          }),
        });
        await widget.open();
      })()`);
      await wait("ready");
      const resets = calls("sessions").length;
      await ask(questions[site]);
      await browser.until(status("ready") + " || " + status("unavailable"), "optional filter outcome");
      assert.deepEqual(calls("questions").at(-1)?.question?.filters, {
        recordKinds: ["brief"],
        dimensions: { source: ["Larkspur Survey Office"] },
      });
      assert.match(await text(result), /18 days/u);
      assert.match(await text(scope), /2025-07-31/u);
      await browser.evaluate("globalThis.omitUnsetFilters = true");
      await ask(questions.followUp);
      await wait("ready");
      assert.equal(calls("sessions").length, resets);
      assert.ok(calls("questions").at(-1)?.question?.session);
      assert.equal(calls("questions").at(-1)?.caller, true);
      assert.equal(await browser.evaluate(shadow + '.querySelectorAll("#result .turn").length'), 2);
    });

    await scenario("R2-2 outage, reconnect and direct follow-up revalidate history", async () => {
      await firstAnswer();
      await evidence();
      const session = calls("evidence").at(-1)?.operation.split("/")[1];
      assert.ok(session);
      set(site, "outage");
      await ask(questions.followUp);
      await wait("unavailable");
      assert.equal(await browser.evaluate(q("#result") + ".hidden"), true);
      assert.equal(await citations(), 0);
      assert.equal(await browser.evaluate(q("blockquote") + " === null"), true);
      set(site, "healthy");
      const beforeRetry = calls("evidence").length;
      await click("#retry");
      await wait("ready");
      assert.equal(calls("evidence").length, beforeRetry + 1);
      assert.match(await text(result), /18 days/u);

      await browser.evaluate(`(() => {
        const original = globalThis.fetch;
        globalThis.failNextQuestion = true;
        globalThis.fetch = (url, options) => {
          if (options.method === "POST" && globalThis.failNextQuestion) {
            globalThis.failNextQuestion = false;
            return Promise.reject(new TypeError("Synthetic disconnection"));
          }
          return original(url, options);
        };
      })()`);
      await ask(questions.followUp);
      await wait("unavailable");
      assert.equal(await browser.evaluate(q("#result") + ".hidden"), true);
      await closeAndReturn();
      await wait("ready");
      assert.equal(await browser.evaluate(q("#result") + ".hidden"), false);
      assert.match(await text(result), /18 days/u);

      set(site, "outage");
      await ask(questions.followUp);
      await wait("unavailable");
      set(site, "healthy");
      const resume = preview.scenario.seen.length;
      await ask(questions.followUp);
      await wait("ready");
      const restored = preview.scenario.seen.slice(resume);
      const proof = restored.findIndex(({ operation }) => operation.startsWith("evidence/" + session));
      const submitted = restored.findIndex(({ operation }) => operation === "questions");
      assert.ok(proof >= 0 && submitted > proof);
      assert.equal(restored[submitted].question?.session, session);
      assert.equal(restored[submitted].caller, true);
      assert.equal(await browser.evaluate(shadow + '.querySelectorAll("#result .turn").length'), 2);
      assert.equal(await citations(), 1);
    });

    await scenario("R2-3 dated records and citation editions on both routes", async () => {
      for (const route of demoSites) {
        for (const [edition, asOf, expected] of [
          ["", "2025-05-31", "insufficient_evidence"],
          ["", "2025-06-30", "ready"],
          ["2025-07", "2025-06-30", "insufficient_evidence"],
          ["2025-06", "2025-06-29", "insufficient_evidence"],
        ]) {
          await navigate(route, "light", 1200, 830);
          await setHost("#edition", edition);
          await setHost("#as-of", asOf);
          await open();
          await ask(questions[route]);
          await browser.until(status("ready") + " || " + status("insufficient_evidence"), "historical cutoff outcome");
          assert.equal(await text(q("#status") + ".dataset.state"), expected, route + " " + edition + " " + asOf);
          if (expected === "ready") {
            assert.match(await text(result), /June/u);
            assert.match(await text(scope), /2025-06.*2025-06-30/u);
            await evidence();
            assert.match(await text(q(".reference") + ".textContent"), /Archive reference · 2025-06/u);
          } else {
            await expectNoResult();
          }
        }
      }
    });

    await scenario("R3 submit callback keeps v1 failure metadata and reports transport fallback", async () => {
      await navigate(site, "light", 1200, 830);
      await browser.evaluate(`(async () => {
        const { createWidget } = await import("./widget.v1.js");
        const original = globalThis.fetch;
        globalThis.fetch = async (url, options) => {
          if (options.method !== "POST") return original(url, options);
          const reply = globalThis.transportReply;
          if (reply === "offline") throw new TypeError("Synthetic disconnection");
          const response = reply ? new Response(reply.body, { status: reply.status }) : await original(url, options);
          globalThis.wireFailure = await response.clone().json().catch(() => undefined);
          return response;
        };
        const widget = await createWidget({
          trigger: document.querySelector("#ask-widget"), site: "larkspur", apiBase: "/", title: "Larkspur",
          submit: async (_context, send) => (globalThis.callbackResult = await send()),
        });
        await widget.open();
      })()`);
      set(site, "quota");
      await ask(questions[site]);
      await wait("rate_limited");
      const received = () => browser.evaluate("globalThis.callbackResult");
      const wire = await browser.evaluate<{ status: string; code: string; requestId: string }>(
        "globalThis.wireFailure",
      );
      assert.equal(wire.status, "rate_limited");
      assert.equal(wire.code, "rate_limited");
      assert.match(wire.requestId, /^[a-f0-9]{48}$/u);
      assert.deepEqual(await received(), wire);

      set(site, "healthy");
      const id = "a".repeat(48);
      for (const [httpStatus, state, code] of [
        [400, "invalid", "invalid"],
        [413, "invalid", "size"],
        [403, "denied", "session"],
        [403, "denied", "transition"],
        [503, "unavailable", "current_scope"],
      ] as const) {
        const failure = { status: state, code, requestId: id };
        await browser.evaluate(
          "globalThis.transportReply = " + JSON.stringify({ status: httpStatus, body: JSON.stringify(failure) }),
        );
        const capabilities = calls("capabilities").length;
        await ask(questions[site]);
        await wait(state);
        await browser.until(q("form") + '.getAttribute("aria-busy") === "false"', "failure completed");
        assert.deepEqual(await received(), failure);
        if (code === "transition") assert.equal(calls("capabilities").length, capabilities + 2);
      }

      for (const [reply, state] of [
        [{ status: 429, body: "Proxy rate limit" }, "rate_limited"],
        [{ status: 503, body: "<html>Proxy temporarily unavailable</html>" }, "unavailable"],
        [{ status: 200, body: '{"unexpected":true}' }, "unavailable"],
        ["offline", "unavailable"],
      ] as const) {
        await browser.evaluate(
          "globalThis.callbackResult = undefined; globalThis.transportReply = " + JSON.stringify(reply),
        );
        await ask(questions[site]);
        await wait(state);
        assert.deepEqual(await received(), { status: state });
      }
    });

    await scenario("R5-1 scope selection refreshes the configured route before switching", async () => {
      await navigate("climate", "light", 1200, 830);
      await browser.evaluate(`(async () => {
        const { createWidget } = await import("./widget.v1.js");
        globalThis.multiAllowed = true;
        const original = globalThis.fetch;
        globalThis.fetch = async (url, options) => {
          const response = await original(url, options);
          if (!globalThis.multiAllowed || !String(url).endsWith("/climate/capabilities")) return response;
          const body = await response.json();
          body.capabilities.push("multi-kb");
          return new Response(JSON.stringify(body), { status: response.status });
        };
        const widget = await createWidget({
          trigger: document.querySelector("#ask-widget"), site: "climate", apiBase: "/", title: "Scope gate",
          scopeSelector: { choices: [{ site: "larkspur", kbId: "larkspur", label: "Larkspur" },
            { site: "climate", kbId: "climate", label: "Climate" }] },
        });
        await widget.open();
      })()`);
      await wait("ready");
      assert.equal(await browser.evaluate(q("#chooser") + ".hidden"), false);
      await ask(questions.climate);
      await wait("ready");
      const choose = async (route: DemoSite = "larkspur") => {
        await browser.evaluate(
          "(" +
            q("#scopes") +
            ").value = " +
            JSON.stringify(route) +
            "; " +
            q("#scopes") +
            ".dispatchEvent(new Event('change'))",
        );
        await browser.until(q("form") + '.getAttribute("aria-busy") === "false"', "scope selection completed");
      };
      const probes = (route: string) => calls("capabilities").filter(({ site }) => site === route).length;
      await browser.evaluate("globalThis.multiAllowed = false");
      const primary = probes("climate");
      const target = probes("larkspur");
      const resets = calls("sessions").length;
      await choose();
      assert.equal(probes("climate"), primary + 1);
      assert.equal(probes("larkspur"), target);
      assert.equal(calls("sessions").length, resets);
      assert.equal(await browser.evaluate(q("#chooser") + ".hidden"), true);
      assert.match(await text(scope), /climate/u);
      assert.match(await text(result), /14-day/u);
      await ask(questions.followUp);
      await wait("ready");
      const continued = calls("questions").at(-1);
      assert.equal(continued?.site, "climate");
      assert.ok(continued?.question?.session && continued.caller);

      await browser.evaluate("globalThis.multiAllowed = true");
      await ask(questions.followUp);
      await wait("ready");
      assert.equal(await browser.evaluate(q("#chooser") + ".hidden"), false);
      await choose();
      assert.match(await text(scope), /larkspur/u);
      await expectNoResult();
      await ask(questions.larkspur);
      await wait("ready");
      assert.match(await text(result), /18 days/u);
      const beforeReturn = probes("climate");
      await browser.evaluate("globalThis.multiAllowed = false");
      await choose("climate");
      assert.equal(probes("climate"), beforeReturn + 1);
      assert.equal(await browser.evaluate(q("#chooser") + ".hidden"), true);
      assert.match(await text(scope), /larkspur/u);
      assert.match(await text(result), /18 days/u);
    });

    await scenario("R5-2 confirmed current-scope loss removes earlier evidence", async () => {
      await firstAnswer();
      await evidence();
      set(site, "provider");
      await ask(questions.followUp);
      await wait("unavailable");
      assert.equal(await browser.evaluate(q("#result") + ".hidden"), true);
      assert.match(await text(result), /18 days/u);
      assert.equal(await browser.evaluate(q("blockquote") + " === null"), true);
      set(site, "healthy");
      await click("#retry");
      await wait("ready");
      await evidence();

      set(site, "revoked");
      await ask(questions.followUp);
      await wait("unavailable");
      await expectNoResult();
      assert.equal(await browser.evaluate(q(".citation, blockquote") + " === null"), true);
    });

    for (const duringRetry of [false, true]) {
      await scenario("Edition change during " + (duringRetry ? "Retry" : "initial check"), async () => {
        await navigate(site, "light", 1200, 830);
        await setHost("#edition", "");
        set(site, "outage");
        if (duringRetry) {
          await launch();
          await wait("unavailable");
        }
        await browser.evaluate(`(() => {
          const send = globalThis.fetch;
          globalThis.fetch = async (url, options) => {
            const response = await send(url, options);
            if (!String(url).endsWith("/capabilities") || globalThis.delayedCheck) return response;
            globalThis.delayedCheck = response.status;
            await new Promise((_, reject) => {
              options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
            });
          };
        })()`);
        if (duringRetry) await click("#retry");
        else await launch();
        await browser.until("globalThis.delayedCheck === 503", "pending capabilities 503");
        assert.match(await text(scope), /All permitted/u);
        await setHost("#edition", "2025-06");
        assert.match(await text(scope), /2025-06/u);
        await expectNoResult();
        await wait("unavailable");
        assert.equal(await browser.evaluate(q("#retry") + ".hidden"), false);
        set(site, "healthy");
        await click("#retry");
        await wait("ready");
      });
    }

    await scenario("R6 committed follow-up finishes hidden and restores latest citation", async () => {
      await firstAnswer();
      await reopenCommittedQuestion();
      assert.match(await text(q("blockquote") + ".textContent"), /18 days/u);
    });

    set(site, "healthy");
    if (failed.length) throw new Error(failed.join("\n"));
    return passed;
  }

  try {
    const reviewed = await reviewRegressions();
    for (const site of demoSites) {
      for (const [width, height] of [
        [1200, 830],
        [390, 844],
      ]) {
        for (const theme of ["light", "dark"]) {
          const cold = await navigate(site, theme, width, height);
          await open();
          assert.equal(await text("getComputedStyle(" + pane + ").animationName"), "none");
          assert.equal(await text("getComputedStyle(" + pane + ").colorScheme"), theme);
          assert.match(await text(scope), new RegExp(site + ".*v1.*2025-07.*2025-07-31", "u"));
          assert.equal(await browser.evaluate(q("#chooser") + ".hidden"), true);
          const sizing: number[] = [];
          if (width > 680) {
            assert.equal(await browser.evaluate(pane + '.matches(":modal")'), false);
            const size = () => browser.evaluate<number>(pane + ".getBoundingClientRect().width");
            sizing.push(await size());
            await focus("#resize");
            await browser.key("ArrowLeft");
            sizing.push(await size());
            assert.ok(sizing[1] > sizing[0]);
            await pointerResize();
            sizing.push(await size());
            assert.ok(sizing[2] > sizing[1]);
            await focus("#resize");
            await browser.key("End");
            assert.ok((await size()) <= width - 48);
            await browser.key("Home");
            assert.equal(await size(), 340);
          } else {
            assert.equal(await browser.evaluate(pane + '.matches(":modal")'), true);
            assert.deepEqual(
              await browser.evaluate(
                "(() => { const box = " +
                  pane +
                  ".getBoundingClientRect(); return [box.x,box.y,box.width,box.height]; })()",
              ),
              [0, 0, width, height],
            );
          }
          const ax = await browser.send<{ nodes: { role: { value: string }; name?: { value: string } }[] }>(
            "Accessibility.getFullAXTree",
          );
          for (const role of ["dialog", "textbox", "status"])
            assert.ok(
              ax.nodes.some((node) => node.role.value === role),
              role,
            );
          assert.ok(ax.nodes.some(({ role, name }) => role.value === "button" && name?.value === "Close chat"));
          await ask(questions[site]);
          await browser.until(result + "?.includes('Verified response')", "verified response");
          await evidence();
          assert.match(await text(q("#result details") + ".textContent"), /Archive reference.*2025-07/u);
          assert.equal(await browser.evaluate(q("#result a") + " === null"), true);
          await ask(questions.followUp);
          await wait("ready");
          assert.deepEqual(await browser.evaluate(shadow + '.querySelectorAll(".turn-question").length'), 2);
          assert.match(await text(result), new RegExp(questions[site].replace(/[?]/gu, "\\?"), "u"));
          assert.ok((await text(result)).includes(questions.followUp));
          assert.equal(await browser.evaluate(shadow + '.querySelectorAll(".citation").length'), 1);
          const lastQuestion = calls("questions").at(-1);
          assert.ok(lastQuestion?.question?.session && lastQuestion.caller);
          assert.equal(await browser.evaluate(q("#result details") + ".open"), false);
          await browser.key("Escape");
          await browser.until('document.activeElement?.id === "ask-widget"', "focus returned with history");
          assert.equal(await browser.evaluate(q("#result") + ".hidden"), true);
          await open();
          assert.equal(await browser.evaluate(q("#result") + ".hidden"), false);
          assert.equal(await browser.evaluate(shadow + '.querySelectorAll(".turn").length'), 2);
          assert.equal(await browser.evaluate(shadow + '.querySelectorAll(".citation").length'), 1);
          const deletes = calls("sessions").length;
          await focus("#reset");
          await browser.key("Enter");
          await wait("resetDone");
          await expectNoResult();
          await browser.until(shadow + '.activeElement?.id === "question"', "scope reset focus");
          await browser.key("Escape");
          await browser.until('document.activeElement?.id === "ask-widget"', "focus returned after Escape");
          assert.equal(calls("sessions").length, deletes + 1);
          assert.ok(net().some((line) => line.includes(paths[site] + "widget.v1.js")));
          matrix.push({
            site,
            theme,
            width,
            height,
            cold,
            activated: net().filter((entry) => !cold.includes(entry)),
            accessibility: [
              "named dialog",
              "textbox",
              "live status",
              "close button",
              "keyboard activation and focus return",
            ],
            sizing,
            citation: "archive reference and verified quote",
            reset: "DELETE with caller",
          });
        }
      }
    }

    const site = "larkspur";
    const set = preview.scenario.setMode;
    await navigate(site, "light", 390, 844, preview.origin, "zh");
    await open();
    assert.equal(
      await browser.evaluate(
        "(() => { const range = document.createRange(); range.selectNodeContents(" +
          q("#send") +
          "); return range.getClientRects().length; })()",
      ),
      1,
    );
    await ask(questions.chineseLarkspur);
    await browser.until(result + "?.includes('虚构的云雀互助理赔简报')", "Chinese question and verified text");
    assert.equal(calls("questions").at(-1)?.question?.question, questions.chineseLarkspur);
    await evidence();
    assert.match(await text(q("blockquote") + ".textContent"), /十八天/u);
    await click("details.source-id > summary");
    assert.match(await text(q(".source-id code") + ".textContent"), /^[0-9a-f]{64}$/u);
    assert.equal(await browser.evaluate("localStorage.length + sessionStorage.length"), 0);
    assert.equal(await text("document.cookie"), "");
    assert.deepEqual(await browser.evaluate("indexedDB.databases()"), []);
    assert.deepEqual(await browser.evaluate("caches.keys()"), []);

    await navigate(site, "dark", 1200, 830);
    await open();
    set(site, "draft");
    await browser.evaluate(
      "globalThis.draftWasRendered = false; new MutationObserver(() => {" +
        "if (" +
        result +
        "?.includes('UNVERIFIED DRAFT SENTINEL')) globalThis.draftWasRendered = true;" +
        "}).observe(" +
        q("#result") +
        ", { subtree: true, childList: true, characterData: true })",
    );
    await ask(questions[site]);
    await wait("unavailable");
    await expectNoResult();
    assert.equal(await browser.evaluate("globalThis.draftWasRendered"), false);
    set(site, "wrong-scope");
    await ask(questions[site]);
    await wait("unavailable");
    await expectNoResult();
    set(site, "race");
    await ask(questions[site]);
    await wait("unavailable");
    await expectNoResult();
    set(site, "unsafe");
    await ask(questions[site]);
    await browser.until(result + "?.includes('javascript:alert(1)')", "Markdown rendered as literal text");
    await evidence();
    assert.equal(await browser.evaluate(q("#result a, #result img, #result script") + " === null"), true);
    assert.equal(await browser.evaluate("globalThis.executed"), undefined);
    set(site, "linked");
    await ask(questions[site]);
    await wait("ready");
    await evidence();
    assert.equal(await text(q("#result a") + ".href"), "https://evidence.example/approved-record");
    assert.match(await text(q(".reference") + ".textContent"), /Page 7/u);
    set(site, "conflict");
    await ask(questions[site]);
    await browser.until(result + "?.includes('Conflicting evidence')", "conflicting scope");
    assert.equal(await browser.evaluate(shadow + '.querySelectorAll("#result .turn:last-child article").length'), 2);
    set(site, "clarify");
    await ask(questions[site]);
    await wait("clarification_required");
    assert.match(await text(result), /Conflicting evidence/u);
    assert.equal(await browser.evaluate(shadow + '.querySelectorAll(".citation:not([hidden])").length'), 2);
    set(site, "quota");
    await ask(questions[site]);
    await wait("rate_limited");
    assert.match(await text(result), /Conflicting evidence/u);
    assert.equal(await browser.evaluate(shadow + '.querySelectorAll(".citation:not([hidden])").length'), 0);

    set(site, "outage");
    await ask(questions[site]);
    await wait("unavailable");
    assert.equal(await browser.evaluate(q("#result") + ".hidden"), true);
    assert.equal(await browser.evaluate(q("#retry") + ".hidden"), false);
    await setHost("#source", "Pine Ward Research");
    assert.equal(await browser.evaluate(status("unavailable")), true);
    assert.equal(await browser.evaluate(q("#retry") + ".hidden"), false);
    await expectNoResult();
    assert.match(await text(scope), /Pine Ward Research/u);
    assert.match(await text('document.querySelector("#selection").textContent'), /Pine Ward Research/u);
    await hostClick("#globe-plus");
    assert.equal(await text('document.querySelector("#globe-scale").textContent'), "115%");
    await hostClick('nav a[href="#coverage"]');
    assert.equal(await text("location.hash"), "#coverage");
    await hostClick("#more");
    await browser.until(
      'document.querySelectorAll("#publication-list article").length === 2',
      "lazy pagination during outage",
    );
    set(site, "healthy");
    await click("#retry");
    await wait("ready");
    assert.match(await text(scope), /Pine Ward Research/u);

    await navigate(site, "light", 1200, 830);
    await setHost("#edition", "2025-06");
    await setHost("#as-of", "2025-06-30");
    await open();
    await ask(questions[site]);
    await browser.until(result + "?.includes('Qualified conclusion')", "historical qualified response");
    assert.match(await text(scope), /2025-06-30/u);
    await evidence();
    assert.match(await text(q("blockquote") + ".textContent"), /20-day/u);
    await assertNothingLeaked("16 days");
    await click(cite);
    set(site, "corrected");
    await click(cite);
    await wait("transition");
    await expectNoResult();
    await assertNothingLeaked("16 days");
    assert.equal(await browser.evaluate(q("#send") + ".disabled"), true);
    assert.equal(await browser.evaluate(q("#accept") + ".hidden"), false);
    await click("#accept");
    await ask(questions[site]);
    await browser.until(result + "?.includes('20-day')", "same historical scope on new release");
    const transitioned = calls("questions").at(-1);
    assert.ok(transitioned?.question?.session && transitioned.question.transition && transitioned.caller);
    await evidence();
    await assertNothingLeaked("16 days");
    await setHost("#edition", "2025-07");
    await setHost("#as-of", "2025-07-31");
    await expectNoResult();
    await ask(questions[site]);
    await browser.until(result + "?.includes('16 days')", "new scope after explicit transition");
    assert.equal(calls("questions").at(-1)?.question?.session, undefined);

    set(site, "delayed-evidence");
    const oldCount = calls("evidence").length;
    await click(cite);
    for (let poll = 0; calls("evidence").length === oldCount && poll < 80; poll++) {
      await browser.evaluate("new Promise((resolve) => setTimeout(resolve, 25))");
    }
    assert.equal(calls("evidence").length, oldCount + 1);
    await click("#reset");
    preview.scenario.completeEvidence();
    await wait("resetDone");
    await expectNoResult();
    set(site, "corrected");
    await ask(questions[site]);
    await browser.until(result + "?.includes('16 days')", "fresh verified result");
    set(site, "revoked-source");
    await click(cite);
    await wait("denied");
    await expectNoResult();
    await ask(questions[site]);
    await wait("insufficient_evidence");
    await expectNoResult();
    set(site, "revoked");
    await ask(questions[site]);
    await wait("unavailable");
    await expectNoResult();

    let realHttp:
      | {
          climate: string;
          english: string;
          chinese: string;
          network: string[];
          invalidFollowUp: { httpStatus: number; turns: number[]; reusedSession: boolean };
          committedReopen: string;
        }
      | undefined;
    if (climateApi) {
      const actual = await startPreview(port, climateApi);
      try {
        await navigate("climate", "dark", 1200, 830, actual.origin, "zh");
        await open();
        await ask(questions.climate);
        await browser.until(result + "?.includes('climate v1 published example data.')", "real #22 English response");
        await evidence();
        assert.match(await text(q("blockquote") + ".textContent"), /climate v1 published example data\./u);
        await browser.evaluate(`(() => {
          const original = globalThis.fetch;
          globalThis.fetch = async (url, options) => {
            const response = await original(url, options);
            if (options.method === "POST") globalThis.lastQuestionHttp = response.status;
            return response;
          };
        })()`);
        const verifiedTurns = () => browser.evaluate<number>(shadow + '.querySelectorAll("#result .turn").length');
        const citationPaths = () =>
          browser.requests
            .filter(({ method, url }) => method === "GET" && url.startsWith(climateApi + "/v1/sites/climate/evidence/"))
            .map(({ url }) => url);
        const originalProof = citationPaths().at(-1);
        assert.ok(originalProof);
        const oversized = "汉".repeat(1500);
        const turns = [await verifiedTurns()];
        await ask(oversized);
        await wait("invalid");
        turns.push(await verifiedTurns());
        const httpStatus = await browser.evaluate<number>("globalThis.lastQuestionHttp");
        assert.equal(httpStatus, 413);
        assert.equal(await text(q("#outcome .turn-question") + ".textContent"), oversized);
        assert.match(await text(q("#outcome .turn-status") + ".textContent"), /被拒绝/u);
        const activeCitations = await browser.evaluate<number>(
          shadow + '.querySelectorAll(".citation:not([hidden])").length',
        );
        if (activeCitations) {
          await evidence();
          assert.equal(citationPaths().at(-1), originalProof);
          assert.match(await text(q("blockquote") + ".textContent"), /climate v1 published example data\./u);
        }
        await reopenCommittedQuestion();
        turns.push(await verifiedTurns());
        const posts = browser.requests
          .filter(
            ({ method, url, postData }) =>
              method === "POST" && url === climateApi + "/v1/sites/climate/questions" && postData,
          )
          .map(({ postData }) => JSON.parse(postData!) as { question: string; session?: string });
        const priorSession = new URL(originalProof).pathname.split("/").at(-2);
        const sameSession = Boolean(
          priorSession &&
          posts.find(({ question }) => question === oversized)?.session === priorSession &&
          posts.find(({ question }) => question === questions.followUp)?.session === priorSession,
        );
        assert.equal(sameSession, true);
        assert.deepEqual(turns, [1, 1, 2]);
        assert.equal(activeCitations, 1);
        assert.ok((await text(result)).includes(questions.climate));
        assert.ok((await text(result)).includes(questions.followUp));
        assert.equal(await browser.evaluate(shadow + '.querySelectorAll(".citation").length'), 1);
        await ask(questions.chineseClimate);
        await wait("insufficient_evidence");
        assert.equal(await browser.evaluate(shadow + '.querySelectorAll("#result .turn").length'), 2);
        assert.equal(await browser.evaluate(shadow + '.querySelectorAll(".citation:not([hidden])").length'), 1);
        assert.ok(
          browser.requests.some(
            ({ method, url, postData }) =>
              method === "POST" &&
              url === climateApi + "/v1/sites/climate/questions" &&
              postData &&
              JSON.parse(postData).question === questions.chineseClimate,
          ),
        );
        assert.match(await text(q("#status") + ".textContent"), /没有足够证据/u);
        assert.equal(await text(q("#outcome .turn-question") + ".textContent"), questions.chineseClimate);
        assert.match(await text(q("#outcome .turn-status") + ".textContent"), /没有足够证据/u);
        realHttp = {
          climate: "local #22 offline.ts service",
          english: "verified answer, quotation and session follow-up",
          chinese: "original Unicode question reached v1; localized insufficient-evidence response",
          network: net(),
          invalidFollowUp: { httpStatus, turns, reusedSession: sameSession },
          committedReopen: "same v1 session, two visible turns, only the newest revalidated citation",
        };
      } finally {
        await actual.close();
      }
    }

    return {
      product: browser.product,
      matrix,
      reviewed,
      realHttp: realHttp ?? "not requested",
      fictionalUnicode: "verified answer and citation",
      offlineFailures: [
        "draft rejected without flash",
        "unexpected scope and first-POST release rejected",
        "unsafe link and markup",
        "missing URL",
        "approved link and locator",
        "conflicting evidence",
        "clarification",
        "quota",
        "outage with host still usable",
        "historical correction and explicit transition",
        "reset during citation race",
        "source revocation",
        "release revocation",
      ],
      demonstratedFailure: {
        response: 503,
        widget: "unavailable with retry",
        host: ["filters", "globe", "navigation", "pagination"],
      },
      sessionHistory: "Current question and prior verified turns; only newest citation; revalidated on reopening",
      storage: "No local or session storage, cookies, IndexedDB, or cache entries",
    };
  } finally {
    await browser.close();
  }
}
