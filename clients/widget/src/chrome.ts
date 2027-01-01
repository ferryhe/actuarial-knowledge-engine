import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

type Reply = { id?: number; result?: unknown; error?: { message: string }; method?: string; params?: unknown };
type NetworkEvent = { request: { url: string; method: string; postData?: string } };
export type RequestEntry = NetworkEvent["request"];

async function executable(preferred?: string) {
  const drive = process.env.SystemRoot?.slice(0, 2) ?? "C:";
  const windows = [drive + "\\Program Files", drive + "\\Program Files (x86)"].map((directory) =>
    join(directory, "Google", "Chrome", "Application", "chrome.exe"),
  );
  const defaults =
    process.platform === "win32"
      ? windows
      : process.platform === "darwin"
        ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/opt/google/chrome/chrome",
            "/snap/bin/chromium",
          ];
  for (const candidate of preferred ? [resolve(preferred)] : defaults) {
    if (
      await access(candidate).then(
        () => true,
        () => false,
      )
    )
      return candidate;
  }
  throw new Error("Chrome or Chromium was not found. Supply --chrome with its executable path.");
}

export async function chrome(preferred?: string) {
  const binary = await executable(preferred);
  const profile = await mkdtemp(join(tmpdir(), "ake-widget-chrome-"));
  const systemRoot = process.env.SystemRoot;
  const data = join(profile, "browser-data");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH:
      process.env.PATH ??
      (systemRoot ? [join(systemRoot, "System32"), systemRoot].join(delimiter) : "/usr/bin:/bin:/usr/sbin:/sbin"),
  };
  if (systemRoot && !process.env.LOCALAPPDATA) {
    const home = join(profile, "home");
    const local = join(home, "AppData", "Local");
    const roaming = join(home, "AppData", "Roaming");
    await Promise.all([mkdir(local, { recursive: true }), mkdir(roaming, { recursive: true })]);
    Object.assign(env, {
      SystemDrive: systemRoot.slice(0, 2),
      USERPROFILE: home,
      HOMEDRIVE: home.slice(0, 2),
      HOMEPATH: home.slice(2),
      LOCALAPPDATA: local,
      APPDATA: roaming,
    });
  }
  const child = spawn(
    binary,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      "--user-data-dir=" + data,
      "--disable-background-networking",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
      ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
      "about:blank",
    ],
    { env, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] },
  );
  let startupError = "";
  child.stderr.on("data", (value: Buffer) => {
    startupError = (startupError + value.toString()).slice(-3000);
  });
  const exited = once(child, "exit").catch(() => []);
  let launchError: unknown;
  child.once("error", (error) => {
    launchError = error;
  });
  let socket: WebSocket | undefined;
  async function close() {
    socket?.close();
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await exited;
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }

  try {
    const debugFile = join(data, "DevToolsActivePort");
    let ws = "";
    for (let attempt = 0; !ws && attempt < 120; attempt++) {
      if (launchError) throw launchError;
      if (child.exitCode !== null) break;
      try {
        const port = (await readFile(debugFile, "utf8")).split("\n")[0].trim();
        const response = await fetch("http://127.0.0.1:" + port + "/json/list");
        const targets = (await response.json()) as { type: string; webSocketDebuggerUrl: string }[];
        ws = targets.find((target) => target.type === "page")?.webSocketDebuggerUrl ?? "";
      } catch {}
      if (!ws) await delay(100);
    }
    if (!ws) throw new Error("Chrome did not start its local debugging socket. " + startupError.trim());
    const channel = new WebSocket(ws);
    socket = channel;
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Chrome debugging connection timed out.")), 10_000);
      channel.onopen = () => {
        clearTimeout(timeout);
        resolve();
      };
      channel.onerror = () => {
        clearTimeout(timeout);
        reject(new Error("Chrome debugging connection failed."));
      };
    });

    let sequence = 0;
    const waiting = new Map<number, (reply: Reply) => void>();
    const requests: RequestEntry[] = [];
    channel.onmessage = ({ data }) => {
      const reply = JSON.parse(String(data)) as Reply;
      if (reply.id !== undefined) waiting.get(reply.id)?.(reply);
      else if (reply.method === "Network.requestWillBeSent") requests.push((reply.params as NetworkEvent).request);
    };

    function send<T = unknown>(method: string, params = {}): Promise<T> {
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          waiting.delete(id);
          reject(new Error("Chrome command timed out: " + method));
        }, 10_000);
        waiting.set(id, (reply) => {
          clearTimeout(timeout);
          waiting.delete(id);
          if (reply.error) reject(new Error(method + ": " + reply.error.message));
          else resolve(reply.result as T);
        });
        channel.send(JSON.stringify({ id, method, params }));
      });
    }

    async function evaluate<T>(expression: string): Promise<T> {
      const reply = await send<{ result: { value: T; description?: string }; exceptionDetails?: unknown }>(
        "Runtime.evaluate",
        { expression, returnByValue: true, awaitPromise: true },
      );
      if (reply.exceptionDetails) throw new Error(reply.result.description ?? "Browser expression failed.");
      return reply.result.value;
    }

    async function until(expression: string, label: string) {
      for (let i = 0; i < 120; i++) {
        try {
          if (await evaluate(expression)) return;
        } catch {}
        await delay(50);
      }
      throw new Error("Browser assertion timed out: " + label);
    }

    async function key(key: string) {
      const codes: Record<string, number> = {
        Enter: 13,
        Tab: 9,
        Escape: 27,
        ArrowLeft: 37,
        ArrowRight: 39,
        Home: 36,
        End: 35,
      };
      const event = { key, code: key, windowsVirtualKeyCode: codes[key], nativeVirtualKeyCode: codes[key] };
      await send(
        "Input.dispatchKeyEvent",
        key === "Enter"
          ? { type: "keyDown", ...event, text: "\r", unmodifiedText: "\r" }
          : { type: "rawKeyDown", ...event },
      );
      await send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
    }

    await send("Network.enable");
    await send("Page.enable");
    const version = await send<{ product: string }>("Browser.getVersion");
    return { send, evaluate, until, key, close, requests, product: version.product };
  } catch (error) {
    await close();
    throw error;
  }
}
