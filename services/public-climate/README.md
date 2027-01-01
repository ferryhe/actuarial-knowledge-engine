# Public Climate archive trial

The service answers from the eight published AI Climate Monitor editions, using the pinned public catalogue and archive chunks. The snapshot advertises public-beta and contains a digest of the exact decoded inputs. Each result gives the edition, source and archived quotation through the widget's evidence endpoint. A direct HTTPS link appears when the cited record supplies one. For a unique title or an unambiguous follow-up, the service answers publisher, link and publication date questions directly from the archived record. It never substitutes an event date or an observation period for a publication date. The public trial shares the v1 widget API with chat and uses its own publication scope and SQLite ledger.

Edition filters accept the website's exact report IDs, such as 2026-12-7. An omitted edition searches across the eight published editions. Public visibility is fixed. Optional record kinds are updates, events and summary. The source and region dimensions accept the exact archived source identifier and country code. An explicit as-of date filters dated updates. Event dates describe events, and the archive does not record a publication day for every edition or entry. A follow-up inherits its session filters. To change editions, reset or open a fresh conversation.

The service lists recent updates, edition overviews and upcoming events directly from the archive. Country in a story is matched against the original text. Publisher country identifies where the source organization is based. A publisher-country list can include separately labeled local stories and updates from publishers based in that country.

For facts, explanations, topical summaries and comparisons, the existing Messages call writes a short answer in the question's language and identifies the numbered sentence supporting each part. The service resolves these references against the pinned archive and retains the original quote, byte offsets, digest and approved link behind each evidence handle. It labels generated answers with `assessment: "qualified"`. This verifies the original passage, not the model's interpretation. The ordinary edition overview remains available without a provider call.

Chat can report a difference or arithmetic mean from two temperatures on the same scale or two percentages in a single quote. The service recomputes the result with exact decimal arithmetic. Rate differences use percentage points. For example, a passage reporting 2.05 °C and 1.8 °C supports a gap of 0.25 °C. The evidence handle still opens the original passage.

For a comparison of two named editions, the service selects one relevant summary passage per edition in question order before asking Chat for the contrast. It attaches each finding to the corresponding archived passage and returns a comparison only when both citations are available.

When the local search has weak matches, the provider can suggest a controlled search intent or English keywords for questions in either language. The service validates the suggestions and reapplies the selected scope. If a search returns no evidence, try an original publication keyword. A verified response means the quotation and its location match the public archive. General fact checking is outside that verification.

## Run

Use Node.js 24 or a Node 24 container, with one service instance, a durable local volume and the whole engine checkout available read-only. Mount only the site's published docs/data as the archive. Set AKE_PUBLIC_ARCHIVE to its absolute path. Mount the Anthropic key as a read-only secret file at /run/secrets/anthropic_api_key, or set AKE_PUBLIC_KEY_FILE to its absolute path. Keep the archive, secret and application outside the writable volume. The API listens on 0.0.0.0:8787. Both approved browser origins use the same HTTPS API base.

Initialize a new durable ledger exactly once from the checkout root. The first command reserves USD 0.005 on the initial UTC day for earlier calls. The serving process reopens that ledger on restart.

~~~sh
export AKE_PUBLIC_ARCHIVE=/srv/ake/public-data
export AKE_PUBLIC_LEDGER=/var/lib/ake-public/budget.sqlite
AKE_PUBLIC_INITIAL_NANOUSD=5000000 node services/public-climate/src.ts init-ledger
node services/public-climate/src.ts
~~~

In a read-only container mount /var/lib/ake-public as its only writable volume, including room for SQLite's rollback journal. Grant that directory to the unprivileged service account. Use the same volume for upgrades and rollbacks. Keep the volume local and durable, including during rollout. A missing, invalid or blocked ledger prevents paid requests. Preserve the accounting history when investigating a failed instance.

The shared cap is USD 0.50 per UTC day. SQLite commits the full per-request reservation before a request is sent. Successful metering frees the unused amount. A turn that spans midnight charges both dates. Unknown charges hold allowance on the original UTC day and the following UTC day, then expire. Billing uses the approved Haiku price tier. The service sends at most two bounded Messages requests per turn, for search planning and cited answers, within one 12-second deadline. It sends neither retries, tools nor cache writes. Any unexpected pricing-tier or model response blocks future sends. Browser requests carry a conversation handle and a separate caller handle. Sessions expire after 15 minutes. The service keeps public citation state in memory and does not log questions, answers, keys or raw client details. Asking a question sends it and a few published passages to Anthropic.

Use Get /healthz and Get /readyz for probes. A readiness check makes no provider call. Ask either question using edition 2026-12-7, then expand its evidence from the same session.

- What did WMO report about November 2026 temperatures?
- 世界气象组织如何描述2026年11月的气温？

Run node --test services/public-climate/public.test.ts for the synthetic HTTP and accounting tests. With AKE_PUBLIC_ARCHIVE pointing to the published local directory, the same command also verifies the real archive and both languages offline.
