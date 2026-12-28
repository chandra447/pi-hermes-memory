import { existsSync, readFileSync, readdirSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import stripAnsi from "strip-ansi";
import type { MemoryConfig, ThinkingLevel } from "../types.ts";
import { runAbortable } from "../effect/boundary.ts";
import { AGENT_ROOT } from "../paths.ts";
import { MEMORY_WRITE_TOOL_NAMES } from "../constants.ts";

type ChildLlmConfig = Pick<MemoryConfig, "llmModelOverride" | "llmThinkingOverride" | "childExtensionPaths">;

export interface PiExecResult {
  code: number;
  stdout?: string;
  stderr?: string;
  killed?: boolean;
}

export function cleanChildStderr(stderr?: string): string {
  const originalStderr = stripAnsi(stderr ?? "").trim();
  return originalStderr
    .split(/\r?\n/)
    // Pi model-resolver.js emits these model-scope warnings during child startup.
    .filter((line) => !line.startsWith("Warning: No models match pattern "))
    .join("\n")
    .trim() || originalStderr;
}

export interface ChildPiModel {
  provider: string;
  id: string;
}

export function resolveChildPiModel(
  model: { provider?: string; id?: string } | undefined,
): ChildPiModel | undefined {
  return model?.provider && model.id
    ? { provider: model.provider, id: model.id }
    : undefined;
}

interface ExecChildPromptOptions {
  signal?: AbortSignal;
  cwd?: string;
  model?: ChildPiModel;
  timeoutMs: number;
  retryWithoutOverrides?: boolean;
  /** Run a tool-free, extension-free child (no -e flags, --no-tools). */
  isolated?: boolean;
}

interface ExecChildPromptDependencies {
  removeTemporaryDirectory: (dir: string) => Promise<void>;
}

const DEFAULT_EXEC_CHILD_PROMPT_DEPENDENCIES: ExecChildPromptDependencies = {
  removeTemporaryDirectory: async (dir) => {
    await fs.rm(dir, { recursive: true, force: true });
  },
};

const WATCHDOG_EXIT_GRACE_MS = 5000;
const CHILD_PROCESS_WATCHDOG_PATH = fileURLToPath(
  new URL("./child-process-watchdog.mjs", import.meta.url),
);

// child-process-watchdog.mjs sets this name as a literal because it runs as
// plain node and cannot import this module. Only children spawned through the
// watchdog carry it.
export const MEMORY_CHILD_ENV_VAR = "PI_HERMES_MEMORY_CHILD";
export function isMemoryChildProcess(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env[MEMORY_CHILD_ENV_VAR] === "1";
}

export interface ChildPiInvocation {
  command: string;
  args: string[];
}

interface ResolveChildPiInvocationOptions {
  platform?: NodeJS.Platform;
  execPath?: string;
  argv?: string[];
  piCliPath?: string | null;
}

const OVERRIDE_FAILURE_SUBJECT = /\b(model|provider|thinking)\b/i;
const OVERRIDE_FAILURE_REASON = /\b(not found|unknown|invalid|unsupported|unavailable|unrecognized|no match|no matches|cannot resolve|failed to resolve)\b/i;

// Resolve the path to pi-hermes-memory's own extension entry point.
// Used to pass -e <path> to child subprocesses so they only load this
// extension instead of all plugins from settings.json.
const OWN_EXTENSION_PATH: string = (() => {
  try {
    return resolve(dirname(fileURLToPath(import.meta.url)), "../index.ts");
  } catch {
    return "";
  }
})();

function normalizedModelOverride(config: ChildLlmConfig): string | undefined {
  const trimmed = config.llmModelOverride?.trim();
  return trimmed ? trimmed : undefined;
}

function effectiveThinkingOverride(config: ChildLlmConfig): ThinkingLevel | undefined {
  return config.llmThinkingOverride ?? (normalizedModelOverride(config) ? "off" : undefined);
}

export function hasChildLlmOverrides(config: ChildLlmConfig): boolean {
  return normalizedModelOverride(config) !== undefined || effectiveThinkingOverride(config) !== undefined;
}

/** @deprecated No longer called after PR #78 — kept for API backward compat. */
export function inheritedExtensionArgs(argv: string[] = process.argv.slice(2)): string[] {
  const args: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const current = argv[i];
    if (current === "-e" || current === "--extension") {
      const next = argv[i + 1];
      if (typeof next === "string" && next.length > 0) {
        args.push(current, next);
        i++;
      }
      continue;
    }

    if (current.startsWith("--extension=")) {
      args.push(current);
    }
  }

  return args;
}

// Provider-auth-adapter packages (e.g. Anthropic/xAI/Codex OAuth) inject
// subscription billing headers via pi.registerProvider(). --no-extensions
// strips these from child `pi -p` subprocesses, which silently rebills
// subscription usage as pay-as-you-go "extra usage" instead (see issue #94).
//
// pi has no runtime API to enumerate loaded extensions or map a registered
// provider back to its extension file, so we can't ask pi "what adapter is
// active" directly. Instead we mirror pi's OWN static package-discovery
// convention (package.json -> "pi": { "extensions": [...] }, the same field
// pi-hermes-memory's own package.json declares) and match sibling package
// names against a naming convention, so a future xai-oauth-adapter or
// pi-codex-oauth-adapter is picked up automatically without a code change
// here — no code execution, just JSON reads of sibling package.json files.
const AUTH_ADAPTER_NAME_PATTERNS: readonly RegExp[] = [
  /(^|[-/])oauth-adapter$/,
  /(^|[-/])auth-adapter$/,
];

// These provider adapters predate the *-auth-adapter convention. Keep this
// list exact so an arbitrary suffixless *-auth package cannot access child
// maintenance prompts.
const AUTH_ADAPTER_PACKAGE_NAMES: ReadonlySet<string> = new Set([
  "pi-claude-auth",
  "@gotgenes/pi-anthropic-auth",
]);

function isAuthAdapterPackageName(name: string): boolean {
  return (
    AUTH_ADAPTER_PACKAGE_NAMES.has(name)
    || AUTH_ADAPTER_NAME_PATTERNS.some((pattern) => pattern.test(name))
  );
}

// Read a sibling package's "pi": { "extensions": [...] } manifest field —
// the same field pi's own loader reads — and resolve declared paths
// relative to that package's directory. Mirrors loader.js#resolveExtensionEntries.
function readPackageExtensionEntries(packageDir: string): string[] {
  const packageJsonPath = join(packageDir, "package.json");
  if (!existsSync(packageJsonPath)) return [];

  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(packageJsonPath, "utf-8"));
  } catch {
    return [];
  }

  const declaredExtensions = (manifest as { pi?: { extensions?: unknown } } | null)?.pi?.extensions;
  if (!Array.isArray(declaredExtensions)) return [];

  const entries: string[] = [];
  for (const relativePath of declaredExtensions) {
    if (typeof relativePath !== "string") continue;
    const resolved = resolve(packageDir, relativePath);
    if (existsSync(resolved)) entries.push(resolved);
  }
  return entries;
}

function scanRootForAuthAdapters(root: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return [];
  }

  const detected: string[] = [];
  for (const entry of entries) {
    if (entry.startsWith("@")) {
      // Scoped org, e.g. @xai/pi-oauth-adapter — one extra level, no deeper.
      const scopeDir = join(root, entry);
      let scopedPackages: string[];
      try {
        scopedPackages = readdirSync(scopeDir);
      } catch {
        continue;
      }
      for (const scopedName of scopedPackages) {
        if (!isAuthAdapterPackageName(`${entry}/${scopedName}`)) continue;
        detected.push(...readPackageExtensionEntries(join(scopeDir, scopedName)));
      }
      continue;
    }

    if (!isAuthAdapterPackageName(entry)) continue;
    detected.push(...readPackageExtensionEntries(join(root, entry)));
  }
  return detected;
}

// `roots` is overridable so tests can point this at fixture directories
// instead of the real sibling-packages trees. Two roots are scanned by
// default: packages installed alongside pi-hermes-memory's own package
// (the common npm-managed-extensions layout), and AGENT_ROOT's npm
// directory (covers pi-hermes-memory being loaded from elsewhere, e.g. a
// local dev checkout via -e, while the adapter is still npm-managed).
export function detectAuthAdapterExtensionPaths(roots?: string[]): string[] {
  const searchRoots = roots ?? [
    OWN_EXTENSION_PATH ? resolve(dirname(dirname(OWN_EXTENSION_PATH)), "..") : "",
    join(AGENT_ROOT, "npm", "node_modules"),
  ].filter((root) => root.length > 0);

  const seenRoots: string[] = [];
  const detected: string[] = [];
  for (const root of searchRoots) {
    if (seenRoots.includes(root)) continue;
    seenRoots.push(root);
    detected.push(...scanRootForAuthAdapters(root));
  }
  return detected;
}

function childExtensionSources(config: ChildLlmConfig): string[] {
  const seen = new Set<string>();
  const sources: string[] = [];
  const append = (candidate: string | undefined): void => {
    const trimmed = candidate?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    sources.push(trimmed);
  };

  // These paths are discovered by Hermes rather than explicitly trusted in
  // configuration, so keep the local existence check before forwarding them.
  if (OWN_EXTENSION_PATH && existsSync(OWN_EXTENSION_PATH)) append(OWN_EXTENSION_PATH);
  for (const source of config.childExtensionPaths ?? []) append(source);
  for (const adapterPath of detectAuthAdapterExtensionPaths()) {
    const normalized = resolve(adapterPath);
    if (existsSync(normalized)) append(normalized);
  }
  return sources;
}

function appendOwnExtensionArgs(args: string[], config: ChildLlmConfig): void {
  // Skip all packages from settings.json (--no-extensions) — the subprocess
  // loads only Hermes and explicitly trusted provider/auth sources. Leave
  // configured sources untouched so Pi's -e resolver owns path expansion and
  // package-source handling exactly as it does for normal CLI invocations.
  args.push("--no-extensions");
  for (const extensionSource of childExtensionSources(config)) {
    args.push("-e", extensionSource);
  }
  // Host-enforced tool allowlist for memory children (#275): review, flush,
  // correction-save and consolidation children only ever write through the
  // three memory tools, so every other tool — file writers like
  // edit/write/bash as well as skill_manage — stays unreachable in the
  // subprocess. A weak fallback model can therefore not modify the user's
  // repo from a journal-less child. Enforced by pi's --tools and --exclude-tools
  // (built-in and extension tools alike), not by the prompt. Placed on this shared helper
  // because both argv builders (primary and retry-without-overrides) call
  // it, so the two stay in sync by construction. The child's cwd stays the
  // session cwd: the memory tools bind the project store from it, and with
  // file tools unreachable the cwd is no longer the risk.
  args.push("--tools", MEMORY_WRITE_TOOL_NAMES.join(","));
  // Exclude MCP explicitly: on pi 1.0.4+ --tools keeps MCP tools unless an
  // mcp__ entry is listed, and a builtin:mcp entry in childExtensionPaths can
  // load them past --no-extensions. Before 1.0.4 --tools already dropped them,
  // the pattern is a no-op, and --no-mcp exits.
  args.push("--exclude-tools", "mcp__*");
}

export function buildChildPiPromptArgs(
  prompt: string,
  config: ChildLlmConfig,
  _argv: string[] = process.argv.slice(2),
  activeModel?: ChildPiModel,
): string[] {
  const args = ["-p", "--no-session"];
  const model = normalizedModelOverride(config)
    ?? (activeModel?.provider && activeModel.id ? `${activeModel.provider}/${activeModel.id}` : undefined);
  const thinking = effectiveThinkingOverride(config);

  if (model) args.push("--model", model);
  if (thinking) args.push("--thinking", thinking);
  appendOwnExtensionArgs(args, config);
  args.push(prompt);

  return args;
}

/**
 * Args for an isolated, tool-free proposal child. No extension paths are
 * loaded — not Hermes, not configured paths, not provider-auth adapters — and
 * every tool, skill, prompt template, context file and project-trust source is
 * disabled. The only extension mechanism that could load is explicit `-e`, and
 * this builder never emits one.
 */
export function buildIsolatedChildPiPromptArgs(prompt: string, config: ChildLlmConfig): string[] {
  const args = ["-p", "--no-session"];
  const model = normalizedModelOverride(config);
  const thinking = effectiveThinkingOverride(config);
  if (model) args.push("--model", model);
  if (thinking) args.push("--thinking", thinking);
  args.push(
    "--no-extensions",
    "--no-tools",
    "--exclude-tools", "mcp__*",
    "--no-skills",
    "--no-prompt-templates",
    "--no-context-files",
    "--no-approve",
  );
  args.push(prompt);
  return args;
}

function basePromptArgs(prompt: string, config: ChildLlmConfig, activeModel?: ChildPiModel): string[] {
  // Always use --no-extensions + own path so the retry also avoids loading
  // all settings.json packages — matching the primary code path.
  const args = ["-p", "--no-session"];
  if (activeModel?.provider && activeModel.id) {
    args.push("--model", `${activeModel.provider}/${activeModel.id}`);
  }
  appendOwnExtensionArgs(args, config);
  args.push(prompt);
  return args;
}

function isCliJsPath(value: string | undefined): value is string {
  if (!value) return false;
  return value.replace(/\\/g, "/").toLowerCase().endsWith("/cli.js");
}

function resolvedInstalledPiCliPath(): string | undefined {
  try {
    const packageEntry = import.meta.resolve("@earendil-works/pi-coding-agent");
    const entryPath = fileURLToPath(packageEntry);
    const cliPath = join(dirname(entryPath), "cli.js");
    return existsSync(cliPath) ? cliPath : undefined;
  } catch {
    return undefined;
  }
}

function resolvedPiCliPath(options: ResolveChildPiInvocationOptions): string | undefined {
  if (options.piCliPath !== undefined) {
    return options.piCliPath ?? undefined;
  }

  const argv = options.argv ?? process.argv;
  const currentCli = argv[1];
  if (isCliJsPath(currentCli) && existsSync(currentCli)) {
    return currentCli;
  }

  return resolvedInstalledPiCliPath();
}

function isStandaloneOmpExecutable(value: string): boolean {
  const baseName = value.replace(/\\/g, "/").split("/").pop()?.toLowerCase();
  return baseName === "omp.exe" || baseName === "omp.com";
}

function resolvedWindowsPiInvocation(
  args: string[],
  execPath: string,
): ChildPiInvocation | undefined {
  const pathEntries = (process.env.PATH ?? process.env.Path ?? "")
    .split(";")
    .map((entry) => entry.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);

  for (const directory of pathEntries) {
    for (const executableName of ["pi.exe", "pi.com"]) {
      const executablePath = join(directory, executableName);
      if (existsSync(executablePath)) {
        return { command: executablePath, args };
      }
    }

    if (!existsSync(join(directory, "pi.cmd")) && !existsSync(join(directory, "pi.bat"))) {
      continue;
    }

    for (const cliPath of [
      join(directory, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js"),
      join(directory, "node_modules", "@earendil-works", "pi-coding-agent", "cli.js"),
    ]) {
      if (existsSync(cliPath)) {
        return { command: execPath, args: [cliPath, ...args] };
      }
    }
  }

  // Standalone OMP host fallback (issue #211): only used when no Pi CLI,
  // executable, or shim is available on Windows.
  if (isStandaloneOmpExecutable(execPath) && existsSync(execPath)) {
    return { command: execPath, args };
  }

  for (const directory of pathEntries) {
    for (const executableName of ["omp.exe", "omp.com"]) {
      const executablePath = join(directory, executableName);
      if (existsSync(executablePath)) {
        return { command: executablePath, args };
      }
    }
  }

  const localAppData = (process.env.LOCALAPPDATA ?? "").trim().replace(/^"|"$/g, "");
  if (localAppData) {
    for (const executableName of ["omp.exe", "omp.com"]) {
      const executablePath = join(localAppData, "omp", executableName);
      if (existsSync(executablePath)) {
        return { command: executablePath, args };
      }
    }
  }

  return undefined;
}

export function resolveChildPiInvocation(
  args: string[],
  options: ResolveChildPiInvocationOptions = {},
): ChildPiInvocation {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return { command: "pi", args };
  }

  const piCliPath = resolvedPiCliPath(options);
  if (piCliPath) {
    return {
      command: options.execPath ?? process.execPath,
      args: [piCliPath, ...args],
    };
  }

  const fallback = resolvedWindowsPiInvocation(args, options.execPath ?? process.execPath);
  if (fallback) return fallback;

  throw new Error("Unable to resolve a directly executable Pi CLI on Windows");
}

export function resolveWatchedChildPiInvocation(
  invocation: ChildPiInvocation,
  timeoutMs: number,
  cancellationPath = "-",
): ChildPiInvocation {
  return {
    command: process.execPath,
    args: [
      CHILD_PROCESS_WATCHDOG_PATH,
      String(timeoutMs),
      cancellationPath,
      invocation.command,
      ...invocation.args,
    ],
  };
}

function shouldRetryWithoutOverridesFromText(text: string | undefined): boolean {
  if (!text) return false;
  return OVERRIDE_FAILURE_SUBJECT.test(text) && OVERRIDE_FAILURE_REASON.test(text);
}

function shouldRetryWithoutOverrides(result: PiExecResult): boolean {
  return shouldRetryWithoutOverridesFromText(result.stderr) || shouldRetryWithoutOverridesFromText(result.stdout);
}

function shouldRetryWithoutOverridesForError(error: unknown): boolean {
  return shouldRetryWithoutOverridesFromText(String(error));
}

async function writePromptToTemporaryFile(prompt: string): Promise<{ dir: string; filePath: string }> {
  const dir = await fs.mkdtemp(join(os.tmpdir(), "pi-hermes-prompt-"));
  const filePath = join(dir, "prompt.md");
  try {
    await fs.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
    return { dir, filePath };
  } catch (error) {
    try { await fs.rm(dir, { recursive: true, force: true }); } catch {}
    throw error;
  }
}

const runChildWithPromptFile = Effect.fn("piChildProcess.runChildWithPromptFile")(function* (
  pi: Pick<ExtensionAPI, "exec">,
  config: ChildLlmConfig,
  options: ExecChildPromptOptions,
  temporary: { dir: string; filePath: string },
) {
  const execOptions = {
    // An isolated proposal child runs inside its private prompt directory so
    // project-local discovery has nothing to see even if a flag is ignored.
    cwd: options.isolated ? temporary.dir : options.cwd,
    timeout: options.timeoutMs + WATCHDOG_EXIT_GRACE_MS,
  };
  const promptReference = `@${temporary.filePath}`;
  const cancellationPath = join(temporary.dir, "cancel");
  let cancellationRequest: Promise<void> | undefined;
  let activeChild: Promise<PiExecResult> | undefined;

  const requestCancellation = (): Promise<void> => {
    cancellationRequest ??= fs.writeFile(cancellationPath, "", { mode: 0o600 }).catch(() => {});
    return cancellationRequest;
  };
  const onAbort = (): void => { void requestCancellation(); };

  // No signal is forwarded to pi.exec: the watchdog owns child timeouts and
  // cancellation through the cancel file, and kills the process group itself.
  const runChild = (invocation: ChildPiInvocation): Effect.Effect<PiExecResult, unknown> =>
    Effect.tryPromise({
      try: () => {
        const child = Promise.resolve(pi.exec(invocation.command, invocation.args, execOptions)) as Promise<PiExecResult>;
        activeChild = child;
        return child.finally(() => {
          if (activeChild === child) activeChild = undefined;
        });
      },
      catch: (error) => error,
    });

  // Interruption (runtime disposal, an enclosing scope) requests the same
  // cancellation and waits at most the watchdog grace period for the child.
  const cancelAndWait = Effect.gen(function* () {
    yield* Effect.tryPromise({ try: () => requestCancellation(), catch: (error) => error }).pipe(Effect.ignore);
    const child = activeChild;
    if (!child) return;
    const settled = Effect.callback<void>((resume) => {
      void child.then(() => resume(Effect.void), () => resume(Effect.void));
    });
    yield* settled.pipe(Effect.timeoutOption(WATCHDOG_EXIT_GRACE_MS), Effect.asVoid);
  });

  const body = Effect.gen(function* () {
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) {
      yield* Effect.tryPromise({ try: () => requestCancellation(), catch: (error) => error }).pipe(Effect.ignore);
    }

    const retryable = !options.isolated
      && options.retryWithoutOverrides === true
      && hasChildLlmOverrides(config);
    const primaryAttempt = Effect.gen(function* () {
      const invocation = yield* Effect.try({
        try: () => resolveWatchedChildPiInvocation(
          resolveChildPiInvocation(
            options.isolated
              ? buildIsolatedChildPiPromptArgs(promptReference, config)
              : buildChildPiPromptArgs(promptReference, config, process.argv.slice(2), options.model),
          ),
          options.timeoutMs,
          cancellationPath,
        ),
        catch: (error) => error,
      });
      return yield* runChild(invocation);
    });
    const primary = yield* primaryAttempt.pipe(
      Effect.map((result) => ({ _tag: "result" as const, result })),
      Effect.catch((error) => Effect.succeed({ _tag: "error" as const, error })),
    );
    if (primary._tag === "result") {
      if (primary.result.code === 0 || !retryable || !shouldRetryWithoutOverrides(primary.result)) {
        return primary.result;
      }
    } else if (!retryable || !shouldRetryWithoutOverridesForError(primary.error)) {
      return yield* Effect.fail(primary.error);
    }

    const retryInvocation = yield* Effect.try({
      try: () => resolveWatchedChildPiInvocation(
        resolveChildPiInvocation(basePromptArgs(promptReference, config, options.model)),
        options.timeoutMs,
        cancellationPath,
      ),
      catch: (error) => error,
    });
    return yield* runChild(retryInvocation);
  });

  return yield* body.pipe(
    Effect.ensuring(Effect.sync(() => { options.signal?.removeEventListener("abort", onAbort); })),
    Effect.onInterrupt(() => cancelAndWait),
  );
});

const execChildPromptEffect = Effect.fn("piChildProcess.execChildPrompt")(function* (
  pi: Pick<ExtensionAPI, "exec">,
  prompt: string,
  config: ChildLlmConfig,
  options: ExecChildPromptOptions,
  dependencies: ExecChildPromptDependencies,
) {
  return yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => writePromptToTemporaryFile(prompt),
      catch: (error) => error,
    }),
    (temporary) => runChildWithPromptFile(pi, config, options, temporary),
    (temporary) => Effect.tryPromise({
      try: () => dependencies.removeTemporaryDirectory(temporary.dir),
      catch: (error) => error,
    }).pipe(
      Effect.catch(() => Effect.tryPromise({
        try: () => fs.unlink(temporary.filePath),
        catch: (error) => error,
      }).pipe(Effect.ignore)),
    ),
  );
});

export async function execChildPrompt(
  pi: Pick<ExtensionAPI, "exec">,
  prompt: string,
  config: ChildLlmConfig,
  options: ExecChildPromptOptions,
  dependencies: ExecChildPromptDependencies = DEFAULT_EXEC_CHILD_PROMPT_DEPENDENCIES,
): Promise<PiExecResult> {
  return runAbortable(execChildPromptEffect(pi, prompt, config, options, dependencies));
}

export async function execIsolatedChildPrompt(
  pi: Pick<ExtensionAPI, "exec">,
  prompt: string,
  config: ChildLlmConfig,
  options: { signal?: AbortSignal; timeoutMs: number },
  dependencies: ExecChildPromptDependencies = DEFAULT_EXEC_CHILD_PROMPT_DEPENDENCIES,
): Promise<PiExecResult> {
  return runAbortable(execChildPromptEffect(pi, prompt, config, { ...options, isolated: true }, dependencies));
}
