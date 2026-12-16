import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { demoConfig, prepareMounts } from "../src/demo.ts";
import type { Deployment } from "../src/index.ts";

export default async function setup(): Promise<Deployment> {
  const root = process.env.AKE_CHAT_MOUNT_ROOT ?? await mkdtemp(join(tmpdir(), "ake offline chat "));
  const owned = !process.env.AKE_CHAT_MOUNT_ROOT;
  try {
    if (owned) await prepareMounts(root);
    const config = await demoConfig(root, owned);
    if (process.env.AKE_CHAT_ORIGIN) {
      for (const site of Object.values(config.sites)) site.origins = [process.env.AKE_CHAT_ORIGIN];
    }
    return { config, port: Number(process.env.AKE_CHAT_PORT ?? 8787),
      close: owned ? () => rm(root, { recursive: true, force: true }) : undefined };
  } catch (error) {
    if (owned) await rm(root, { recursive: true, force: true });
    throw error;
  }
}
