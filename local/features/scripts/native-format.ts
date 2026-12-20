import { execFileSync } from "node:child_process";

type NativeFormatOptions = {
  parser: string;
};

/** Formats generated source through Bun's built-in formatter. */
export async function format(source: string, options: NativeFormatOptions) {
  return execFileSync(process.execPath, ["fmt", "--parser", options.parser], {
    encoding: "utf8",
    input: source,
    stdio: ["pipe", "pipe", "pipe"],
  });
}
