import { it } from "node:test";
import assert from "node:assert";
import { resolveFactoryConfig } from "../src/index.js";
import { loadConfig } from "../src/config.js";
import { allowsSubprocessFallback } from "../src/handlers/review-memory-ops.js";

const baseConfig = loadConfig("/nonexistent/hermes-memory-config.json");

it("applies subprocessFallback from config when the top-level option is unset", () => {
  const config = resolveFactoryConfig(baseConfig, { config: { subprocessFallback: false } });

  assert.strictEqual(config.subprocessFallback, false);
  assert.strictEqual(allowsSubprocessFallback(config), false);
});

it("lets the top-level subprocessFallback option override config", () => {
  assert.strictEqual(
    resolveFactoryConfig(baseConfig, {
      config: { subprocessFallback: false },
      subprocessFallback: true,
    }).subprocessFallback,
    true,
  );
  assert.strictEqual(
    resolveFactoryConfig(baseConfig, {
      config: { subprocessFallback: true },
      subprocessFallback: false,
    }).subprocessFallback,
    false,
  );
});

it("preserves the default fallback behavior and passes the model resolver through", () => {
  const model = () => undefined;
  const config = resolveFactoryConfig(baseConfig, { model });

  assert.strictEqual(config.subprocessFallback, baseConfig.subprocessFallback);
  assert.strictEqual(allowsSubprocessFallback(config), true);
  assert.strictEqual(config.memoryModel, model);
});