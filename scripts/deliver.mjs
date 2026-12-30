import { readFile, writeFile, readdir, mkdir } from "node:fs/promises";
const source = new URL("../src/", import.meta.url);
const target = new URL("../../maia-mud/src/mint/", import.meta.url);
const check = process.argv.includes("--check");
if (!check) await mkdir(target, { recursive: true });
const files = await readdir(source);
for (const file of await readdir(target)) {
  if (!files.includes(file)) throw Error("Unexpected Mint host file: " + file);
}
for (const file of files) {
  const catalog = file === "template-catalog.json";
  if (!catalog && !file.endsWith(".ts")) throw Error("Unsupported Mint source: " + file);
  const content = catalog ? (await readFile(new URL(file, source), "utf8")).replaceAll("\r\n", "\n") :
    "// Generated from maia-mint/src/" +
    file +
    ". Use pnpm deliver in maia-mint.\n" +
    (await readFile(new URL(file, source), "utf8")).replaceAll("\r\n", "\n");
  const dest = new URL(file, target);
  if (check) {
    if ((await readFile(dest, "utf8")).replaceAll("\r\n", "\n") !== content)
      throw Error("Mint module mismatch: " + file);
  } else await writeFile(dest, content);
}
