import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// After every gateway start OpenClaw runs `openclaw update plugins`, which asks
// the npm registry about each plugin that was installed from npm. In Pinchy
// that is the llama.cpp provider, pinned and baked into the image, so there is
// never anything to update. Without internet npm retries for over a minute and
// OpenClaw's plugin lifecycle lease stays taken: on a new install, chat only
// starts to answer after that. OpenClaw has no setting for this, so the image
// switches npm itself off, in two places:
//
// - config/start-openclaw.sh exports NPM_CONFIG_OFFLINE for the gateway.
// - config/openclaw.npmrc turns off npm's own check for a newer npm. It has to
//   be a file: OpenClaw runs one of its npm commands with a cleaned
//   environment, which an export does not reach.
//
// The tests run the real npm against a registry that counts requests, because
// the question is whether npm honours the switches, not whether they are set.

const REPO_ROOT = resolve(__dirname, "../../../../..");
const START_SCRIPT = readFileSync(resolve(REPO_ROOT, "config/start-openclaw.sh"), "utf8");
const DOCKERFILE = readFileSync(resolve(REPO_ROOT, "Dockerfile.openclaw"), "utf8");
const IMAGE_NPMRC = resolve(REPO_ROOT, "config/openclaw.npmrc");
const NPM_EXPORT = /^export NPM_CONFIG_\w+=.*$/gm;

const PROVIDER_REQUEST = "/@openclaw%2fllama-cpp-provider";
const NPM_UPDATE_REQUEST = "/npm";

// npm does not wait for its update check, so an instant answer to the lookup
// could end the process before the check has sent its request.
const REGISTRY_DELAY_MS = 1000;

let root: string;
let registry: Server;
let requests: string[];

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "pinchy-npm-offline-"));
  requests = [];
  registry = createServer((req, res) => {
    requests.push(req.url ?? "");
    setTimeout(
      () => res.writeHead(404, { "content-type": "application/json" }).end("{}"),
      REGISTRY_DELAY_MS
    );
  });
  await new Promise<void>((done) => registry.listen(0, "127.0.0.1", done));
});

afterEach(async () => {
  registry.closeAllConnections();
  await new Promise((done) => registry.close(done));
  rmSync(root, { recursive: true, force: true });
});

// The lookup OpenClaw runs, in a shell prepared by `prelude`. npm exits
// non-zero either way: the registry answers 404, and offline has no cache.
// The environment is built from scratch because npm skips its update check when
// it finds a CI variable.
function npmView({ prelude = "", npmrc = join(root, "none") } = {}): Promise<void> {
  const { port } = registry.address() as AddressInfo;
  return new Promise((done) => {
    execFile(
      "bash",
      ["-c", `${prelude}\nnpm view @openclaw/llama-cpp-provider version --json`],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          npm_config_cache: join(root, "cache"),
          npm_config_globalconfig: npmrc,
          npm_config_registry: `http://127.0.0.1:${port}/`,
        } as unknown as NodeJS.ProcessEnv,
      },
      () => done()
    );
  });
}

describe("npm in the OpenClaw container", () => {
  it("asks the registry about the plugin and about npm when nothing switches it off", async () => {
    await npmView();

    expect(requests).toContain(PROVIDER_REQUEST);
    expect(requests).toContain(NPM_UPDATE_REQUEST);
  });

  it("sends no request with the switches the image ships", async () => {
    const exports = START_SCRIPT.match(NPM_EXPORT) ?? [];

    await npmView({ prelude: exports.join("\n"), npmrc: IMAGE_NPMRC });

    expect(requests).toEqual([]);
  });

  it("does not look for a newer npm where only the npmrc applies", async () => {
    await npmView({ npmrc: IMAGE_NPMRC });

    expect(requests).toEqual([PROVIDER_REQUEST]);
  });

  it("puts the npmrc where npm in the runtime image reads its global config", () => {
    const runtimeStage = DOCKERFILE.slice(DOCKERFILE.search(/^FROM \S+ AS runtime$/m));

    expect(runtimeStage).toMatch(/^COPY config\/openclaw\.npmrc \/usr\/local\/etc\/npmrc$/m);
  });

  it("sets the exports before the first openclaw command", () => {
    const firstCommand = START_SCRIPT.search(/^(openclaw |migrate_legacy_openclaw_state$)/m);
    const exports = [...START_SCRIPT.matchAll(NPM_EXPORT)].map((match) => match.index);

    expect(firstCommand).toBeGreaterThan(-1);
    expect(exports).not.toHaveLength(0);
    expect(Math.max(...exports)).toBeLessThan(firstCommand);
  });
});
