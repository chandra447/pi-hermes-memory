/**
 * Parse and apply structured memory operations from direct background review.
 */

import type { Api, AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import { completeSimple, type Message, type SimpleStreamOptions } from "@earendil-works/pi-ai/compat";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MemoryStore } from "../store/memory-store.js";
import type { DatabaseManager } from "../store/db.js";
import type { MemoryCategory, MemoryConfig, MemoryModelResolver, MemoryResult, ThinkingLevel } from "../types.js";

export interface ReviewMemoryOperation {
  action: "add" | "replace" | "remove";
  target: "memory" | "user" | "project" | "failure";
  content?: string;
  old_text?: string;
  category?: MemoryCategory;
  failure_reason?: string;
}

export interface ApplyReviewOperationsResult {
  appliedCount: number;
  skippedCount: number;
  error?: string;
  aborted?: boolean;
}

export interface DirectReviewResult {
  ok: boolean;
  appliedCount: number;
  fallbackReason?: "no_model" | "no_auth" | "aborted" | "parse_error" | "provider_error" | "empty" | "empty_response";
  error?: string;
}

export interface RunDirectMemoryCompletionOptions {
  userPrompt: string;
  systemPrompt: string;
  config: Pick<MemoryConfig, "llmModelOverride" | "llmFallbackModels" | "llmThinkingOverride" | "memoryModel">;
  timeoutMs?: number;
  signal?: AbortSignal;
  requireAtomicShrink?: boolean;
  expectedTarget?: ReviewMemoryOperation["target"];
}

/** Shared transport gate: review/flush/consolidation/correction all default to
 * the in-process direct completion path and fall back to a `pi -p` subprocess
 * only on failure, unless the user forces `reviewTransport: "subprocess"`. */
export function usesDirectTransport(config: Pick<MemoryConfig, "reviewTransport">): boolean {
  return (config.reviewTransport ?? "direct") === "direct";
}

/** Whether a failed direct completion may be retried in a `pi -p` child. A
 * forced `reviewTransport: "subprocess"` is the primary transport, not a
 * fallback, so this flag does not gate it. */
export function allowsSubprocessFallback(config: Pick<MemoryConfig, "subprocessFallback">): boolean {
  return config.subprocessFallback !== false;
}

/** Logs a completion that was dropped because the fallback is disabled, so a
 * missing save has a visible cause. */
export function reportSkippedSubprocessFallback(job: string, detail: string | undefined): void {
  console.warn(
    `[pi-hermes-memory] Memory ${job} skipped: the direct completion failed (${detail || "no reason reported"}) and subprocessFallback is off.`,
  );
}

/** Upper bound on awaiting `memoryModel`. The completion timeout starts only
 * after a model is chosen, so without this a resolver that never settles
 * would hold the job (and the reviewInProgress guard) for the session. */
export const MEMORY_MODEL_RESOLVE_TIMEOUT_MS = 10_000;

/** One shared budget for a single review/flush/correction/consolidation
 * completion, on both the direct transport and the `pi -p` subprocess
 * fallback. Deliberately not configurable (#197): the bug was the double
 * spend, not the number — after the empty-response short-circuit the
 * painful case is one 120s call. Consolidation keeps its separate
 * `consolidationTimeoutMs` because it is user-visible and must actually
 * shrink. */
export const REVIEW_COMPLETION_TIMEOUT_MS = 120_000;

type ReviewLlmConfig = Pick<MemoryConfig, "llmModelOverride" | "llmFallbackModels" | "llmThinkingOverride" | "memoryModel">;

function findExactModelReferenceMatch(modelReference: string, availableModels: Model<Api>[]): Model<Api> | undefined {
  const trimmedReference = modelReference.trim();
  if (!trimmedReference) return undefined;

  const normalizedReference = trimmedReference.toLowerCase();
  const canonicalMatches = availableModels.filter(
    (model) => `${model.provider}/${model.id}`.toLowerCase() === normalizedReference,
  );
  if (canonicalMatches.length === 1) return canonicalMatches[0];
  if (canonicalMatches.length > 1) return undefined;

  const slashIndex = trimmedReference.indexOf("/");
  if (slashIndex !== -1) {
    const provider = trimmedReference.substring(0, slashIndex).trim();
    const modelId = trimmedReference.substring(slashIndex + 1).trim();
    if (provider && modelId) {
      const providerMatches = availableModels.filter(
        (model) => model.provider.toLowerCase() === provider.toLowerCase()
          && model.id.toLowerCase() === modelId.toLowerCase(),
      );
      if (providerMatches.length === 1) return providerMatches[0];
    }
  }

  const idMatches = availableModels.filter((model) => model.id.toLowerCase() === normalizedReference);
  return idMatches.length === 1 ? idMatches[0] : undefined;
}

function normalizedModelOverride(config: ReviewLlmConfig): string | undefined {
  const trimmed = config.llmModelOverride?.trim();
  return trimmed ? trimmed : undefined;
}

function collectFallbackOverrides(config: ReviewLlmConfig): string[] {
  const out: string[] = [];
  for (const raw of config.llmFallbackModels ?? []) {
    const t = raw.trim();
    if (t) out.push(t);
  }
  return out;
}

function allModelOverrides(config: ReviewLlmConfig): string[] {
  const primary = normalizedModelOverride(config);
  const fallbacks = collectFallbackOverrides(config);
  const chain = primary ? [primary, ...fallbacks] : fallbacks;
  return [...new Set(chain)];
}

function effectiveThinkingOverride(config: ReviewLlmConfig): ThinkingLevel | undefined {
  return config.llmThinkingOverride ?? (config.memoryModel || normalizedModelOverride(config) ? "off" : undefined);
}

type ReviewModelRegistry = ExtensionContext["modelRegistry"];

/** Derived from the installed SDK so headers/baseUrl track ProviderHeaders instead of a local mirror. */
export type ResolvedRequestAuth = Awaited<ReturnType<ReviewModelRegistry["getApiKeyAndHeaders"]>>;

type DirectReviewAuth = Omit<Extract<ResolvedRequestAuth, { ok: true }>, "ok">;

type DirectRequestHeaders = DirectReviewAuth["headers"];

/** Context the direct transport needs: request routing plus the session the
 * gateway attributes the background request to (#250). */
export type DirectReviewContext = Pick<ExtensionContext, "model" | "modelRegistry" | "sessionManager">;

// Restated from pi-coding-agent's internal getSessionHeaders, read at
// dist/core/provider-attribution.js in v0.87.1. The package exports no seam for
// it, and pi-ai only grew its own injection in v0.86.0 while this extension
// declares a 0.80.6 floor. Re-read that file when bumping the floor past
// 0.86.0, and check that pi did not add a provider or change the client value.
//
// The header is set directly rather than through StreamOptions.sessionId
// because pi-ai's openai-responses default of sendSessionIdHeader is true, so
// passing sessionId would also start sending an OpenAI session_id header to
// every OpenAI Responses user.
const OPENCODE_SESSION_HEADER = "x-opencode-session";
const OPENCODE_CLIENT_HEADER = "x-opencode-client";
const OPENCODE_HOST = "opencode.ai";

function matchesHost(baseUrl: string | undefined, expectedHost: string): boolean {
  try {
    return new URL(baseUrl ?? "").hostname === expectedHost;
  } catch {
    return false;
  }
}

/** A missing session id degrades to the pre-#250 behaviour: the attempt still
 * goes out, and the subprocess fallback owns recovery. */
function readSessionId(sessionManager: DirectReviewContext["sessionManager"]): string | undefined {
  try {
    return sessionManager.getSessionId() || undefined;
  } catch {
    return undefined;
  }
}

/** Returns a copy whenever a header is added: the registry hands out a shared
 * object, and the credential-rotation comparison below must not read hermes'
 * own header as a credential change.
 *
 * An operator-configured session header short-circuits both additions, so that
 * request carries no client header. pi keeps its client header in that case.
 * The divergence is deliberate, because honouring the operator's session id
 * completely is the more predictable contract. */
function directRequestHeaders(
  model: Model<Api>,
  headers: DirectRequestHeaders,
  sessionId: string | undefined,
): DirectRequestHeaders {
  if (!sessionId) return headers;
  const isOpenCode = model.provider === "opencode"
    || model.provider === "opencode-go"
    || matchesHost(model.baseUrl, OPENCODE_HOST);
  if (!isOpenCode) return headers;
  const alreadySet = Object.keys(headers ?? {}).some(
    (key) => key.toLowerCase() === OPENCODE_SESSION_HEADER,
  );
  if (alreadySet) return headers;
  return {
    ...headers,
    [OPENCODE_SESSION_HEADER]: sessionId,
    [OPENCODE_CLIENT_HEADER]: "pi",
  };
}

export function buildDirectReviewCompletionOptions(
  model: Model<Api>,
  auth: DirectReviewAuth,
  thinking: ThinkingLevel | undefined,
  signal: AbortSignal,
  sessionId: string | undefined,
): SimpleStreamOptions {
  const options: SimpleStreamOptions = {
    apiKey: auth.apiKey,
    headers: directRequestHeaders(model, auth.headers, sessionId),
    env: auth.env,
    signal,
  };
  if (model.reasoning && thinking && thinking !== "off") {
    options.reasoning = thinking;
  }
  return options;
}

export function resolveReviewModel(
  ctxModel: Model<Api> | undefined,
  modelRegistry: ReviewModelRegistry,
  config: ReviewLlmConfig,
): Model<Api> | undefined {
  const override = normalizedModelOverride(config);
  if (override) {
    const matched = findExactModelReferenceMatch(override, modelRegistry.getAll());
    if (matched) return matched;
  }
  return ctxModel;
}

export function resolveReviewModels(
  ctxModel: Model<Api> | undefined,
  modelRegistry: ReviewModelRegistry,
  config: ReviewLlmConfig,
): Model<Api>[] {
  const chain = allModelOverrides(config);
  if (chain.length === 0) return ctxModel ? [ctxModel] : [];
  const all = modelRegistry.getAll();
  const resolved: Model<Api>[] = [];
  for (const ref of chain) {
    const m = findExactModelReferenceMatch(ref, all);
    if (m) resolved.push(m);
  }
  // If none of the chain resolved, fall back to active model so we still try something
  if (resolved.length === 0 && ctxModel) resolved.push(ctxModel);
  return resolved;
}

export type ResolvedMemoryModel = { ok: true; model: Model<Api> } | { ok: false; error: string };

function isModelObject(value: unknown): value is Model<Api> {
  return !!value && typeof value === "object"
    && typeof (value as { provider?: unknown }).provider === "string"
    && typeof (value as { id?: unknown }).id === "string";
}

/** Awaits the host's model choice under the caller's signal plus its own
 * timeout. The race keeps a resolver that ignores its signal from holding the
 * job past the timeout. */
export async function resolveMemoryModel(
  resolver: MemoryModelResolver,
  modelRegistry: Pick<ReviewModelRegistry, "getAll">,
  signal?: AbortSignal,
  timeoutMs: number = MEMORY_MODEL_RESOLVE_TIMEOUT_MS,
): Promise<ResolvedMemoryModel> {
  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onExternalAbort = () => controller.abort();
  signal?.addEventListener("abort", onExternalAbort, { once: true });
  if (signal?.aborted) controller.abort();
  try {
    const stopped = new Promise<never>((_, reject) => {
      const fail = () => reject(new Error(timedOut
        ? `memoryModel did not resolve within ${timeoutMs}ms`
        : "memoryModel resolution was aborted"));
      if (controller.signal.aborted) fail();
      else controller.signal.addEventListener("abort", fail, { once: true });
    });
    const reference = await Promise.race([
      Promise.resolve().then(() => resolver(controller.signal)),
      stopped,
    ]);
    if (reference === undefined) return { ok: false, error: "memoryModel returned no model" };
    if (isModelObject(reference)) return { ok: true, model: reference };
    if (typeof reference === "string") {
      const matched = findExactModelReferenceMatch(reference, modelRegistry.getAll());
      return matched
        ? { ok: true, model: matched }
        : { ok: false, error: `memoryModel "${reference}" is not in the model registry` };
    }
    return { ok: false, error: "memoryModel returned neither a model nor a model reference" };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", onExternalAbort);
  }
}

export function getReviewModelChain(config: ReviewLlmConfig): string[] {
  return allModelOverrides(config);
}

/**
 * Provider responses that mean "this key is no longer good", as opposed to a
 * transport hiccup or a model error worth falling back to a subprocess for.
 */
const AUTH_REJECTION_PATTERN = new RegExp([
  String.raw`\b(401|403)\b`,
  "unauthorized",
  "forbidden",
  String.raw`invalid[\s_-]*api[\s_-]*key`,
  String.raw`authentication[\s_-]*(failed|error)`,
  String.raw`(invalid|expired|revoked)[\s_-]*(access[\s_-]*)?(token|key|credential)`,
  String.raw`(token|key|credential)[\s_-]*(is[\s_-]*|has[\s_-]*been[\s_-]*)?(invalid|expired|revoked)`,
].join("|"), "i");

export function isAuthRejection(message: string): boolean {
  return AUTH_REJECTION_PATTERN.test(message);
}

const CREDENTIAL_HEADER_NAMES = new Set(["authorization", "x-api-key", "cf-aig-authorization"]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

// Bedrock (AWS profile/SSO) signs inside its SDK, so empty auth is normal there.
// Not for OAuth: empty OAuth auth means the token refresh failed.
function hasRequestAuth(
  modelRegistry: ReviewModelRegistry,
  model: Model<Api>,
  auth: DirectReviewAuth,
): boolean {
  if (isNonEmptyString(auth.apiKey)) return true;
  const hasCredentialHeader = Object.entries(auth.headers ?? {}).some(
    ([key, value]) => CREDENTIAL_HEADER_NAMES.has(key.toLowerCase()) && isNonEmptyString(value),
  );
  if (hasCredentialHeader) return true;
  return modelRegistry.hasConfiguredAuth(model) && !modelRegistry.isUsingOAuth(model);
}

function sameStringRecord(
  left: Record<string, string> | undefined,
  right: Record<string, string> | undefined,
): boolean {
  const leftEntries = Object.entries(left ?? {});
  const rightKeys = Object.keys(right ?? {});
  return leftEntries.length === rightKeys.length
    && leftEntries.every(([key, value]) => right?.[key] === value);
}

function headerPairs(headers: DirectReviewAuth["headers"]): Array<[string, string | null]> {
  return Object.entries(headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]);
}

function sameHeaders(
  left: DirectReviewAuth["headers"],
  right: DirectReviewAuth["headers"],
): boolean {
  const remaining = headerPairs(right);
  const leftPairs = headerPairs(left);
  if (leftPairs.length !== remaining.length) return false;
  for (const [key, value] of leftPairs) {
    const index = remaining.findIndex((pair) => pair[0] === key && pair[1] === value);
    if (index === -1) return false;
    remaining.splice(index, 1);
  }
  return true;
}

function sameRequestAuth(left: DirectReviewAuth, right: DirectReviewAuth): boolean {
  return left.apiKey === right.apiKey
    && sameHeaders(left.headers, right.headers)
    && sameStringRecord(left.env, right.env);
}

/**
 * Resolve request auth through the public ModelRegistry API. Resolve it again
 * after an auth rejection so Pi can supply refreshed credentials when its
 * registry supports that, without reaching into version-sensitive internals.
 */
export async function resolveRequestAuth(
  modelRegistry: ReviewModelRegistry,
  model: Model<Api>,
): Promise<ResolvedRequestAuth> {
  return modelRegistry.getApiKeyAndHeaders(model);
}

/** A JSON object extracted from a model response, validated to carry an
 * `operations` array. Candidate payloads without one are declined at every
 * extraction step, so a log line, counterexample, or stray snippet cannot
 * claim the parse and force the subprocess fallback (#235). */
type JsonObjectPayload = { operations?: unknown };

function isJsonObjectPayload(value: unknown): value is JsonObjectPayload {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Balanced {...} regions at any nesting depth, string- and escape-aware.
 * Recording every matched pair — not just top-level ones — means an
 * unbalanced "{" in surrounding prose cannot hide a later object: the
 * object still forms its own balanced region nested inside the phantom
 * one (#235). */
function balancedObjectSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const open: number[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inString) {
      if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      open.push(i);
    } else if (ch === "}") {
      const start = open.pop();
      if (start !== undefined) spans.push([start, i]);
    }
  }
  return spans;
}

/** CoT routinely restates the schema before answering, so the first-to-last
 * slice above is invalid JSON across that span. Scan balanced objects from
 * the end and return the last one that parses with an `operations` array —
 * the answer trailing the preamble (#197). */
function lastParseableOperationsObject(text: string): JsonObjectPayload | null {
  const spans = balancedObjectSpans(text);
  for (let s = spans.length - 1; s >= 0; s--) {
    const span = spans[s];
    if (!span) continue;
    try {
      const parsed: unknown = JSON.parse(text.slice(span[0], span[1] + 1));
      if (isJsonObjectPayload(parsed) && Array.isArray(parsed.operations)) {
        return parsed;
      }
    } catch {
      // keep scanning
    }
  }
  return null;
}

function extractJsonPayload(text: string): JsonObjectPayload | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const asObject = (value: unknown): JsonObjectPayload | null =>
    isJsonObjectPayload(value) && Array.isArray(value.operations) ? value : null;

  // A declined candidate (valid JSON, no `operations` array) must fall through
  // to the later paths rather than exit — exiting here is how a stray snippet
  // claimed the parse and forced the subprocess while a valid trailing
  // answer was present (#235).
  try {
    const parsed = asObject(JSON.parse(trimmed));
    if (parsed) return parsed;
  } catch {
    // continue
  }

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    try {
      const parsed = asObject(JSON.parse(fenced[1].trim()));
      if (parsed) return parsed;
    } catch {
      // continue
    }
  }

  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const parsed = asObject(JSON.parse(trimmed.slice(start, end + 1)));
      if (parsed) return parsed;
    } catch {
      return lastParseableOperationsObject(trimmed);
    }
  }

  return lastParseableOperationsObject(trimmed);
}

/** A winning thinking-channel candidate plus whether it sits at the tail of
 * the channel — the trust boundary for thinking-sourced operations. */
interface ThinkingOperationsCandidate {
  payload: JsonObjectPayload;
  trailing: boolean;
}

/** Thinking-sourced text takes its own extraction (#235): candidates are
 * validated on their `operations` array and scanned from the end, because a
 * chain of thought routinely restates the schema — or drafts an operation it
 * then rejects — before the final answer. The shared cascade would let an
 * earlier fenced draft win before this scan runs. The winner is the last
 * ops-bearing object; `trailing` reports whether anything follows it, which
 * decides how much to trust it. */
function extractThinkingOperations(text: string): ThinkingOperationsCandidate | null {
  const spans = balancedObjectSpans(text);
  for (let s = spans.length - 1; s >= 0; s--) {
    const span = spans[s];
    if (!span) continue;
    try {
      const parsed: unknown = JSON.parse(text.slice(span[0], span[1] + 1));
      if (isJsonObjectPayload(parsed) && Array.isArray(parsed.operations)) {
        return { payload: parsed, trailing: text.slice(span[1] + 1).trim() === "" };
      }
    } catch {
      // keep scanning
    }
  }
  return null;
}

function isMemoryCategory(value: unknown): value is MemoryCategory {
  return value === "failure"
    || value === "correction"
    || value === "insight"
    || value === "preference"
    || value === "convention"
    || value === "tool-quirk";
}

function isReviewTarget(value: unknown): value is ReviewMemoryOperation["target"] {
  return value === "memory" || value === "user" || value === "project" || value === "failure";
}

function isReviewAction(value: unknown): value is ReviewMemoryOperation["action"] {
  return value === "add" || value === "replace" || value === "remove";
}

export function parseReviewOperations(text: string): ReviewMemoryOperation[] | null {
  if (/nothing to save/i.test(text) && !text.includes("{")) {
    return [];
  }

  const payload = extractJsonPayload(text);
  if (!payload) {
    return null;
  }

  return mapOperationsArray(payload.operations);
}

/** Map a candidate `operations` array to validated review operations; null
 * means the payload is not an operations payload at all. */
function mapOperationsArray(operations: unknown): ReviewMemoryOperation[] | null {
  if (!Array.isArray(operations)) return null;

  const parsed: ReviewMemoryOperation[] = [];
  for (const item of operations) {
    if (!item || typeof item !== "object") continue;
    const op = item as Record<string, unknown>;
    if (!isReviewAction(op.action) || !isReviewTarget(op.target)) continue;

    const operation: ReviewMemoryOperation = {
      action: op.action,
      target: op.target,
    };
    if (typeof op.content === "string") operation.content = op.content;
    if (typeof op.old_text === "string") operation.old_text = op.old_text;
    if (isMemoryCategory(op.category)) operation.category = op.category;
    if (typeof op.failure_reason === "string") operation.failure_reason = op.failure_reason;
    parsed.push(operation);
  }

  return parsed;
}

export async function applyReviewOperations(
  store: MemoryStore,
  projectStore: MemoryStore | null,
  operations: ReviewMemoryOperation[],
  _dbManager: DatabaseManager | null = null,
  projectName?: string | null,
  options: {
    requireAtomicShrink?: boolean;
    expectedTarget?: ReviewMemoryOperation["target"];
    signal?: AbortSignal;
  } = {},
): Promise<ApplyReviewOperationsResult> {
  if (options.requireAtomicShrink) {
    if (operations.length === 0) {
      return {
        appliedCount: 0,
        skippedCount: 0,
        error: "Atomic plan requires at least one operation.",
      };
    }

    const target = operations[0]?.target;
    if (!target || operations.some((operation) => operation.target !== target)) {
      return {
        appliedCount: 0,
        skippedCount: operations.length,
        error: "Atomic plan must use exactly one target.",
      };
    }
    if (options.expectedTarget && target !== options.expectedTarget) {
      return {
        appliedCount: 0,
        skippedCount: operations.length,
        error: `Atomic plan targeted '${target}', expected '${options.expectedTarget}'.`,
      };
    }
    if (target === "project" && !projectStore) {
      return {
        appliedCount: 0,
        skippedCount: operations.length,
        error: "Project memory is unavailable.",
      };
    }

    if (options.signal?.aborted) {
      return { appliedCount: 0, skippedCount: operations.length, aborted: true };
    }
    const activeStore = target === "project" ? projectStore! : store;
    const memoryTarget = target === "project" ? "memory" : target;
    const mutationOperations = operations.map((operation) => ({
      action: operation.action,
      content: operation.content,
      oldText: operation.old_text,
      category: target === "failure" ? operation.category ?? "failure" : operation.category,
      failureReason: operation.failure_reason,
      project: target === "failure" ? projectName ?? undefined : undefined,
    }));
    const result = await activeStore.applyMutationPlan(memoryTarget, mutationOperations, {
      requireShrink: true,
      signal: options.signal,
    });
    if (options.signal?.aborted && !result.success) {
      return { appliedCount: 0, skippedCount: operations.length, aborted: true };
    }
    return result.success
      ? { appliedCount: operations.length, skippedCount: 0 }
      : {
          appliedCount: 0,
          skippedCount: operations.length,
          error: result.error ?? "Atomic memory plan failed.",
        };
  }

  let appliedCount = 0;
  let skippedCount = 0;

  for (let i = 0; i < operations.length; i++) {
    if (options.signal?.aborted) {
      skippedCount += operations.length - i;
      return { appliedCount, skippedCount, aborted: appliedCount === 0 };
    }
    const op = operations[i];
    if (op.target === "project" && !projectStore) {
      skippedCount++;
      continue;
    }

    const rawTarget = op.target;
    const memoryTarget = rawTarget === "project" ? "memory" : rawTarget === "failure" ? "failure" : rawTarget;
    const activeStore = rawTarget === "project" ? projectStore! : store;

    let result: MemoryResult;
    switch (op.action) {
      case "add": {
        if (!op.content?.trim()) {
          skippedCount++;
          continue;
        }
        if (rawTarget === "failure") {
          const category = op.category ?? "failure";
          result = await activeStore.addFailure(op.content, {
            category,
            failureReason: op.failure_reason,
            project: projectName ?? undefined,
            signal: options.signal,
          });
          if (result.success) {
            appliedCount++;
          } else {
            skippedCount++;
          }
        } else {
          result = await activeStore.add(memoryTarget, op.content, options.signal);
          if (result.success) {
            appliedCount++;
          } else {
            skippedCount++;
          }
        }
        break;
      }
      case "replace": {
        if (!op.old_text || !op.content?.trim()) {
          skippedCount++;
          continue;
        }
        result = await activeStore.replace(memoryTarget, op.old_text, op.content, options.signal);
        if (result.success) {
          appliedCount++;
        } else {
          skippedCount++;
        }
        break;
      }
      case "remove": {
        if (!op.old_text) {
          skippedCount++;
          continue;
        }
        result = await activeStore.remove(memoryTarget, op.old_text, options.signal);
        if (result.success) {
          appliedCount++;
        } else {
          skippedCount++;
        }
        break;
      }
      default:
        skippedCount++;
        continue;
    }

    if (options.signal?.aborted) {
      skippedCount += operations.length - i - 1;
      return { appliedCount, skippedCount, aborted: appliedCount === 0 };
    }
  }

  return { appliedCount, skippedCount };
}

/** Channel-aware text extraction: text blocks when present, otherwise the
 * thinking channel — thinking-default servers park the whole answer in the
 * reasoning channel (e.g. vLLM with DEFAULT_THINKING=max, regardless of the
 * client-side level), so it is recovered there rather than treated as a
 * parse error (#197). The source decides which extraction path parses it:
 * the text channel keeps the shared cascade, thinking takes its own
 * end-scan (#235). */
function responseChannelText(content: unknown): { text: string; source: "text" | "thinking" } {
  if (!Array.isArray(content)) return { text: "", source: "text" };
  const text = content
    .filter((block): block is { type: "text"; text: string } => (
      !!block && typeof block === "object" && (block as { type?: string }).type === "text"
    ))
    .map((block) => block.text)
    .join("\n");
  if (text.trim()) return { text, source: "text" };

  // Anthropic redacted_thinking arrives as {type:"thinking", redacted:true}
  // after normalization — there is no recoverable payload in it, and letting
  // it through would turn a redacted-only completion into a parse_error and
  // burn the subprocess fallback (#197).
  const thinking = content
    .filter((block): block is { type: "thinking"; thinking: string } => (
      !!block && typeof block === "object" && (block as { type?: string }).type === "thinking"
      && (block as { redacted?: boolean }).redacted !== true
    ))
    .map((block) => block.thinking)
    .join("\n");
  return { text: thinking, source: "thinking" };
}

const defaultProviderNoticeState = { logged: false };

/** Fired once per process when a provider returns the whole answer in its
 * thinking channel with an empty answer channel. That signature means the
 * provider's server-side thinking default is swallowing the output (the #197
 * report), so thinking-channel recovery is a workaround for a
 * misconfiguration, not a feature to rely on. */
function notifyThinkingChannelProvider(
  model: { provider?: unknown; id?: unknown },
  deps: { onProviderNotice?: (message: string) => void; providerNoticeState?: { logged: boolean } },
): void {
  const state = deps.providerNoticeState ?? defaultProviderNoticeState;
  if (state.logged) return;
  state.logged = true;
  const modelRef = typeof model?.provider === "string" && typeof model?.id === "string"
    ? `${model.provider}/${model.id}`
    : "the active model";
  const sink = deps.onProviderNotice ?? ((message: string) => console.warn(message));
  sink(
    `[pi-hermes-memory] Provider misconfiguration: ${modelRef} returned the whole answer in its thinking channel and left the answer channel empty. `
      + "This usually means server-side thinking is forced on for this provider (for example a vLLM server started with DEFAULT_THINKING=max). "
      + "Review recovery from the thinking channel is best-effort and can miss saves. "
      + "Ask your Pi to fix this as well.",
  );
}

/** `ModelRegistry.streamSimple` as hosts >= 0.86.0 expose it (earendil-works/pi#8964).
 * Older hosts, and the pinned dev dependency, type the registry without it. */
type RegistryStreamSimple = (
  model: Model<Api>,
  context: Context,
  options?: SimpleStreamOptions,
) => { result(): Promise<AssistantMessage> };

/** Hosts before 0.86.0 cannot stream through the model registry, so the global
 * completion cannot resolve extension-registered providers. The raw error names
 * an api id; this tells the user what to do about it. */
function withHostUpgradeHint(message: string, hostCanStream: boolean): string {
  if (hostCanStream || !/No API provider registered for api/i.test(message)) return message;
  return `${message} (this provider is registered by an extension; upgrade Pi to 0.86.0 or later so direct memory completions can use it)`;
}

export async function runDirectMemoryCompletion(
  ctx: DirectReviewContext,
  store: MemoryStore,
  projectStore: MemoryStore | null,
  options: RunDirectMemoryCompletionOptions,
  dbManager: DatabaseManager | null = null,
  projectName?: string | null,
  deps: {
    completeSimple?: typeof completeSimple;
    /** Test seam: replaces the console.warn sink for the provider notice. */
    onProviderNotice?: (message: string) => void;
    /** Test seam: dedupe state for the provider notice; omit for the process default. */
    providerNoticeState?: { logged: boolean };
  } = {},
): Promise<DirectReviewResult> {
  // Extension-registered providers (kiro, antigravity, ...) live in the session's
  // model runtime, not in pi-ai's global api registry, so route through the
  // registry when it can stream and keep the global call as the fallback.
  // Older hosts type `ModelRegistry` without `streamSimple`, hence the structural cast.
  const registry = ctx.modelRegistry as unknown as { streamSimple?: RegistryStreamSimple } | undefined;
  const hostCanStream = typeof registry?.streamSimple === "function";
  const complete: typeof completeSimple = deps.completeSimple
    ?? (typeof registry?.streamSimple === "function"
      ? (model, context, options) => registry.streamSimple!(model, context, options).result()
      : completeSimple);
  const aborted = (): DirectReviewResult => ({ ok: false, appliedCount: 0, fallbackReason: "aborted" });
  if (options.signal?.aborted) return aborted();

  let models: Model<Api>[];
  if (options.config.memoryModel) {
    // A host-supplied model is authoritative: when it cannot be resolved the
    // job is skipped rather than sent to the session model nobody chose.
    const resolved = await resolveMemoryModel(options.config.memoryModel, ctx.modelRegistry, options.signal);
    if (options.signal?.aborted) return aborted();
    if (!resolved.ok) return { ok: false, appliedCount: 0, fallbackReason: "no_model", error: resolved.error };
    models = [resolved.model];
  } else {
    models = resolveReviewModels(ctx.model, ctx.modelRegistry, options.config);
  }
  if (models.length === 0) {
    return { ok: false, appliedCount: 0, fallbackReason: "no_model" };
  }

  // One id per completion, reused across the chain: the whole chain is a single
  // job for a single conversation.
  const sessionId = readSessionId(ctx.sessionManager);

  // Try each model in chain: primary + llmFallbackModels. Only retry on
  // provider/auth/transport failures; parse errors are prompt-specific so we
  // still try the next model as it may have better instruction following.
  let lastResult: DirectReviewResult | undefined;
  for (let mi = 0; mi < models.length; mi++) {
    const model = models[mi]!;
    // A caller abort (user cancel, shutdown bound) ends the whole chain: the
    // next iteration's listener would never fire for an already-aborted
    // signal, so continuing would burn a full timeout per remaining model.
    if (options.signal?.aborted) return aborted();
    const auth = await resolveRequestAuth(ctx.modelRegistry, model);
    if (options.signal?.aborted) return aborted();
    if (!auth.ok || !hasRequestAuth(ctx.modelRegistry, model, auth)) {
      lastResult = {
        ok: false,
        appliedCount: 0,
        fallbackReason: "no_auth",
        error: auth.ok ? `No request authentication for ${model.provider}` : auth.error,
      };
      if (mi < models.length - 1) continue;
      return lastResult;
    }
    let requestAuth: DirectReviewAuth = { apiKey: auth.apiKey, headers: auth.headers, env: auth.env };

    const controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? REVIEW_COMPLETION_TIMEOUT_MS;
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = () => controller.abort();
    if (options.signal) {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
      if (options.signal.aborted) controller.abort();
    }

    const thinking = effectiveThinkingOverride(options.config);
    const userMessage: Message = {
      role: "user",
      content: [{ type: "text", text: options.userPrompt }],
      timestamp: Date.now(),
    };

    const request = { systemPrompt: options.systemPrompt, messages: [userMessage] };

    const completeOnce = async () => {
      const response = await complete(
        model,
        request,
        buildDirectReviewCompletionOptions(model, requestAuth, thinking, controller.signal, sessionId),
      );
      // Pi reports provider failures as an error message, not a throw: HTTP
      // errors from any provider, and setup failures (unknown or unconfigured
      // provider) from hosts that stream through the model registry. Settling
      // them here keeps the cause on the result; left alone they parse as
      // `parse_error` with no error text. Auth rejections take the same route
      // so the rotation retry below still sees them.
      if (response.stopReason === "error") {
        throw new Error(response.errorMessage || "provider returned an error response");
      }
      return response;
    };

    try {
      let response;
      try {
        response = await completeOnce();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (controller.signal.aborted || !isAuthRejection(message)) throw err;

        // Thrown failures and error assistant responses share this path. API keys
        // and OAuth headers can both rotate, so re-resolve through Pi and retry
        // once only when the effective request auth actually changed; otherwise
        // this is a real auth problem and the subprocess fallback should handle
        // it (#139).
        const rotated = await resolveRequestAuth(ctx.modelRegistry, model);
        if (!rotated.ok || !hasRequestAuth(ctx.modelRegistry, model, rotated) || sameRequestAuth(rotated, requestAuth)) throw err;

        requestAuth = { apiKey: rotated.apiKey, headers: rotated.headers, env: rotated.env };
        response = await completeOnce();
      }

      if (options.signal?.aborted) {
        clearTimeout(timeout);
        return aborted();
      }
      if (response.stopReason === "aborted" || controller.signal.aborted) {
        lastResult = { ok: false, appliedCount: 0, fallbackReason: "aborted" };
        if (mi < models.length - 1) { clearTimeout(timeout); continue; }
        return lastResult;
      }

      const { text, source } = responseChannelText(response.content);
      // The thinking-only signature means the provider's server-side thinking
      // default is swallowing the answer channel (#197). Recovery works, but
      // it is best-effort; surface the misconfiguration once per process so
      // the user can fix the provider instead of relying on the recovery.
      if (source === "thinking" && text.trim() !== "") {
        notifyThinkingChannelProvider(model, deps);
      }

      // Thinking-sourced text takes its own extraction (#235): candidates are
      // validated on their `operations` array and scanned from the end, and
      // the winner's trailing-ness sets how much to trust it. The text channel
      // keeps the shared cascade untouched so today's parse successes do not
      // move.
      let operations: ReviewMemoryOperation[] | null;
      let unparsableThinking = false;
      if (source === "thinking") {
        const extraction = extractThinkingOperations(text);
        if (extraction) {
          operations = mapOperationsArray(extraction.payload.operations) ?? [];
          // A candidate that is not trailing is draft-grade: apply only its
          // adds. Trusting a draft's replace/remove — or reaching back to an
          // earlier candidate when the trailing one is empty — would execute
          // operations the model may have rejected; a missed save is
          // recoverable, a wrong deletion is not.
          if (!extraction.trailing) {
            operations = operations.filter((operation) => operation.action === "add");
          }
        } else {
          operations = null;
          unparsableThinking = true;
        }
      } else {
        operations = parseReviewOperations(text);
      }

      // A clean stop with no usable output — nothing in either channel, or
      // thinking-sourced output that parses to nothing — settles
      // empty_response: the subprocess would run the same model against the
      // same server-side thinking default and fail the same way (#197). The
      // chain still walks llmFallbackModels first, like parse_error does: a
      // silent primary model should not end the review while a configured
      // fallback may answer (#235). Never the subprocess on this path.
      // Truncated responses (stopReason "length") still fall through to
      // parse_error so the chain can retry them.
      if ((!text.trim() || unparsableThinking) && response.stopReason === "stop") {
        lastResult = { ok: true, appliedCount: 0, fallbackReason: "empty_response" };
        if (mi < models.length - 1) { clearTimeout(timeout); continue; }
        return lastResult;
      }
      if (operations === null) {
        lastResult = { ok: false, appliedCount: 0, fallbackReason: "parse_error" };
        if (mi < models.length - 1) { clearTimeout(timeout); continue; }
        return lastResult;
      }
      if (operations.length === 0) {
        clearTimeout(timeout);
        return { ok: true, appliedCount: 0, fallbackReason: "empty" };
      }
      if (controller.signal.aborted || options.signal?.aborted) {
        return aborted();
      }

      const applied = await applyReviewOperations(
        store,
        projectStore,
        operations,
        dbManager,
        projectName,
        {
          requireAtomicShrink: options.requireAtomicShrink,
          expectedTarget: options.expectedTarget,
          signal: options.signal,
        },
      );
      if (applied.aborted && applied.appliedCount === 0) {
        return aborted();
      }
      if (applied.error) {
        lastResult = {
          ok: false,
          appliedCount: 0,
          fallbackReason: "provider_error",
          error: applied.error,
        };
        if (mi < models.length - 1) { clearTimeout(timeout); continue; }
        return lastResult;
      }
      clearTimeout(timeout);
      return { ok: true, appliedCount: applied.appliedCount };
    } catch (err) {
      if (options.signal?.aborted) {
        clearTimeout(timeout);
        return aborted();
      }
      if (controller.signal.aborted) {
        lastResult = { ok: false, appliedCount: 0, fallbackReason: "aborted" };
      } else {
        lastResult = {
          ok: false,
          appliedCount: 0,
          fallbackReason: "provider_error",
          error: withHostUpgradeHint(err instanceof Error ? err.message : String(err), hostCanStream),
        };
      }
      if (mi < models.length - 1) { clearTimeout(timeout); continue; }
      return lastResult!;
    } finally {
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", onExternalAbort);
    }
  }
  return lastResult ?? { ok: false, appliedCount: 0, fallbackReason: "provider_error", error: "All fallback models failed" };
}
