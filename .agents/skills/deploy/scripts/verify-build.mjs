import { readdir, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { parseEnv } from "node:util";

const credentialNames = [
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_API_TOKEN",
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_WEBHOOK_SECRET",
  "TELEGRAM_OWNER_ID",
];

async function scan(envPath) {
  if (!isAbsolute(envPath)) throw new Error("Use the absolute path of the private release .env file.");
  const env = parseEnv(await readFile(envPath, "utf8"));
  const credentials = credentialNames.map(name => env[name]).filter(Boolean);
  if (!credentials.length) throw new Error("The release .env has no credential values to scan for.");

  await readFile("dist/index.html");
  let count = 0;
  for (const directory of ["dist", ".wrangler/preview"]) {
    const files = (await readdir(directory, { recursive: true, withFileTypes: true }))
      .filter(entry => entry.isFile());
    if (!files.length) throw new Error("Build output is empty in " + directory);
    for (const file of files) {
      const bytes = await readFile(join(file.parentPath, file.name));
      if (credentials.some(value => bytes.includes(value))) {
        throw new Error("A release credential appears in build output. Rebuild with synthetic local vars.");
      }
      count++;
    }
  }
  console.log("Credential scan passed across " + count + " build files.");
}

async function live(root, maintenance) {
  const origin = URL.parse(root);
  if (!origin || origin.protocol !== "https:" || origin.pathname !== "/" ||
      origin.username || origin.password || origin.search || origin.hash) {
    throw new Error("Use the production HTTPS origin.");
  }

  async function request(path, expected, options = {}) {
    const response = await fetch(new URL(path, origin), {
      ...options,
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    if (response.status !== expected) {
      await response.body?.cancel();
      throw new Error(path + " returned " + response.status + ", expected " + expected + ".");
    }
    return response;
  }

  const index = await readFile("dist/index.html");
  const homepage = await request("/", 200);
  if (!index.equals(Buffer.from(await homepage.arrayBuffer()))) {
    throw new Error("The deployed Mini App HTML differs from dist/index.html.");
  }

  const assets = new Set(
    Array.from(index.toString("utf8").matchAll(/(?:src|href)="(\/assets\/[A-Za-z0-9._-]+)"/g), match => match[1]),
  );
  if (!assets.size) throw new Error("The built Mini App HTML references no local assets.");
  for (const path of assets) {
    const asset = await request(path, 200);
    if (!(await readFile("dist" + path)).equals(Buffer.from(await asset.arrayBuffer()))) {
      throw new Error(path + " differs from the local build.");
    }
  }
  console.log("Live Mini App HTML and " + assets.size + " referenced assets match the local build.");

  const expected = maintenance ? 503 : 401;
  await (await request("/api/dashboard", expected)).body?.cancel();
  await (await request("/telegram/webhook", expected, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  })).body?.cancel();
  console.log("Unsigned dashboard and webhook both returned " + expected + ".");
}

async function main() {
  const [mode, value, option, ...extra] = process.argv.slice(2);
  if (mode === "scan" && value && option === undefined) return scan(value);
  if (mode === "live" && value && (option === undefined || option === "--maintenance") && !extra.length) {
    return live(value, option === "--maintenance");
  }
  throw new Error("Usage: verify-build.mjs scan ABSOLUTE_ENV_FILE | live HTTPS_ORIGIN [--maintenance]");
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
