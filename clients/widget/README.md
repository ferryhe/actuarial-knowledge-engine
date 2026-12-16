# Verified chat widget

The widget opens from an existing page button. It loads its versioned JavaScript and CSS on activation and uses the site's chat v1 routes. The two demos use separate project paths and records. Larkspur Mutual Research and its publications are fictional.

## Run the previews

Use Node.js 24 and an installed Chrome or Chromium. The regular test suite does not launch Chrome. The preview CLI checks the installed browser at standard Windows, macOS and Linux paths. Use `--chrome /path/to/chrome` for another location.

From `clients/widget`:

~~~sh
node src/cli.ts preview-test --request fixtures/preview-test.json --out ./out/demo
node src/cli.ts serve --port 43823
~~~

- Climate Monitor at `http://127.0.0.1:43823/AI-climate-monitor/`.
- Larkspur Mutual Research at `http://127.0.0.1:43823/AI-Actuarial-CaseStudy/`.
- Add `?theme=dark` for dark mode or `?lang=zh` for Chinese widget labels.
- Ask Climate “What published example data is available?” or Larkspur “What do the published claims figures show?” The Larkspur replay also returns a verified Chinese quotation for “已发布的理赔数据说明了什么？”.

The CLI requires a fresh output directory. It exits after driving the browser and writes `browser-report.json`, its SHA-256, and `sites/` with the two static previews and versioned assets. The report includes file sizes, cold navigation requests, activated requests, keyboard and accessibility checks, and a demonstrated service outage. The standalone verification command from the repository root is `npm run verify -- clients/widget`.

### Exercise the #22 HTTP contract

Run the existing synthetic server from the repository root in one PowerShell.

~~~powershell
$env:AKE_CHAT_ORIGIN = 'http://127.0.0.1:43823'
$env:AKE_CHAT_PORT = '8787'
node services/chat/src/cli.ts serve --config services/chat/fixtures/offline.ts
~~~

In a second PowerShell from `clients/widget`, run either command.

~~~powershell
node src/cli.ts serve --port 43823 --climate-api http://127.0.0.1:8787
node src/cli.ts preview-test --request fixtures/preview-test.json --out ./out/http --port 43823 --climate-api http://127.0.0.1:8787
~~~

Run the commands separately because they use the same preview port. Climate uses the local v1 HTTP service in this mode. Larkspur retains its independent replay. The Climate fixture recognizes its published English question and the follow-up “What does it say?”. The CLI sends “有哪些已发布的示例数据？” in the original Unicode and checks the localized insufficient-evidence state. The fixture's recognized questions are fixed. Only the Larkspur replay demonstrates a verified Chinese reply.

### Browser controls

The desktop panel opens beside the page. Drag the visible left resize handle, or focus it and use Left and Right arrows to change the width, Home for the minimum and End for the viewport limit. The mobile view fills the viewport in portrait and landscape. Esc or Close returns focus to the launch button. Retry checks availability again after a failed service request.

Each verified turn displays its question and answer. Only the newest verified turn can expand evidence. A more recent release requires explicit confirmation before sending a question with `transition: true` on the old session. Filters stay tied to the host's selection. Changing them or resetting discards the previous session, clears the panel and leaves host controls intact. Closing returns focus immediately. A question already handed to the transport can finish while the panel is closed. Reopening waits for that result and rechecks the active release and latest citation permissions before showing the in-memory conversation. When a response needs clarification or has insufficient evidence, the submitted question stays beside that status. A quota limit keeps the current conversation in memory and hides citations until the service can verify them again. If the service disconnects or is temporarily unavailable, the conversation stays hidden until the current scope and latest evidence can be verified again. Retry runs those checks. A v1 `current_scope` response clears the conversation because the service could not verify the published scope. Other temporary scope errors that use that same code also clear the conversation.

Evidence displays a plain-text quotation and an archive reference. Expand the source identifier to copy the v1 source ID. The optional `evidence.approvedUrl` and `evidence.page` extensions enable links and page locators only if supplied by the approved response. The current v1 reference has neither field.

## Static-site integration

Copy `widget.v1.js` and `widget.v1.css` from the generated project directory to the matching site folder. Use the appropriate [Climate snippet](fixtures/snippets/climate.html) or [Actuarial AI snippet](fixtures/snippets/actuarial.html). The second snippet uses a placeholder for the future approved route. Add the trigger to the site's existing page alongside its own navigation, globe and archive paging.

The host supplies its approved API base, locale, current filter reader and a callback registration for filter changes. Map the site's public filters to the v1 fields supported by its route. Month maps to `edition`, cutoff date maps to `asOf`, category maps to `recordKinds`, and supported source or region maps to a key in `dimensions`. The widget displays requested filters on activation and the effective values returned with a verified result. Its theme follows the host's `data-theme="dark"` and accepts `--ake-*` style properties from the page. Serve the bundle and stylesheet together under the project path.

`src/index.ts` is the typed public entry. A host may supply `submit(context, send)` to handle submission through the same typed contract. `context` contains the selected site, question, public caller handle when issued and abort signal. `send()` submits through the default v1 transport. A v1 failure returns its original `status`, `requestId` and `code`. Transport failures without a valid v1 body return a `TransportFailure` with status only. Custom responses go through the same verified-state and scope checks. If a protected site needs a session bearer, `getBearer()` reads a host-managed short-lived bearer in memory. Keep secrets out of static pages. The API must grant the exact page origin to each approved route.

The pilot shows a single scope. An optional host `scopeSelector.choices` lists approved site routes and their expected KB IDs. The select appears when the configured site server advertises `multi-kb`. Each reader selection rechecks that capability on the original site before checking the selected site's KB and switching. The current #22 service advertises single KB.
