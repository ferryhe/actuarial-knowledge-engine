import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

async function resolvedLocation(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error;
    return resolve(await resolvedLocation(dirname(path)), relative(dirname(path), path));
  }
}

export async function assertOutputOutside(target: string, inputs: string[]) {
  const physicalTarget = await resolvedLocation(target);
  const physicalInputs = await Promise.all(inputs.map(resolvedLocation));
  const within = (input: string, path: string) => {
    const part = relative(input, path);
    return !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep);
  };
  if (inputs.some((input) => within(input, target)) || physicalInputs.some((input) => within(input, physicalTarget))) {
    throw new Error("output_inside_input");
  }
}
