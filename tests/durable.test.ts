import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type FauxProviderHandle,
  type Models,
} from "@earendil-works/pi-ai";
import {
  Harness,
  MemoryStorage,
  ToolResultEntry,
  createRegistry,
  type Conversation,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import rgExtension from "../src/index.js";
import { withTempDir, writeFixture } from "./helpers.js";

function setupFaux() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  return { faux, models, modelRef: { provider: model.provider, modelId: model.id } };
}

async function openHarness(models: Models, env: boolean) {
  const registry = createRegistry();
  registry.install(rgExtension);
  return await Harness.open(
    new MemoryStorage(),
    {
      models,
      registry,
      ...(env
        ? { env: ({ cwd }: { cwd?: string }) => new NodeExecutionEnv({ cwd: cwd ?? process.cwd() }) }
        : {}),
    },
    BACKGROUND_CONTEXT,
  );
}

async function toolText(conversation: Conversation, context: Context) {
  const page = await conversation.entries({ order: "ascending" }, 100, undefined, context);
  const results: { text: string; isError: boolean; details: unknown }[] = [];
  for (const entry of page.items) {
    if (!ToolResultEntry.is(entry)) continue;
    const message = entry.model?.[0];
    if (message?.role !== "toolResult") continue;
    const text = message.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("");
    results.push({ text, isError: message.isError, details: message.details });
  }
  return results;
}

test("registers rg and uses each conversation's own cwd through Durable", async () => {
  await withTempDir("pi-durable-rg-durable-", async (directory) => {
    const rootDir = `${directory}/root`;
    const secondDir = `${directory}/second`;
    await writeFixture(rootDir, {
      "a.txt": "MARKER_ALPHA only in A\n",
      "b.txt": "MARKER_ALPHA also in A\n",
      "marker.txt": "MARKER_BETA only in A\n",
    });
    await writeFixture(secondDir, {
      "nested.txt": "MARKER_BETA only inside second\n",
      "other.txt": "MARKER_ALPHA absent here\n",
    });

    const { faux, models, modelRef } = setupFaux();
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("rg", { query: "MARKER_ALPHA" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("A answered")),
      fauxAssistantMessage(fauxToolCall("rg", { query: "MARKER_BETA" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxText("B answered")),
    ]);
    const harness = await openHarness(models, true);
    try {
      const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model: modelRef, cwd: rootDir } });
      const agent = await root.agent(BACKGROUND_CONTEXT);
      assert.ok(agent.tools.some((tool) => tool.name === "rg"));

      const first = await root.submit({ type: "input", content: "find alpha" }, BACKGROUND_CONTEXT);
      const firstSettled = await first.wait(BACKGROUND_CONTEXT);
      assert.equal(firstSettled.status, "done");
      const firstResults = await toolText(root, BACKGROUND_CONTEXT);
      assert.equal(firstResults.length, 1);
      assert.equal(firstResults[0]?.isError, false);
      assert.match(firstResults[0]?.text ?? "", /MARKER_ALPHA/);
      assert.doesNotMatch(firstResults[0]?.text ?? "", /MARKER_BETA/);
      assert.match(JSON.stringify(firstResults[0]?.details), /"matchCount":2/);

      const second = await harness.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: { model: modelRef, cwd: secondDir },
        },
        BACKGROUND_CONTEXT,
      );
      const secondSubmission = await second.submit({ type: "input", content: "find beta" }, BACKGROUND_CONTEXT);
      const secondSettled = await secondSubmission.wait(BACKGROUND_CONTEXT);
      assert.equal(secondSettled.status, "done");
      const secondResults = await toolText(second, BACKGROUND_CONTEXT);
      assert.equal(secondResults.length, 1);
      assert.equal(secondResults[0]?.isError, false);
      assert.match(secondResults[0]?.text ?? "", /MARKER_BETA/);
      assert.doesNotMatch(secondResults[0]?.text ?? "", /MARKER_ALPHA/);
      assert.match(JSON.stringify(secondResults[0]?.details), /"path":"\.\/nested\.txt"/);
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
    }
  });
});

test("Durable stores tool errors and missing-environment errors as tool results", async () => {
  await withTempDir("pi-durable-rg-durable-errors-", async (directory) => {
    await writeFixture(directory, { "a.txt": "foo\n" });

    {
      const { faux, models, modelRef } = setupFaux();
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("rg", { query: "foo", paths: ["-"] }), { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxText("error observed")),
      ]);
      const harness = await openHarness(models, true);
      try {
        const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model: modelRef, cwd: directory } });
        const submission = await root.submit({ type: "input", content: "search stdin" }, BACKGROUND_CONTEXT);
        const settled = await submission.wait(BACKGROUND_CONTEXT);
        assert.equal(settled.status, "done");
        const results = await toolText(root, BACKGROUND_CONTEXT);
        assert.equal(results[0]?.isError, true);
        assert.match(results[0]?.text ?? "", /stdin/);
      } finally {
        await harness.close(BACKGROUND_CONTEXT);
      }
    }

    {
      const { faux, models, modelRef } = setupFaux();
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("rg", { query: "foo" }), { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxText("missing env observed")),
      ]);
      const harness = await openHarness(models, false);
      try {
        const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model: modelRef, cwd: directory } });
        const submission = await root.submit({ type: "input", content: "search without env" }, BACKGROUND_CONTEXT);
        const settled = await submission.wait(BACKGROUND_CONTEXT);
        assert.equal(settled.status, "done");
        const results = await toolText(root, BACKGROUND_CONTEXT);
        assert.equal(results[0]?.isError, true);
        assert.match(results[0]?.text ?? "", /api\.env/);
      } finally {
        await harness.close(BACKGROUND_CONTEXT);
      }
    }
  });
});
