import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const checkPath = join(repoRoot, "check");

async function writeExecutable(path: string, content: string): Promise<void> {
  await writeFile(path, content, "utf8");
  await chmod(path, 0o755);
}

async function withFakeBin(fn: (bin: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "pi-durable-rg-check-"));
  const bin = join(directory, "bin");
  await mkdir(bin);
  try {
    await fn(bin);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("check falls back to a system node only when it is exactly 24.22.3", async () => {
  await withFakeBin(async (bin) => {
    const log = join(bin, "npm.log");
    await writeExecutable(join(bin, "node"), "#!/bin/sh\necho v24.22.3\n");
    await writeExecutable(join(bin, "npm"), `#!/bin/sh\necho "$@" >> "${log}"\nexit 0\n`);
    const result = spawnSync(checkPath, [], {
      cwd: repoRoot,
      env: { ...process.env, PATH: `${bin}:/bin` },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const calls = (await readFile(log, "utf8")).trim().split("\n");
    assert.deepEqual(calls, ["ci", "run build", "test"]);
  });
});

test("check rejects an incompatible system node and names the required version", async () => {
  await withFakeBin(async (bin) => {
    await writeExecutable(join(bin, "node"), "#!/bin/sh\necho v25.0.0\n");
    const result = spawnSync(checkPath, [], {
      cwd: repoRoot,
      env: { ...process.env, PATH: `${bin}:/bin` },
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /24\.22\.3/);
    assert.match(result.stderr, /v25\.0\.0/);
    assert.match(result.stderr, /mise/);
  });
});

test("check reports a missing node with actionable version guidance", async () => {
  await withFakeBin(async (bin) => {
    const result = spawnSync(checkPath, [], {
      cwd: repoRoot,
      env: { ...process.env, PATH: `${bin}:/bin` },
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /24\.22\.3/);
    assert.match(result.stderr, /no system node/i);
  });
});

test("gitignore excludes representative local env files", () => {
  for (const path of [
    ".env",
    ".env.local",
    ".env.production",
    ".env.test",
    ".envrc",
    "nested/.env.local",
  ]) {
    const ignored = spawnSync("git", ["check-ignore", "--no-index", "--quiet", path], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    assert.equal(ignored.status, 0, `expected ${path} to be ignored: ${ignored.stderr}`);
  }
  for (const path of ["src/index.ts", "env.example", "package.json"]) {
    const ignored = spawnSync("git", ["check-ignore", "--no-index", "--quiet", path], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    assert.equal(ignored.status, 1, `expected ${path} not to be ignored`);
  }
});
