import { ensureVerifiedCli } from "../lib/dsh/cli-runtime.js";

try {
  const binary = await ensureVerifiedCli();
  console.log(`Starry CLI ready: ${binary}`);
} catch (error) {
  console.error(`Starry CLI installation failed: ${error.message}`);
  process.exitCode = 1;
}
