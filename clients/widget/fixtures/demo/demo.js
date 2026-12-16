const html = document.documentElement;
const host = document.body;
const theme = document.querySelector("#theme");
const trigger = document.querySelector("#ask-widget");
const launchStatus = document.querySelector("#launch-status");
const edition = document.querySelector("#edition");
const asOf = document.querySelector("#as-of");
const source = document.querySelector("#source");
const category = document.querySelector("#category");
const selection = document.querySelector("#selection");
const climate = host.dataset.site === "climate";
const params = new URLSearchParams(location.search);
const locale = params.get("lang") === "zh" ? "zh" : "en";
const readFilters = () => ({
  ...(edition.value ? { edition: edition.value } : {}),
  ...(asOf.value ? { asOf: asOf.value } : {}),
  recordKinds: [category.value],
  dimensions: { [climate ? "region" : "source"]: [source.value] },
});

let widget;
let loading = false;
function changeTheme(dark) {
  html.dataset.theme = dark ? "dark" : "light";
  theme.setAttribute("aria-pressed", dark);
  theme.textContent = dark ? "Light mode" : "Dark mode";
}
changeTheme(params.get("theme") === "dark");
theme.addEventListener("click", () => changeTheme(html.dataset.theme !== "dark"));
function updateFilters() {
  selection.textContent = [edition.selectedOptions[0].text, source.selectedOptions[0].text, category.selectedOptions[0].text].join(" · ");
  widget?.syncScope();
}
for (const filter of [edition, asOf, source, category]) filter.addEventListener("change", updateFilters);
updateFilters();

let zoom = 100;
for (const [id, step] of [["#globe-plus", 15], ["#globe-minus", -15]]) {
  document.querySelector(id).addEventListener("click", () => {
    zoom = Math.max(70, Math.min(160, zoom + step));
    document.querySelector("#globe-scale").textContent = zoom + "%";
    document.querySelector("#globe").style.setProperty("--zoom", zoom / 100);
  });
}

const more = document.querySelector("#more");
more.addEventListener("click", async () => {
  more.disabled = true;
  try {
    const response = await fetch(new URL("publications.json", location.href));
    if (!response.ok) throw new Error();
    for (const entry of await response.json()) {
      const article = document.createElement("article");
      const title = document.createElement("h3");
      const description = document.createElement("p");
      title.textContent = entry.title;
      description.textContent = entry.description;
      article.append(title, description);
      document.querySelector("#publication-list").append(article);
    }
    more.textContent = "All publications loaded";
  } catch {
    more.textContent = "Retry loading publications";
    more.disabled = false;
  }
});

trigger.addEventListener("click", async () => {
  if (loading) return;
  loading = true;
  try {
    launchStatus.textContent = "";
    if (!widget) {
      const { createWidget } = await import("./widget.v1.js");
      widget = await createWidget({ trigger, site: host.dataset.site, apiBase: host.dataset.chatBase,
        title: climate ? "Ask Climate AI" : "Ask Larkspur Research", locale, readFilters,
        filterLabels: { region: "Region", source: "Source" } });
    }
    await widget.open();
  } catch {
    launchStatus.textContent = "Chat could not load. Activate the button to retry.";
  } finally {
    loading = false;
  }
});
