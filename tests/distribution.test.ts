import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

function run(command: string, args: string[], cwd: string) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", timeout: 120_000 });
  if (result.status !== 0) {
    assert.fail(`${command} ${args.join(" ")} failed (${result.status}): ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

test("packed tarball has only intended files, licensing credit, and loads in a clean host", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "pi-durable-rg-pack-"));
  try {
    const packOutput = run("npm", ["pack", "--json", "--pack-destination", workspace], repoRoot);
    const packed = JSON.parse(packOutput) as { filename: string; files: { path: string }[] }[];
    assert.equal(packed.length, 1);
    const tarball = join(workspace, packed[0]!.filename);
    const entries = run("tar", ["-tzf", tarball], workspace)
      .trim()
      .split("\n")
      .filter((entry) => entry.length > 0)
      .sort();
    assert.deepEqual(entries, [
      "package/LICENSE",
      "package/README.md",
      "package/dist/index.d.ts",
      "package/dist/index.js",
      "package/dist/results.d.ts",
      "package/dist/results.js",
      "package/package.json",
    ]);

    const packedManifest = JSON.parse(run("tar", ["-xOf", tarball, "package/package.json"], workspace));
    assert.equal(packedManifest.name, "@lamplighter-labs/pi-durable-rg");
    assert.equal(packedManifest.license, "MIT");
    assert.equal(packedManifest.repository.url, "https://github.com/lamplighter-labs/pi-durable-rg");
    assert.equal(packedManifest.engines.node, ">=24.22.3");
    assert.equal(packedManifest.peerDependencies["@earendil-works/pi-durable"], "1.12.0");
    assert.equal(packedManifest.peerDependencies["@earendil-works/pi-schema"], "1.12.0");
    assert.equal(packedManifest.peerDependencies["@earendil-works/chord"], "1.12.0");
    assert.equal(packedManifest.dependencies, undefined);

    const license = run("tar", ["-xOf", tarball, "package/LICENSE"], workspace);
    assert.match(license, /^MIT License/);
    assert.match(license, /ProbabilityEngineer/);
    assert.match(license, /Lamplighter Labs/);
    assert.match(license, /Permission is hereby granted, free of charge/);
    assert.ok(license.endsWith("\n"));

    const readme = run("tar", ["-xOf", tarball, "package/README.md"], workspace);
    assert.match(readme, /pi-diet-ripgrep 0\.1\.5/);
    assert.match(readme, /ProbabilityEngineer/);
    assert.match(readme, /e73f0851e0028a120c15b5d3f5e53c606a1c3d3d/);
    assert.match(readme, /ripgrep 16\.0\.0/);
    assert.match(readme, /24\.22\.3/);
    assert.match(readme, /registry\.install/);
    assert.match(readme, /LICENSE\]\(LICENSE\)/);

    const host = join(workspace, "host");
    await mkdir(host, { recursive: true });
    await writeFile(
      join(host, "package.json"),
      JSON.stringify(
        {
          name: "pi-durable-rg-host",
          private: true,
          type: "module",
          dependencies: {
            "@lamplighter-labs/pi-durable-rg": `file:${tarball}`,
            "@earendil-works/chord": "1.12.0",
            "@earendil-works/pi-ai": "1.12.0",
            "@earendil-works/pi-durable": "1.12.0",
            "@earendil-works/pi-schema": "1.12.0",
          },
          devDependencies: {
            "@types/node": "24.19.5",
            typescript: "7.1.2",
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    run(
      "npm",
      ["install", "--prefer-offline", "--no-audit", "--no-fund", "--ignore-scripts"],
      host,
    );
    for (const dependency of [
      "@lamplighter-labs/pi-durable-rg",
      "@earendil-works/chord",
      "@earendil-works/pi-ai",
      "@earendil-works/pi-durable",
      "@earendil-works/pi-schema",
      "typescript",
    ]) {
      const info = await lstat(join(host, "node_modules", dependency));
      assert.equal(info.isSymbolicLink(), false, `${dependency} must be installed, not symlinked`);
      assert.equal(info.isDirectory(), true, `${dependency} must be installed as a directory`);
    }
    const installedPackage = join(host, "node_modules", "@lamplighter-labs", "pi-durable-rg");
    const installedManifest = JSON.parse(await readFile(join(installedPackage, "package.json"), "utf8"));
    assert.equal(installedManifest.name, "@lamplighter-labs/pi-durable-rg");
    assert.equal(installedManifest.version, packedManifest.version);

    await writeFile(
      join(host, "consumer.ts"),
      [
        'import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";',
        'import { createRegistry } from "@earendil-works/pi-durable";',
        'import rgExtension, { rg } from "@lamplighter-labs/pi-durable-rg";',
        "",
        "const registry = createRegistry();",
        "registry.install(rgExtension);",
        "const toolName: string = rg.name;",
        "void BACKGROUND_CONTEXT;",
        "void toolName;",
      ].join("\n") + "\n",
      "utf8",
    );
    await writeFile(
      join(host, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            noEmit: true,
            skipLibCheck: false,
            types: ["node"],
          },
          include: ["consumer.ts"],
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    run(
      process.execPath,
      [join(host, "node_modules/typescript/bin/tsc"), "-p", join(host, "tsconfig.json")],
      host,
    );

    await writeFile(
      join(host, "run.mjs"),
      [
        'import { mkdir, writeFile } from "node:fs/promises";',
        'import { join } from "node:path";',
        'import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";',
        'import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";',
        'import { Harness, MemoryStorage, ToolResultEntry, createRegistry } from "@earendil-works/pi-durable";',
        'import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";',
        'import rgExtension from "@lamplighter-labs/pi-durable-rg";',
        'const fixture = join(process.cwd(), "fixture");',
        "await mkdir(fixture, { recursive: true });",
        'await writeFile(join(fixture, "target.txt"), "PACKED_MARKER_42\\n", "utf8");',
        "const faux = fauxProvider();",
        "const models = createModels();",
        "models.setProvider(faux.provider);",
        "const model = faux.getModel();",
        "const registry = createRegistry();",
        "registry.install(rgExtension);",
        "faux.setResponses([",
        '  fauxAssistantMessage(fauxToolCall("rg", { query: "PACKED_MARKER_42" }), { stopReason: "toolUse" }),',
        '  fauxAssistantMessage(fauxText("packed loaded")),',
        "]);",
        "const harness = await Harness.open(new MemoryStorage(), {",
        "  models,",
        "  registry,",
        "  env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? fixture }),",
        "}, BACKGROUND_CONTEXT);",
        "try {",
        "  const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: model.provider, modelId: model.id }, cwd: fixture } });",
        "  const agent = await root.agent(BACKGROUND_CONTEXT);",
        "  const tools = agent.tools.map((tool) => tool.name);",
        '  const submission = await root.submit({ type: "input", content: "find packed" }, BACKGROUND_CONTEXT);',
        "  const settled = await submission.wait(BACKGROUND_CONTEXT);",
        '  const page = await root.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);',
        "  const entry = page.items.find(ToolResultEntry.is);",
        "  const message = entry?.model?.[0];",
        '  const text = message?.role === "toolResult" ? message.content.filter((block) => block.type === "text").map((block) => block.text).join("") : "";',
        '  const details = message?.role === "toolResult" ? message.details : null;',
        '  console.log(JSON.stringify({ tools, status: settled.status, isError: message?.role === "toolResult" ? message.isError : null, text, details }));',
        "} finally {",
        "  await harness.close(BACKGROUND_CONTEXT);",
        "}",
      ].join("\n") + "\n",
      "utf8",
    );
    const hostOutput = run(process.execPath, ["run.mjs"], host);
    const lines = hostOutput.trim().split("\n");
    const result = JSON.parse(lines[lines.length - 1]!);
    assert.ok(result.tools.includes("rg"));
    assert.equal(result.status, "done");
    assert.equal(result.isError, false);
    assert.match(result.text, /PACKED_MARKER_42/);
    assert.match(JSON.stringify(result.details), /"matchCount":1/);
    assert.match(JSON.stringify(result.details), /target\.txt/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
