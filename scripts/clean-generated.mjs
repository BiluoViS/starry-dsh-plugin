// lib/ is a generated, ignored output owned by the TypeScript build. Remove
// stale files from retired sources before compiling, never follow a symlink.
import { lstatSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
const output = fileURLToPath(new URL("../lib", import.meta.url));
const stat = lstatSync(output, { throwIfNoEntry: false });
if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) {
  throw new Error("Expected the repository's generated lib directory");
}
if (stat) rmSync(output, { recursive: true, force: true });
