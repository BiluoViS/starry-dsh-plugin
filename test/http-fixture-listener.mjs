import { once } from "node:events";
import { randomInt } from "node:crypto";

// Some test environments allocate ephemeral ports denied by Fetch (e.g. 6000).
// Bind the actual server atomically so concurrent suites cannot claim its port.
export async function listenFixture(server, choose = () => randomInt(49152, 65536)) {
  for (let attempt = 0; attempt < 16; attempt++) {
    const port = choose();
    if (!Number.isInteger(port) || port < 49152 || port > 65535) continue;
    try {
      server.listen(port, "127.0.0.1");
      await once(server, "listening");
      return;
    } catch (error) {
      if (error.code !== "EADDRINUSE" && error.code !== "EACCES") throw error;
    }
  }
  throw new Error("No free loopback HTTP fixture port after 16 attempts");
}

export function closeFixture(server) {
  return new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}
