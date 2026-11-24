import { ensureCli } from "../lib/dsh/cli-runtime.js";

try {
  const binary = await ensureCli();
  console.log(`Starry CLI ready: ${binary}`);
} catch (error) {
  console.error(`Starry CLI installation failed: ${error.message}`);
  process.exitCode = 1;
}
