import { cp, copyFile, mkdtemp, rm, symlink, unlink } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { resolve, join } from "node:path";

// Compile the local source against the exact host contracts and locked toolchain.
// Never load or overwrite a previously delivered copy while checking Mint.
const mode = process.argv[2];
const host = resolve("../maia-mud");
const stage = await mkdtemp(resolve(".check-"));
const modules = join(stage, "node_modules");
const run = (tool, ...args) =>
  execFileSync(process.execPath, [join(modules, tool), ...args], {
    cwd: stage,
    stdio: "inherit",
  });
await symlink(join(host, "node_modules"), modules, "junction");
try {
  await cp(join(host, "src"), join(stage, "src"), {
    recursive: true,
    filter: (path) => path !== join(host, "src", "mint"),
  });
  await cp("src", join(stage, "src/mint"), { recursive: true });
  await copyFile(join(host, "tsconfig.json"), join(stage, "tsconfig.json"));
  await copyFile(join(host, "eslint.config.js"), join(stage, "eslint.config.js"));
  if (mode === "lint") run("eslint/bin/eslint.js", "src/mint");
  else if (mode === "typecheck" || mode === "build") {
    run(
      "typescript/bin/tsc",
      "--rootDir",
      "src",
      "--outDir",
      "dist",
      ...(mode === "typecheck" ? ["--noEmit"] : []),
    );
  } else {
    await cp("tests", join(stage, "tests"), { recursive: true });
    const args = ["run"];
    if (mode === "coverage") {
      for (const file of ["support.ts", "system-action-fixture.ts", "terminal-binding-http.test.ts"])
        await copyFile(join(host, "tests", file), join(stage, "tests", file));
      args.push(
        "--coverage",
        "--coverage.provider=v8",
        "--coverage.include=src/mint/**/*.ts",
        "--coverage.reporter=json",
        "--coverage.reporter=json-summary",
        "--coverage.reporter=text",
        "--coverage.reportsDirectory=" + resolve("coverage"),
      );
    }
    run("vitest/vitest.mjs", ...args);
  }
} finally {
  await unlink(modules);
  await rm(stage, { recursive: true, force: true });
}
