import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";
import { demoSites, replay } from "./replay.ts";
import type { DemoSite } from "./replay.ts";

export const paths = { climate: "/AI-climate-monitor/", larkspur: "/AI-Actuarial-CaseStudy/" };
const fixtures = new URL("../fixtures/demo/", import.meta.url);
const fixture = (name: string) => readFile(new URL(name, fixtures), "utf8");
const contentTypes = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json; charset=utf-8",
};
type Asset = { body: Buffer; type: string };

export function localApi(value: string): string {
  const url = new URL(value);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error("Climate HTTP rehearsal requires http://127.0.0.1:<port>.");
  return url.origin;
}

export async function build(climateApi?: string): Promise<Map<string, Asset>> {
  const [source, css, hostCss, hostJs] = await Promise.all([
    readFile(new URL("index.ts", import.meta.url), "utf8"),
    fixture("widget.v1.css"),
    fixture("demo.css"),
    fixture("demo.js"),
  ]);
  const js = stripTypeScriptTypes(source);
  const assets = new Map<string, Asset>();
  function put(name: string, body: string, type: keyof typeof contentTypes) {
    assets.set(name, { body: Buffer.from(body), type: contentTypes[type] });
  }
  for (const site of demoSites) {
    const directory = paths[site];
    const api = site === "climate" && climateApi ? localApi(climateApi) : "/";
    put(directory, (await fixture(site + ".html")).replace("__CHAT_BASE__", api), "html");
    put(directory + "widget.v1.js", js, "js");
    put(directory + "widget.v1.css", css, "css");
    put(directory + "demo.js", hostJs, "js");
    put(directory + "demo.css", hostCss, "css");
    put(
      directory + "publications.json",
      JSON.stringify([
        site === "climate"
          ? { title: "June 2025 climate bulletin", description: "Synthetic publication from the local rehearsal." }
          : {
              title: "Pine Ward underwriting memo",
              description: "Second fictional publication from the Larkspur collection.",
            },
      ]),
      "json",
    );
  }
  return assets;
}

export function bundle(assets: Map<string, Asset>) {
  return ["widget.v1.js", "widget.v1.css"].map((file) => {
    const { body } = assets.get(paths.climate + file)!;
    return { file, bytes: body.length, sha256: createHash("sha256").update(body).digest("hex") };
  });
}

export async function writeDemo(assets: Map<string, Asset>, path: string) {
  for (const [urlPath, { body }] of assets) {
    const destination = join(path, urlPath.slice(1), ...(urlPath.endsWith("/") ? ["index.html"] : []));
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, body, { flag: "wx" });
  }
}

export async function startPreview(port: number, climateApi?: string) {
  const assets = await build(climateApi);
  const scenario = replay();
  const server = createServer((request, response) => {
    const path = request.url?.split("?", 1)[0] ?? "/";
    const route = /^\/v1\/sites\/(climate|larkspur)\/(.+)$/u.exec(path);
    if (route) {
      void scenario.respond(route[1] as DemoSite, route[2], request, response).catch(() => {
        if (!response.headersSent) response.writeHead(503);
        response.end();
      });
      return;
    }
    if (request.method === "GET") {
      const asset = assets.get(path.endsWith("/index.html") ? path.slice(0, -"index.html".length) : path);
      if (asset) {
        response.writeHead(200, {
          "Content-Type": asset.type,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store",
        });
        response.end(asset.body);
        return;
      }
      const directory = Object.values(paths).find((item) => item.slice(0, -1) === path);
      if (directory) {
        response.writeHead(308, { Location: directory });
        response.end();
        return;
      }
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No preview listener.");
  return {
    origin: "http://127.0.0.1:" + address.port,
    assets,
    scenario,
    close: async () => {
      scenario.completeEvidence();
      await new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      });
    },
  };
}
