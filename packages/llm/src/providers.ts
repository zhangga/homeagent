/**
 * Local agent-CLI providers (mew's "provider" concept, adapted to a single
 * machine). mew routes a task to a provider running on some Device; homeagent
 * has no remote devices, so a "provider" here is an agent CLI installed on THIS
 * machine (claude / codex / agy / trae-cli). This module is the single choke point for
 * all CLI provider traffic — like gateway.ts is for the network gateway.
 *
 * Two responsibilities:
 *   - detectProviders(): probe each known CLI with `--version` (bounded), and
 *     verify each CLI's required execution capabilities and authenticated status
 *     with no-completion probes, so the backend only offers providers that are
 *     runnable and ready.
 *     (A CLI can be on PATH yet broken — e.g. a Windows npm shim under WSL with
 *     no linux `node` — and must NOT be offered.)
 *   - runProviderDetailed(): spawn the CLI non-interactively and normalize its
 *     answer plus any structured usage it reports. runProvider() keeps the
 *     legacy text-only boundary for external callers.
 *
 * The built-in "gateway" provider (the Anthropic network gateway) is handled by
 * gateway.ts, not here; it is always available and is the default.
 */
import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { AI_OPERATION_TIMEOUT_MS, brandedEnv, config, logger, normalizeFeishuAppId, fileIdentity, fileIdentitiesMatch, type FileIdentity, type ProviderProgressEvent } from "@homeagent/shared";
import { SkillBundleWorker } from "./skill-bundle-client.ts";
export { captureProviderSkillBundle, captureProviderSkillBundleAsync, hashProviderSkillBundle, hashProviderSkillBundleAsync } from "./skill-bundle.ts";
export {
  CODEX_REASONING_EFFORTS,
  GATEWAY_MODELS,
  codexReasoningEffortsForModel,
  curatedProviderModels,
  isCodexReasoningEffortSupported,
  isPersistedCodexReasoningEffortSupported,
  providerModels,
  type CodexReasoningEffort,
} from "./provider-models.ts";
import { CURATED_CLI_MODELS, isCodexReasoningEffortSupported, isPersistedCodexReasoningEffortSupported, type CodexReasoningEffort } from "./provider-models.ts";
export {
  codexProgressEventFromLine,
  createAgyProgressParser,
  createClaudeProgressParser,
} from "./provider-progress.ts";
import {
  codexProgressEventFromLine,
  createAgyProgressParser,
  createClaudeProgressParser,
} from "./provider-progress.ts";
export {
  ProviderRunError,
  isProviderCapacityError,
  isProviderLoginExpiredError,
  isProviderNativeSessionIsolationError,
  isProviderNativeSessionParentMissingError,
  isProviderTimeoutError,
  providerFailureDetail,
  type CompletionUsage,
  type NativeSessionRequest,
  type ProviderId,
  type ProviderRunResult,
  type UsageCostBasis,
  type UsageSource,
} from "./provider-output.ts";
import {
  CODEX_NATIVE_SESSION_PREFLIGHT_ERROR,
  ProviderRunError,
  isProviderCapacityError,
  isProviderLoginExpiredError,
  isProviderNativeSessionIsolationError,
  isProviderNativeSessionParentMissingError,
  isProviderTimeoutError,
  nativeSessionId,
  parseAgyResult,
  parseClaudeResult,
  parseCodexResult,
  providerFailureDetail,
  sanitizedProviderDiagnostic,
  unavailableResult,
  validateNativeSessionRequest,
  validateNativeSessionResult,
  type CompletionUsage,
  type NativeSessionRequest,
  type ProviderId,
  type ProviderRunResult,
} from "./provider-output.ts";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ImageInput } from "./gateway.ts";
import { collectCodexExecutionEvidence, type ProviderExecutionEvidence, type ProviderExecutionMetadata } from "./execution-evidence.ts";
import { ProviderPreparationError, SKILL_STAGING_MAX_BYTES, NATIVE_SESSION_ISSUE_LABELS, type NativeSessionIssue } from "./provider-preparation.ts";
import { resolveCodexExecutionPolicy, type CodexExecutionMode } from "./codex-execution-policy.ts";
import { ambientCodexHome, readLocalCodexTransportConfig } from "./codex-transport-config.ts";
import { createSkillLoader, type SkillLoader } from "./skill-loader.ts";

const log = logger.child("providers");

/**
 * The default local CLI used when an agent doesn't specify one. "gateway" is no
 * longer a user-selectable provider (the internal API is only used by the claude
 * CLI, not homeagent directly), so agents default to a real CLI.
 */
export const DEFAULT_CLI_PROVIDER: ProviderId = "claude";

interface CliSpec {
  id: ProviderId;
  /** display name (mirrors mew's labels) */
  name: string;
  /** binary looked up on PATH */
  bin: string;
  /** managed-install override used by the standalone desktop application */
  envBin: "CODEX_BIN" | "CLAUDE_BIN" | "AGY_BIN" | "TRAE_BIN";
  /** Official default install paths checked when the binary is not yet in the inherited PATH. */
  defaultBinPaths?: (source?: NodeJS.ProcessEnv, userHome?: string) => string[];
  /** args that print a version quickly and exit */
  versionArgs: string[];
  /** curated model ids this provider commonly offers (mew shows these per-provider) */
  models: string[];
  /**
   * Build the argv to run a one-shot, non-interactive completion. System/model
   * are folded in per CLI; Claude and Codex read prompts from stdin so message
   * bodies are not exposed through argv or truncated by Windows command shims.
   */
  buildRun: (input: PreparedRunInput) => string[];
}

export interface RunInput {
  /** Stable local app selected by HomeAgent, never the ambient CLI default. */
  larkProfile?: string;
  /** Core owns authorization. Held only through synchronous spawn/cancel registration. */
  acquireExecutionPermit?: () => ProviderExecutionPermit;
  /** Private, redacted metadata only; never part of the model prompt or argv. */
  onExecutionEvidence?: (evidence: ProviderExecutionEvidence) => void;
  /** Public/operator progress events; observer failures never affect execution. */
  onProgress?: (event: ProviderProgressEvent) => void | Promise<void>;
  prompt: string;
  system?: string;
  model?: string;
  reasoningEffort?: CodexReasoningEffort;
  /** local images attached to the current user turn */
  images?: ImageInput[];
  /** Resolved Skill identifiers supplied independently of ProviderExecution. */
  skills?: string[];
  /** Canonical, hash-verified Skill bundles supplied only for this invocation. */
  skillInputs?: ProviderSkillInput[];
  /** Canonical Agent working directory used by the current call. */
  workdir?: string;
  /** Canonical HomeAgent data root protected from Provider filesystem tools. */
  protectedDataRoot?: string;
  /** Present for Chat, Task, or explicit web-research grants; absent for distillation. */
  execution?: ProviderExecution;
  /** Final-response contract for providers with native structured-output support. */
  outputSchema?: Record<string, unknown>;
  /** Caller output budget, enforced locally when the CLI has no native flag. */
  maxTokens?: number;
  /** Explicitly start or fork a Provider-owned conversation. Omitted calls stay isolated. */
  nativeSession?: NativeSessionRequest;
  /**
   * Apply the same frozen Codex topic boundary to an internal routing or
   * classification call that intentionally does not join Provider history.
   */
  nativeTopic?: boolean;
  /** @deprecated Use nativeTopic; this flag never selects a filesystem policy. */
  nativeSessionIsolation?: boolean;
}

export interface ProviderExecutionPermit {
  /** Register cancellation before releasing the launch/revoke lock; return an unregister callback. */
  register(cancel: () => void): () => void;
  release(): void;
}

/** Ephemeral path evidence for one frozen Skill; never persisted or returned to clients. */
export interface ProviderSkillInput {
  name: string;
  /** Discovery metadata only; bundle bytes remain pinned by bundleHash. */
  description?: string;
  directory: string;
  skillFile: string;
  /** Frozen complete-bundle digest captured in durable Run evidence. */
  bundleHash: string;
}

interface PreparedRunInput extends RunInput {
  outputSchemaPath?: string;
  outputLastMessagePath?: string;
  /** Harmless, invocation-owned read root used by the no-model sandbox proof. */
  nativeIsolationReadRoot?: string;
  /** Invocation-owned root containing only verified frozen Skill copies. */
  nativeSkillReadRoot?: string;
  nativeSkillLoader?: SkillLoader;
  /** Authentication cache selected by a no-completion status probe. */
  codexCredentialStore?: "file" | "keyring";
  /** Transport-only `-c` overrides read from the user's ambient Codex config. */
  codexTransportArgs?: readonly string[];
}

export class UnsupportedImageInputError extends Error {
  constructor(readonly provider: ProviderId) {
    super(`provider ${provider} does not support image inputs`);
    this.name = "UnsupportedImageInputError";
  }
}

export type ProviderExecutionPermission = "read-only" | "write" | "full";

export interface ProviderExecution {
  permission: ProviderExecutionPermission;
  executionMode?: CodexExecutionMode;
  /** Validated, canonical working directory for the provider process. */
  workdir?: string;
  /** Complete-catalog or pinned Skill identifiers visible to the provider. */
  skills: string[];
  /** Every discovered Skill is available; select only those relevant to the request. */
  skillMode?: "all";
  /** Allow evidence-gathering commands, configured Skills, and native web research together. */
  research?: boolean;
  /** Explicitly allow the provider's native read-only web research tools. */
  webSearch?: boolean;
}

/** Keep skill references identifier-only before interpolating them into prompts. */
export function normalizeProviderSkills(skills: readonly unknown[]): string[] {
  const seen = new Set<string>();
  return skills
    .filter((skill): skill is string => typeof skill === "string")
    .map((skill) => skill.trim())
    .filter((skill) => /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/.test(skill))
    .filter((skill) => {
      if (seen.has(skill)) return false;
      seen.add(skill);
      return true;
    });
}

export function providerSkillReference(
  id: ProviderId,
  skill: string,
): string | undefined {
  const normalized = normalizeProviderSkills([skill])[0];
  if (!normalized) return undefined;
  if (id === "claude" || id === "agy") return `/${normalized}`;
  if (id === "codex") return `$${normalized}`;
  if (id === "trae-cli") return normalized;
  return undefined;
}

function normalizeProviderPermission(permission: unknown): ProviderExecutionPermission {
  if (permission === "write" || permission === "full") return permission;
  return "read-only";
}

function sandboxForPermission(
  permission: ProviderExecutionPermission | undefined,
): "read-only" | "workspace-write" | "danger-full-access" {
  if (permission === "write") return "workspace-write";
  if (permission === "full") return "danger-full-access";
  return "read-only";
}

// Matches Core's bounded all-Skill execution evidence. The native permission
// profile below also enforces a platform-specific encoded argv ceiling.
const MAX_PROVIDER_SKILL_INPUTS = 2_000;
const MAX_CODEX_NATIVE_PERMISSION_CONFIG_CHARS = process.platform === "win32"
  ? 20_000
  : 128_000;

interface StagedProviderSkillInputs {
  inputs: ProviderSkillInput[];
  readRoot?: string;
  cleanup: () => void | Promise<void>;
  verify?: () => Promise<void>;
  verifyBeforeSpawn?: () => void;
  loader?: SkillLoader;
}

interface ProviderSkillSession {
  resources: Map<string, Promise<StagedProviderSkillInputs>>;
  controller: AbortController;
}
const providerSkillSession = new AsyncLocalStorage<ProviderSkillSession>();

/** One logical Chat/Task Run, including preflight and every internal completion. */
export async function withProviderSkillSession<T>(run: () => Promise<T>): Promise<T> {
  const session: ProviderSkillSession = { resources: new Map(), controller: new AbortController() };
  return providerSkillSession.run(session, async () => {
    try { return await run(); }
    finally {
      session.controller.abort(new Error("provider Skill run ended"));
      const resources = await Promise.allSettled(session.resources.values());
      for (const resource of resources) {
        if (resource.status === "fulfilled") {
          try { await resource.value.cleanup(); }
          catch { log.warn("Provider Skill session cleanup failed"); }
        }
      }
    }
  });
}

async function prepareProviderSkillInputs(
  inputs: readonly ProviderSkillInput[],
  lazy: boolean,
  signal?: AbortSignal,
): Promise<StagedProviderSkillInputs> {
  const session = providerSkillSession.getStore();
  if (!session || inputs.length === 0) return stageProviderSkillInputs(inputs, signal);
  session.controller.signal.throwIfAborted();
  const combinedSignal = signal ? AbortSignal.any([signal, session.controller.signal]) : session.controller.signal;
  combinedSignal.throwIfAborted();
  const key = JSON.stringify([lazy, inputs]);
  let resource = session.resources.get(key);
  if (!resource) {
    resource = lazy ? stageLazyProviderSkillInputs(inputs, combinedSignal) : stageProviderSkillInputs(inputs, combinedSignal);
    session.resources.set(key, resource);
  }
  const staged = await resource;
  combinedSignal.throwIfAborted();
  if (staged.verify) await staged.verify();
  return { ...staged, cleanup: () => {} };
}

async function stageLazyProviderSkillInputs(
  inputs: readonly ProviderSkillInput[],
  signal: AbortSignal,
): Promise<StagedProviderSkillInputs> {
  const root = stageCodexNativeTemporaryDirectory("homeagent-codex-skills-");
  const rootIdentity = lstatSync(root);
  const worker = new SkillBundleWorker(inputs.length);
  const proofs = new Map<string, FileIdentity[]>();
  let rootProof = fileIdentity(root, rootIdentity);
  const staged: ProviderSkillInput[] = [];
  let loader: SkillLoader | undefined;
  let loaderRoot: string | undefined;
  const cleanup = async () => {
    signal.removeEventListener("abort", stop);
    try {
      if (loader) await loader.close();
      else if (loaderRoot) await rm(loaderRoot, { recursive: true, force: true });
    } finally {
      await worker.close();
      await rm(root, { recursive: true, force: true });
    }
  };
  const stop = () => { void loader?.close().catch(() => { log.warn("Skill loader cleanup failed"); }); };
  try {
    loaderRoot = stageCodexNativeTemporaryDirectory("homeagent-skill-loader-");
    await mkdir(join(loaderRoot, "requests"), { mode: 0o700 });
    await mkdir(join(loaderRoot, "responses"), { mode: 0o700 });
    signal.throwIfAborted();
    loader = createSkillLoader(loaderRoot, inputs.map(input => input.name), async (index, loaderSignal) => {
      const input = inputs[index]!;
      const loadSignal = AbortSignal.any([signal, loaderSignal]);
      loadSignal.throwIfAborted();
      const pendingRoot = stageCodexNativeTemporaryDirectory("homeagent-codex-skills-");
      try {
        const pendingDirectory = join(pendingRoot, "skill");
        const captured = await stageProviderSkillBundle(input, pendingDirectory, worker, loadSignal);
        loadSignal.throwIfAborted();
        const directory = join(root, `skill-${String(index).padStart(4, "0")}`);
        // Publish directory and manifest in one JS turn so concurrent model
        // launch validation cannot observe a half-published bundle.
        renameSync(pendingDirectory, directory);
        const skillFile = join(directory, "SKILL.md");
        staged.push({ ...input, directory, skillFile });
        proofs.set(skillFile, captured.proof.map(item => {
          const path = join(directory, relative(pendingDirectory, item.path));
          return item.path === pendingDirectory ? fileIdentity(path) : { ...item, path };
        }));
        // Publishing a child changes timestamps, not the root we originally
        // created. Never accept a replacement root while refreshing the proof.
        rootProof = { ...fileIdentity(root), dev: rootIdentity.dev, ino: rootIdentity.ino, mode: rootIdentity.mode };
        worker.remember(staged.at(-1)!, proofs.get(skillFile)!);
        return skillFile;
      } finally { await rm(pendingRoot, { recursive: true, force: true }); }
    });
    signal.addEventListener("abort", stop, { once: true });
    const verifyBeforeSpawn = () => {
      signal.throwIfAborted();
      loader!.signal.throwIfAborted();
      loader!.verify();
      if (!fileIdentitiesMatch([rootProof]) || !samePath(realpathSync(root), root)
        || [...proofs.values()].some(proof => !fileIdentitiesMatch(proof))) {
        throw new Error("staged Skill bundle failed verification");
      }
    };
    const verify = async () => {
      for (const input of staged) {
        const result = await worker.run("verify", input, undefined, signal);
        proofs.set(input.skillFile, result.proof);
      }
      verifyBeforeSpawn();
    };
    return { inputs: staged, readRoot: root, loader, verify, verifyBeforeSpawn, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

async function stageProviderSkillBundle(
  input: ProviderSkillInput,
  directory: string,
  worker: SkillBundleWorker,
  signal?: AbortSignal,
): Promise<{ input: ProviderSkillInput; proof: FileIdentity[] }> {
  const captured = await worker.run("stage", input, directory, signal);
  const skillFile = join(directory, "SKILL.md");
  return { input: { ...input, directory: realpathSync(directory), skillFile: realpathSync(skillFile) }, proof: captured.proof };
}

async function stageProviderSkillInputs(
  inputs: readonly ProviderSkillInput[],
  signal?: AbortSignal,
): Promise<StagedProviderSkillInputs> {
  if (signal?.aborted) {
    throw signal.reason ?? new Error("provider Skill staging cancelled");
  }
  if (inputs.length === 0) return { inputs: [], cleanup: () => {} };
  const stageRoot = stageCodexNativeTemporaryDirectory("homeagent-codex-skills-");
  const rootIdentity = lstatSync(stageRoot);
  const worker = new SkillBundleWorker(inputs.length);
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    try {
      await worker.close();
      await rm(stageRoot, { recursive: true, force: true });
    } catch {
      log.warn("Codex staged Skill cleanup failed");
    }
  };
  try {
    const staged: ProviderSkillInput[] = [];
    const proofs = new Map<string, FileIdentity[]>();
    for (const [index, input] of inputs.entries()) {
      if (signal?.aborted) {
        throw signal.reason ?? new Error("provider Skill staging cancelled");
      }
      const directory = join(stageRoot, `skill-${String(index).padStart(4, "0")}`);
      const captured = await stageProviderSkillBundle(input, directory, worker, signal);
      staged.push(captured.input);
      proofs.set(captured.input.skillFile, captured.proof);
      worker.remember(captured.input, captured.proof);
    }
    const rootProof = { ...fileIdentity(stageRoot), dev: rootIdentity.dev, ino: rootIdentity.ino, mode: rootIdentity.mode };
    const verifyBeforeSpawn = () => {
      if (!fileIdentitiesMatch([rootProof]) || !samePath(realpathSync(stageRoot), stageRoot)
        || [...proofs.values()].some(proof => !fileIdentitiesMatch(proof))) {
        throw new Error("staged Skill bundle failed verification");
      }
    };
    const verify = async () => {
      for (const input of staged) {
        const result = await worker.run("verify", input, undefined, signal);
        proofs.set(input.skillFile, result.proof);
      }
      verifyBeforeSpawn();
    };
    return { inputs: staged, readRoot: stageRoot, cleanup, verify, verifyBeforeSpawn };
  } catch (error) {
    await cleanup();
    if (signal?.aborted) throw signal.reason ?? error;
    if (error instanceof ProviderPreparationError) throw error;
    throw new Error("provider Skill input changed after frozen validation");
  }
}

function comparablePath(path: string): string {
  const absolute = resolve(path);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

function samePath(left: string, right: string): boolean {
  return comparablePath(left) === comparablePath(right);
}

function pathIsWithinOrEqual(path: string, root: string): boolean {
  const fromRoot = relative(root, path);
  return fromRoot === ""
    || (fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot));
}

function canonicalProtectedDataRoot(protectedDataRoot?: string): string {
  try {
    const configuredDataRoot = protectedDataRoot ?? config().dataDir;
    const metadata = lstatSync(configuredDataRoot);
    const canonical = realpathSync(configuredDataRoot);
    if (
      metadata.isSymbolicLink()
      || !metadata.isDirectory()
      || !samePath(canonical, configuredDataRoot)
    ) {
      throw new Error("changed");
    }
    return canonical;
  } catch {
    throw new Error("provider codex native session isolation is unavailable");
  }
}

function normalizeProviderSkillInputs(inputs: readonly unknown[] | undefined): ProviderSkillInput[] {
  if (!inputs) return [];
  if (inputs.length > MAX_PROVIDER_SKILL_INPUTS) {
    throw new Error("provider Skill inputs exceed the supported limit");
  }
  return inputs.map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("provider Skill input is invalid");
    }
    const candidate = value as Partial<ProviderSkillInput>;
    const name = normalizeProviderSkills([candidate.name])[0];
    if (
      !name
      || name !== candidate.name
      || typeof candidate.directory !== "string"
      || typeof candidate.skillFile !== "string"
      || typeof candidate.bundleHash !== "string"
      || !/^[a-f0-9]{64}$/u.test(candidate.bundleHash)
    ) {
      throw new Error("provider Skill input is invalid");
    }
    let directory: string;
    let skillFile: string;
    try {
      directory = realpathSync(candidate.directory);
      skillFile = realpathSync(candidate.skillFile);
      const directoryMetadata = lstatSync(candidate.directory);
      const fileMetadata = lstatSync(candidate.skillFile);
      if (
        directoryMetadata.isSymbolicLink()
        || !directoryMetadata.isDirectory()
        || fileMetadata.isSymbolicLink()
        || !fileMetadata.isFile()
        || !samePath(dirname(skillFile), directory)
        || basename(skillFile) !== "SKILL.md"
      ) {
        throw new Error("invalid");
      }
    } catch {
      throw new Error("provider Skill input is unavailable");
    }
    return { name, directory, skillFile, bundleHash: candidate.bundleHash,
      ...(typeof candidate.description === "string" ? { description: candidate.description.slice(0, 500) } : {}) };
  });
}

function codexUntrustedProjectOverride(workdir: string | undefined): string {
  const absoluteWorkdir = resolve(workdir ?? process.cwd());
  // Codex's `-c` parser splits dotted paths before TOML key decoding. Supplying
  // the complete inline table keeps dots in Windows/user/repository paths inside
  // the quoted key instead of accidentally creating nested config keys.
  return `projects={${JSON.stringify(absoluteWorkdir)}={trust_level="untrusted"}}`;
}

const CODEX_NATIVE_PERMISSION_PROFILE = "homeagent_topic";

function isCodexTopicCall(input: Pick<
  RunInput,
  "nativeSession" | "nativeSessionIsolation" | "nativeTopic"
>): boolean {
  return input.nativeSession !== undefined || input.nativeTopic === true || input.nativeSessionIsolation === true;
}

/** Full access keeps path integrity, not filesystem isolation. Never create proof sentinels here. */
export function validateCodexFullAccessWorkdir(input: Pick<RunInput, "execution" | "workdir" | "protectedDataRoot">): string {
  const path = input.execution?.workdir ?? input.workdir;
  try {
    if (!path || !isAbsolute(path) || (input.workdir && !samePath(input.workdir, path))) throw new Error("invalid");
    const meta = lstatSync(path);
    if (!meta.isDirectory() || meta.isSymbolicLink() || !samePath(realpathSync(path), path)) throw new Error("invalid");
    for (const root of [providerCodexHome(), canonicalProtectedDataRoot(input.protectedDataRoot)]) {
      if (pathIsWithinOrEqual(path, root) || pathIsWithinOrEqual(root, path)) throw new Error("overlap");
    }
    return path;
  } catch {
    throw new ProviderPreparationError({ stage: "execution-policy", reason: "execution-mode-invalid" });
  }
}

function codexSkillIsolationOverrides(): string[] {
  return [
    // Do not search parent repositories for `.codex` configuration or Skills.
    "-c",
    "project_root_markers=[]",
    // Codex Skill discovery is broader than HomeAgent's frozen catalog. Keep
    // it entirely out of the prompt and supply exact bundle paths ourselves.
    "-c",
    "skills={include_instructions=false,bundled={enabled=false},config=[]}",
  ];
}

function codexNativeIsolationOverrides(
  execution: ProviderExecution | undefined,
  workdir: string | undefined,
  skillInputs: readonly ProviderSkillInput[],
  probeReadRoot?: string,
  protectedDataRoot?: string,
  staging: { readRoot?: string; validateOnly?: boolean; loader?: SkillLoader } = {},
): string[] {
  if (!execution || execution.permission === "full") {
    throw new Error("provider codex native session isolation is unavailable");
  }
  const configuredWorkdir = execution.workdir ?? workdir;
  if (!configuredWorkdir) {
    throw new Error("provider codex native session isolation is unavailable");
  }
  if (
    execution.workdir
    && workdir
    && !samePath(execution.workdir, workdir)
  ) {
    throw new Error("provider codex native session isolation is unavailable");
  }
  let frozenWorkdir: string;
  try {
    if (!isAbsolute(configuredWorkdir)) throw new Error("relative");
    const metadata = lstatSync(configuredWorkdir);
    frozenWorkdir = realpathSync(configuredWorkdir);
    if (
      metadata.isSymbolicLink()
      || !metadata.isDirectory()
      || !samePath(frozenWorkdir, configuredWorkdir)
    ) {
      throw new Error("changed");
    }
  } catch {
    throw new Error("provider codex native session isolation is unavailable");
  }
  const codexHome = providerCodexHome();
  const dataRoot = canonicalProtectedDataRoot(protectedDataRoot);
  if (pathIsWithinOrEqual(frozenWorkdir, codexHome)) {
    throw new Error("provider codex native session isolation is unavailable");
  }
  if (
    pathIsWithinOrEqual(frozenWorkdir, dataRoot)
    || pathIsWithinOrEqual(dataRoot, frozenWorkdir)
  ) {
    throw new Error("provider codex native session isolation is unavailable");
  }
  const filesystem = new Map<string, "read" | "write" | "deny">([
    [":root", "deny"],
    [":minimal", "read"],
    [codexHome, "deny"],
    [frozenWorkdir, execution.permission === "write" ? "write" : "read"],
  ]);
  for (const skill of skillInputs) {
    if (samePath(skill.directory, codexHome)) {
      throw new Error("provider codex native session isolation is unavailable");
    }
    if (pathIsWithinOrEqual(dataRoot, skill.directory)) {
      // A Skill allow-entry must never cover HomeAgent's protected data root.
      throw new Error("provider codex native session isolation is unavailable");
    }
    if (
      pathIsWithinOrEqual(skill.directory, frozenWorkdir)
      || pathIsWithinOrEqual(frozenWorkdir, skill.directory)
    ) {
      // Even a read-only Workdir would expose the mutable live Skill bundle
      // beside its frozen staged copy, so every native turn rejects overlap.
      throw new Error("provider codex native session isolation is unavailable");
    }
    if (!staging.readRoot) filesystem.set(skill.directory, "read");
  }
  if (staging.readRoot) {
    // One invocation-owned root contains exactly the verified bundles. Granting
    // it keeps Windows argv bounded without granting a live Skill directory.
    const root = staging.readRoot;
    const metadata = lstatSync(root);
    const expectedDirectories = new Set(skillInputs.map(skill => basename(skill.directory)));
    const children = readdirSync(root, { withFileTypes: true });
    if (metadata.isSymbolicLink() || !metadata.isDirectory() || !samePath(realpathSync(root), root)
      || !samePath(dirname(root), realpathSync(tmpdir()))
      || !basename(root).startsWith("homeagent-codex-skills-")
      || skillInputs.some(skill => !samePath(dirname(skill.directory), root))
      || expectedDirectories.size !== skillInputs.length || children.length !== skillInputs.length
      || children.some(child => !child.isDirectory() || child.isSymbolicLink()
        || !expectedDirectories.has(child.name)
        || !samePath(realpathSync(join(root, child.name)), join(root, child.name)))
      || pathIsWithinOrEqual(root, codexHome) || pathIsWithinOrEqual(codexHome, root)
      || pathIsWithinOrEqual(root, dataRoot) || pathIsWithinOrEqual(dataRoot, root)
      || pathIsWithinOrEqual(root, frozenWorkdir) || pathIsWithinOrEqual(frozenWorkdir, root)) {
      throw new Error(CODEX_NATIVE_SESSION_PREFLIGHT_ERROR);
    }
    filesystem.set(root, "read");
  }
  if (probeReadRoot) {
    let canonicalProbeRoot: string;
    try {
      const metadata = lstatSync(probeReadRoot);
      canonicalProbeRoot = realpathSync(probeReadRoot);
      if (
        metadata.isSymbolicLink()
        || !metadata.isDirectory()
        || !samePath(canonicalProbeRoot, probeReadRoot)
        || pathIsWithinOrEqual(canonicalProbeRoot, codexHome)
        || pathIsWithinOrEqual(canonicalProbeRoot, frozenWorkdir)
        || pathIsWithinOrEqual(frozenWorkdir, canonicalProbeRoot)
        || pathIsWithinOrEqual(canonicalProbeRoot, dataRoot)
        || pathIsWithinOrEqual(dataRoot, canonicalProbeRoot)
      ) {
        throw new Error("invalid");
      }
    } catch {
      throw new Error("provider codex native session isolation is unavailable");
    }
    filesystem.set(canonicalProbeRoot, "read");
  }
  if (staging.loader) {
    const loader = staging.loader;
    loader.verify();
    if (!samePath(dirname(loader.root), realpathSync(tmpdir()))
      || !basename(loader.root).startsWith("homeagent-skill-loader-")
      || !samePath(loader.requests, join(loader.root, "requests"))
      || [codexHome, dataRoot, frozenWorkdir].some(root =>
        pathIsWithinOrEqual(loader.root, root) || pathIsWithinOrEqual(root, loader.root))) {
      throw new Error(CODEX_NATIVE_SESSION_PREFLIGHT_ERROR);
    }
    filesystem.set(loader.root, "read");
    // Only the empty request markers are writable. Bundles and responses remain read-only.
    filesystem.set(loader.requests, "write");
  }
  const filesystemToml = [...filesystem]
    .map(([path, access]) => `${JSON.stringify(path)}="${access}"`)
    .join(",");
  const permissionOverride =
    `permissions={${CODEX_NATIVE_PERMISSION_PROFILE}={filesystem={${filesystemToml}},network={enabled=false}}}`;
  if (!staging.validateOnly && permissionOverride.length > MAX_CODEX_NATIVE_PERMISSION_CONFIG_CHARS) {
    throw new Error("provider codex native session isolation is unavailable");
  }
  return [
    "-c",
    `default_permissions="${CODEX_NATIVE_PERMISSION_PROFILE}"`,
    "-c",
    permissionOverride,
  ];
}

const PROVIDER_ENVIRONMENT_KEYS = process.platform === "win32"
  ? [
      "PATH",
      "PATHEXT",
      "COMSPEC",
      "SYSTEMROOT",
      "WINDIR",
      "SYSTEMDRIVE",
      "USERNAME",
      "USERDOMAIN",
      "USERPROFILE",
      "HOMEDRIVE",
      "HOMEPATH",
      "HOME",
      "PROGRAMFILES",
      "PROGRAMFILES(X86)",
      "PROGRAMW6432",
      "PROGRAMDATA",
      "LOCALAPPDATA",
      "APPDATA",
      "TEMP",
      "TMP",
      "TMPDIR",
      "POWERSHELL",
      "PWSH",
      "SSL_CERT_FILE",
      "SSL_CERT_DIR",
    ]
  : [
      "PATH",
      "HOME",
      "SHELL",
      "USER",
      "LOGNAME",
      "TMPDIR",
      "TEMP",
      "TMP",
      "LANG",
      "LC_ALL",
      "LC_CTYPE",
      "XDG_RUNTIME_DIR",
      "DBUS_SESSION_BUS_ADDRESS",
      "XDG_CONFIG_HOME",
      "XDG_DATA_HOME",
      "XDG_CACHE_HOME",
      "XDG_STATE_HOME",
      "SSL_CERT_FILE",
      "SSL_CERT_DIR",
    ];

const CODEX_TOOL_ENVIRONMENT_KEYS = process.platform === "win32"
  ? [
      "PATH",
      "PATHEXT",
      "COMSPEC",
      "SYSTEMROOT",
      "WINDIR",
      "SYSTEMDRIVE",
      "USERNAME",
      "USERDOMAIN",
      "USERPROFILE",
      "HOMEDRIVE",
      "HOMEPATH",
      "HOME",
      "PROGRAMFILES",
      "PROGRAMFILES(X86)",
      "PROGRAMW6432",
      "PROGRAMDATA",
      "LOCALAPPDATA",
      "APPDATA",
      "TEMP",
      "TMP",
      "TMPDIR",
    ]
  : [
      "PATH",
      "HOME",
      "SHELL",
      "USER",
      "LOGNAME",
      "TMPDIR",
      "TEMP",
      "TMP",
      "LANG",
      "LC_ALL",
      "LC_CTYPE",
    ];

/**
 * Provider CLIs need their normal user/profile directories for managed OAuth,
 * but must not inherit HomeAgent/Codex Desktop context or ambient API secrets.
 */
export function providerChildEnvironment(
  source: NodeJS.ProcessEnv = process.env,
  larkProfile?: string,
  extraEnv?: Record<string, string>,
): Record<string, string> {
  const normalized = new Map<string, string>();
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) normalized.set(key.toUpperCase(), value);
  }
  const environment: Record<string, string> = { NO_COLOR: "1" };
  for (const key of PROVIDER_ENVIRONMENT_KEYS) {
    const value = normalized.get(key);
    if (value !== undefined) environment[key] = value;
  }
  // Never reuse an ambient Codex Desktop/terminal home. A dedicated persistent
  // home keeps HomeAgent's OAuth account metadata and native rollouts separate;
  // the setup flow, probes, and real calls all pass through this same function.
  environment.CODEX_HOME = providerCodexHome(source);
  const configuredClaudeHome = brandedEnv(source, "CLAUDE_CONFIG_DIR")?.trim();
  if (configuredClaudeHome) environment.CLAUDE_CONFIG_DIR = resolve(configuredClaudeHome);
  const profile = normalizeFeishuAppId(larkProfile);
  // Explicitly override ambient profile selection, including for launchers that
  // repopulate omitted environment values. Empty allows CLI default discovery
  // only when HomeAgent has not selected an app yet.
  environment.LARKSUITE_CLI_PROFILE = profile ?? "";
  if (extraEnv) {
    const reserved = new Set(Object.keys(environment).map(key => key.toUpperCase()));
    for (const [key, value] of Object.entries(extraEnv)) {
      if (!reserved.has(key.toUpperCase())) environment[key] = value;
    }
  }
  return environment;
}

/** Resolve the single Codex state root shared by discovery, setup, probes, and runs. */
export function providerCodexHome(source: NodeJS.ProcessEnv = process.env): string {
  const configuredCodexHome = brandedEnv(source, "CODEX_HOME")?.trim();
  const configuredDataDir = brandedEnv(source, "DATA_DIR")?.trim();
  return resolve(
    configuredCodexHome
      || join(
        configuredDataDir ? resolve(configuredDataDir) : config().dataDir,
        "provider-state",
        "codex",
      ),
  );
}

/**
 * Create the dedicated Codex state root without traversing a symlink/junction.
 * Codex refuses to start when CODEX_HOME is absent, so setup must establish this
 * directory before launching device authentication.
 */
export function ensureProviderCodexHome(source: NodeJS.ProcessEnv = process.env): string {
  const target = providerCodexHome(source);
  const missing: string[] = [];
  let cursor = target;

  try {
    while (true) {
      try {
        const metadata = lstatSync(cursor);
        const canonical = realpathSync(cursor);
        if (
          metadata.isSymbolicLink()
          || !metadata.isDirectory()
          || !samePath(canonical, cursor)
        ) {
          throw new Error("invalid Provider state directory");
        }
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        const parent = dirname(cursor);
        if (samePath(parent, cursor)) throw error;
        missing.push(cursor);
        cursor = parent;
      }
    }

    for (const directory of missing.reverse()) {
      const parentMetadata = lstatSync(cursor);
      const canonicalParent = realpathSync(cursor);
      if (
        parentMetadata.isSymbolicLink()
        || !parentMetadata.isDirectory()
        || !samePath(canonicalParent, cursor)
        || !samePath(dirname(directory), cursor)
      ) {
        throw new Error("invalid Provider state parent");
      }
      mkdirSync(directory, { recursive: false, mode: 0o700 });
      const createdMetadata = lstatSync(directory);
      const canonicalCreated = realpathSync(directory);
      if (
        createdMetadata.isSymbolicLink()
        || !createdMetadata.isDirectory()
        || !samePath(canonicalCreated, directory)
      ) {
        throw new Error("invalid Provider state directory");
      }
      cursor = directory;
    }

    chmodSync(target, 0o700);
    const finalMetadata = lstatSync(target);
    const canonicalTarget = realpathSync(target);
    if (
      finalMetadata.isSymbolicLink()
      || !finalMetadata.isDirectory()
      || !samePath(canonicalTarget, target)
    ) {
      throw new Error("invalid Provider state directory");
    }
    return canonicalTarget;
  } catch {
    throw new Error("provider codex state directory is unavailable");
  }
}

const MAX_CODEX_AUTH_CACHE_BYTES = 1024 * 1024;

/**
 * Seed the isolated Provider home with the authenticated console CLI identity.
 * Only auth.json crosses the boundary: ambient config, rules, plugins, Skills,
 * rollouts, and sessions remain outside HomeAgent's execution environment.
 */
export function prepareProviderCodexHome(
  source: NodeJS.ProcessEnv = process.env,
  userHome = homedir(),
): string {
  const targetHome = ensureProviderCodexHome(source);
  const targetAuth = join(targetHome, "auth.json");
  const ambientHome = resolve(source.CODEX_HOME?.trim() || join(userHome, ".codex"));
  const ambientAuth = join(ambientHome, "auth.json");
  if (samePath(ambientAuth, targetAuth)) return targetHome;

  if (existsSync(targetAuth)) {
    try {
      const metadata = lstatSync(targetAuth);
      if (
        metadata.isSymbolicLink()
        || !metadata.isFile()
        || !samePath(realpathSync(targetAuth), targetAuth)
      ) {
        throw new Error("invalid Provider authentication cache");
      }
      chmodSync(targetAuth, 0o600);
    } catch {
      throw new Error("provider codex authentication cache is unavailable");
    }
    // A console re-login rotates the ambient tokens and revokes the previous
    // refresh token, which would otherwise leave this cache authenticating as a
    // revoked identity indefinitely. Adopt the ambient credential only when it
    // is strictly newer, so a cache this side refreshed is never rolled back.
    try {
      if (codexAuthRefreshedAt(ambientAuth) > codexAuthRefreshedAt(targetAuth)) {
        importCodexAuthCache(targetHome, targetAuth, ambientAuth, true);
      }
    } catch {
      // A stale cache still authenticates until its access token expires;
      // refresh failures must not break an otherwise usable provider home.
    }
    return targetHome;
  }

  importCodexAuthCache(targetHome, targetAuth, ambientAuth, false);
  return targetHome;
}

/**
 * Read the credential rotation timestamp used to order two caches. Returns 0
 * when the file is missing, unreadable, or lacks a usable `last_refresh`, so an
 * unparseable ambient file can never appear newer than a working cache.
 */
function codexAuthRefreshedAt(path: string): number {
  try {
    const metadata = lstatSync(path);
    if (
      metadata.isSymbolicLink()
      || !metadata.isFile()
      || metadata.size <= 0
      || metadata.size > MAX_CODEX_AUTH_CACHE_BYTES
    ) {
      return 0;
    }
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { last_refresh?: unknown };
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return 0;
    const stamp = Date.parse(String(parsed.last_refresh ?? ""));
    return Number.isFinite(stamp) ? stamp : 0;
  } catch {
    return 0;
  }
}

/**
 * Copy the ambient credential into the isolated home via a same-directory
 * temporary file, fsync, and atomic rename/link. Only auth.json crosses the
 * boundary, and provenance is revalidated immediately before the copy.
 */
function importCodexAuthCache(
  targetHome: string,
  targetAuth: string,
  ambientAuth: string,
  replaceExisting: boolean,
): void {
  let contents: Buffer;
  try {
    const metadata = lstatSync(ambientAuth);
    if (
      metadata.isSymbolicLink()
      || !metadata.isFile()
      || metadata.size <= 0
      || metadata.size > MAX_CODEX_AUTH_CACHE_BYTES
      || !samePath(realpathSync(ambientAuth), ambientAuth)
    ) {
      return;
    }
    contents = readFileSync(ambientAuth);
    const parsed = JSON.parse(contents.toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
  } catch {
    return;
  }

  const temporaryAuth = join(
    targetHome,
    `.auth.json.${process.pid}.${randomUUID()}.tmp`,
  );
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporaryAuth, "wx", 0o600);
    writeFileSync(descriptor, contents);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    if (replaceExisting) {
      // Rename replaces the stale cache atomically; readers observe either the
      // previous or the refreshed credential, never a partial file.
      renameSync(temporaryAuth, targetAuth);
    } else {
      // Creating the final hard link is atomic and refuses to replace a cache
      // established concurrently by an explicit HomeAgent login.
      linkSync(temporaryAuth, targetAuth);
    }
    chmodSync(targetAuth, 0o600);
  } catch {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // Best-effort cleanup preserves the original import failure.
      }
    }
  } finally {
    try {
      unlinkSync(temporaryAuth);
    } catch {
      // The temporary file may not have been created or may already be gone.
    }
  }
}

const CODEX_DISABLED_AMBIENT_FEATURES = [
  "hooks",
  "apps",
  "goals",
  "multi_agent",
  "plugins",
  "remote_plugin",
  "memories",
] as const;

const CODEX_NATIVE_DISABLED_AMBIENT_FEATURES = [
  "browser_use",
  "browser_use_external",
  "computer_use",
  "image_generation",
  "in_app_browser",
  "skill_mcp_dependency_install",
  "skill_search",
  "tool_suggest",
  "view_image",
  "workspace_dependencies",
] as const;

export interface DetectedProvider {
  id: ProviderId;
  name: string;
  bin: string;
  available: boolean;
  /** Legacy isolation result. Undefined means isolation has not been requested, never full-access readiness. */
  nativeSessions?: boolean;
  /** Version and fork command support only; not a Workdir/Skill/MCP or model-call proof. */
  nativeSessionCommands?: boolean;
  /** Safe, bounded reason native conversations are unavailable when recovery is known. */
  nativeSessionIssue?: NativeSessionIssue;
  /** version string when available; else a short reason it is not */
  detail: string;
}

/**
 * The fixed set of known local agent CLIs (per product decision). Invocation
 * modes are verified against the installed CLIs:
 *   - claude   : `claude -p "<prompt>" [--model m] [--append-system-prompt s]`
 *   - agy      : `agy --input-format stream-json --output-format stream-json [--model m]`
 *   - trae-cli : `trae-cli exec "<prompt>" [-m model]`
 *   - codex    : `codex exec "<prompt>" [-m model]` (Codex CLI non-interactive)
 */
const KNOWN: CliSpec[] = [
  {
    id: "claude",
    name: "Claude Code",
    bin: "claude",
    envBin: "CLAUDE_BIN",
    versionArgs: ["--version"],
    models: [...CURATED_CLI_MODELS.claude],
    buildRun: ({ prompt, system, model, execution, onProgress }) => {
      // Safe mode preserves OAuth/keychain authentication while disabling
      // ambient CLAUDE.md, hooks, plugins, MCP servers and custom commands.
      // Explicitly pinned native Skills need Claude's Skill discovery, so those
      // authorized task calls rely on the frozen tool grant plus strict MCP.
      // Claude native sessions are rejected before this builder: its current
      // CLI cannot combine OAuth/keychain auth, frozen Skills and safe mode.
      const args = ["-p"];
      if (!execution || execution.webSearch || execution.skills.length === 0) {
        args.push("--safe-mode");
      }
      args.push("--no-session-persistence");
      args.push(
        "--strict-mcp-config",
        "--output-format",
        onProgress ? "stream-json" : "json",
      );
      if (onProgress) args.push("--verbose");
      if (!execution) {
        // --allowedTools only changes approval; --tools "" actually removes
        // every built-in tool from the ordinary completion process.
        args.push("--tools", "");
      } else if (execution.permission === "read-only") {
        const tools = execution.research
          ? "Read,Glob,Grep,Bash,WebSearch,WebFetch"
          : execution.webSearch
            ? "WebSearch,WebFetch"
            : "Read,Glob,Grep";
        args.push(
          "--tools",
          tools,
          "--permission-mode",
          "dontAsk",
        );
      } else if (execution.permission === "write") {
        const tools = execution.research
          ? "Read,Glob,Grep,Edit,Write,NotebookEdit,Bash,WebSearch,WebFetch"
          : execution.webSearch
            ? "Read,Glob,Grep,Edit,Write,NotebookEdit,WebSearch,WebFetch"
            : "Read,Glob,Grep,Edit,Write,NotebookEdit";
        args.push(
          "--tools",
          tools,
          "--permission-mode",
          "acceptEdits",
        );
      } else {
        args.push("--tools", "default", "--dangerously-skip-permissions");
      }
      if (model) args.push("--model", model);
      const trimmedSystem = system?.trim();
      if (
        system
        && trimmedSystem
        && !prompt.startsWith(`${trimmedSystem}\n\n`)
        && prompt.trim() !== trimmedSystem
      ) {
        args.push("--append-system-prompt", system);
      }
      return args;
    },
  },
  {
    id: "codex",
    name: "Codex",
    bin: "codex",
    envBin: "CODEX_BIN",
    versionArgs: ["--version"],
    models: [...CURATED_CLI_MODELS.codex],
    buildRun: ({
      model,
      reasoningEffort,
      images,
      execution,
      skillInputs,
      workdir,
      protectedDataRoot,
      nativeSession,
      nativeSessionIsolation,
      nativeTopic,
      nativeIsolationReadRoot,
      nativeSkillReadRoot,
      nativeSkillLoader,
      codexCredentialStore,
      codexTransportArgs,
      outputSchemaPath,
      outputLastMessagePath,
      larkProfile,
    }) => {
      // Runtime overrides plus the exec isolation flags keep ambient
      // configuration out of the call. Only an explicit Codex topic
      // conversation request may persist Provider state.
      const args: string[] = [
        "-c",
        'approval_policy="never"',
        // Headless Codex rebuilds its approval policy when an ambient
        // auto-reviewer is active, which can silently widen an explicit
        // sandbox. Pin human review so `never` remains fail-closed.
        "-c",
        'approvals_reviewer="user"',
        // Use either the isolated file copy or the verified Codex OS keyring.
        // Ambient configuration and other CODEX_HOME state remain isolated.
        "-c",
        `cli_auth_credentials_store="${codexCredentialStore ?? "file"}"`,
        // Keep subprocesses launched by Codex on a small, explicit environment.
        // `include_only` is applied after managed config `set` values and thus
        // also prevents a broader machine policy from injecting secret env vars.
        "-c",
        'shell_environment_policy.inherit="core"',
        "-c",
        "shell_environment_policy.ignore_default_excludes=false",
        "-c",
        `shell_environment_policy.include_only=${JSON.stringify([
          ...CODEX_TOOL_ENVIRONMENT_KEYS, ...(larkProfile ? ["LARKSUITE_CLI_PROFILE"] : []),
        ])}`,
        ...(larkProfile ? [
          "-c", `shell_environment_policy.set.LARKSUITE_CLI_PROFILE=${JSON.stringify(normalizeFeishuAppId(larkProfile))}`,
        ] : []),
        "-c",
        "shell_environment_policy.experimental_use_profile=false",
        "-c",
        "allow_login_shell=false",
        // User config is ignored below. Explicitly mark the exact execution
        // root untrusted as well, so broader System/Enterprise trust entries
        // cannot activate repository-owned `.codex/config.toml` layers.
        "-c",
        codexUntrustedProjectOverride(execution?.workdir ?? workdir),
        // `--ignore-user-config` does not suppress repository AGENTS.md files.
        // Runtime overrides have highest precedence over project configuration.
        "-c",
        "project_doc_max_bytes=0",
        "-c",
        "project_doc_fallback_filenames=[]",
        "-c",
        'developer_instructions=""',
        "-c",
        // Hosted search is independent of sandboxed command networking. Chat
        // and Task calls can research current information without widening it;
        // background completions still receive no web tool.
        `web_search="${execution ? "live" : "disabled"}"`,
      ];
      args.push(...codexSkillIsolationOverrides());
      const policy = resolveCodexExecutionPolicy(execution, isCodexTopicCall({ nativeSession, nativeTopic, nativeSessionIsolation }));
      const nativeIsolation = policy.filesystemProof === "required";
      if (nativeIsolation) {
        args.push(...codexNativeIsolationOverrides(
          execution,
          workdir,
          skillInputs ?? [],
          nativeIsolationReadRoot,
          protectedDataRoot,
          { readRoot: nativeSkillReadRoot, loader: nativeSkillLoader },
        ));
      }
      for (const feature of CODEX_DISABLED_AMBIENT_FEATURES) {
        args.push("--disable", feature);
      }
      for (const feature of CODEX_NATIVE_DISABLED_AMBIENT_FEATURES) {
        args.push("--disable", feature);
      }
      if (reasoningEffort) args.push("-c", `model_reasoning_effort="${reasoningEffort}"`);
      if (codexTransportArgs?.length) args.push(...codexTransportArgs);
      if (execution?.webSearch || execution?.research) args.push("--search");
      // Codex 0.147+ scopes these isolation flags to the `exec` subcommand.
      // Keeping them before `exec` makes the CLI exit during argument parsing.
      args.push("exec");
      if (!nativeSession) args.push("--ephemeral");
      args.push(
        "--strict-config",
        "--ignore-user-config",
        "--ignore-rules",
        "--json",
      );
      // Legacy --sandbox takes precedence over permission profiles. Native
      // topic turns must use the exact root-deny profile built above.
      if (!nativeIsolation) args.push("--sandbox", policy.sandbox);
      args.push("--skip-git-repo-check");
      if (outputSchemaPath) args.push("--output-schema", outputSchemaPath);
      if (outputLastMessagePath) args.push("-o", outputLastMessagePath);
      if (model) args.push("-m", model);
      for (const image of images ?? []) args.push("--image", image.path);
      // Codex's --image accepts multiple values. Terminate option parsing
      // explicitly, then use `-` so multiline prompts travel over stdin rather
      // than through Windows' lossy npm .cmd argument forwarding.
      if (nativeSession?.mode === "fork") args.push("fork", nativeSession.id, "-");
      else args.push("--", "-");
      return args;
    },
  },
  {
    id: "agy",
    name: "Antigravity CLI",
    bin: "agy",
    envBin: "AGY_BIN",
    defaultBinPaths: (source = process.env, userHome = homedir()) => {
      if (process.platform === "win32") {
        const localAppData = source.LOCALAPPDATA?.trim() || join(userHome, "AppData", "Local");
        return [
          join(localAppData, "agy", "bin", "agy.exe"),
          join(userHome, ".local", "bin", "agy.exe"),
        ];
      }
      return [join(userHome, ".local", "bin", "agy")];
    },
    versionArgs: ["--version"],
    models: [...CURATED_CLI_MODELS.agy],
    buildRun: ({ model, execution, outputSchemaPath }) => {
      // Headless stream-json sends the prompt over stdin so message bodies
      // never enter argv and real-time step/tool progress plus usage stay
      // machine-readable across platforms.
      const args = [
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--disable-slash-commands",
      ];
      if (!execution || execution.permission === "read-only") {
        args.push("--mode", "plan", "--sandbox");
      } else if (execution.permission === "write") {
        args.push("--mode", "accept-edits", "--sandbox");
      } else {
        args.push("--dangerously-skip-permissions");
      }
      if (model) args.push("--model", model);
      if (outputSchemaPath) args.push("--json-schema", outputSchemaPath);
      return args;
    },
  },
  {
    id: "trae-cli",
    name: "TRAE CLI",
    bin: "trae-cli",
    envBin: "TRAE_BIN",
    versionArgs: ["--version"],
    models: [...CURATED_CLI_MODELS["trae-cli"]],
    buildRun: ({ prompt, model, execution }) => {
      // Chat/Task execution maps the Agent's permission tier to TRAE's sandbox.
      const sandbox = sandboxForPermission(execution?.permission);
      const args = ["exec", "--sandbox", sandbox, prompt];
      if (model) args.push("-m", model);
      return args;
    },
  },
];

const specById = new Map<ProviderId, CliSpec>(KNOWN.map((s) => [s.id, s]));

/** Every Claude flag required by ordinary isolated execution. */
const CLAUDE_ORDINARY_REQUIRED_FLAGS = [
  "-p",
  "--safe-mode",
  "--no-session-persistence",
  "--strict-mcp-config",
  "--output-format",
  "--tools",
  "--model",
  "--append-system-prompt",
] as const;
const MAX_CLAUDE_AUTH_STATUS_BYTES = 16 * 1024;
const CLAUDE_AUTH_UNAVAILABLE_DETAIL = "Claude 认证不可用";
const CODEX_AUTH_UNAVAILABLE_DETAIL = "HomeAgent 尚未连接当前 Codex 账号";
class CodexAuthenticationUnavailableError extends Error {
  constructor() { super("provider codex authentication is unavailable"); }
}
const CODEX_NATIVE_SESSION_UNAVAILABLE_DETAIL = "Codex 原生会话能力不可用";
const CODEX_WINDOWS_ELEVATED_SANDBOX_REQUIRED =
  "Restricted read-only access requires the elevated Windows sandbox backend";
const MIN_CODEX_NATIVE_SESSION_VERSION = [0, 152, 1] as const;
const MAX_CODEX_MCP_LIST_BYTES = 64 * 1024;
const MAX_CODEX_MCP_PROBE_STDERR_BYTES = 4 * 1024;
const CODEX_WINDOWS_ARG0_WARNING_PATTERNS = [
  /^WARNING: failed to clean up stale arg0 temp dirs: [^\r\n]*\(os error 5\)$/u,
  /^WARNING: proceeding, even though we could not create PATH aliases: [^\r\n]*\(os error 5\) at path "[^"\r\n]+"$/u,
] as const;
const CODEX_LOGIN_STATUS_ARGS = [
  "-c",
  'cli_auth_credentials_store="file"',
  "login",
  "status",
] as const;
const CODEX_KEYRING_LOGIN_STATUS_ARGS = [
  "-c",
  'cli_auth_credentials_store="keyring"',
  "login",
  "status",
] as const;
const codexCredentialStoreByBin = new Map<string, "file" | "keyring">();

async function selectCodexCredentialStore(bin: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  for (const [store, args] of [
    ["file", CODEX_LOGIN_STATUS_ARGS], ["keyring", CODEX_KEYRING_LOGIN_STATUS_ARGS],
  ] as const) {
    try {
      const probe = await runCmd(bin, [...args], timeoutMs, signal);
      if (probe.aborted) throw signal?.reason ?? new Error("provider capability probe cancelled");
      if (!probe.timedOut && probe.code === 0) {
        codexCredentialStoreByBin.set(codexCredentialStoreKey(bin), store);
        return true;
      }
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }
  codexCredentialStoreByBin.delete(codexCredentialStoreKey(bin));
  return false;
}

async function assertCodexFullAccessCapability(bin: string, timeoutMs: number, signal: AbortSignal | undefined, workdir: string): Promise<void> {
  const capability = await codexNativeSessionsCapability(bin, timeoutMs, signal, undefined, workdir);
  if (!capability.available) throw new ProviderPreparationError({ stage: "native-session", reason: capability.issue ?? "native-cli-unavailable" });
  if (!await selectCodexCredentialStore(bin, timeoutMs, signal) && !readLocalCodexTransportConfig().selfContainedAuth) {
    throw new CodexAuthenticationUnavailableError();
  }
}

function codexCredentialStoreKey(bin: string): string {
  return `${bin}\u0000${providerCodexHome()}`;
}

function codexMcpProbeStderrIsSafe(stderr: string): boolean {
  if (stderr.trim().length === 0) return true;
  if (Buffer.byteLength(stderr, "utf8") > MAX_CODEX_MCP_PROBE_STDERR_BYTES) return false;
  const lines = stderr.trim().split(/\r?\n/u);
  return lines.length <= CODEX_WINDOWS_ARG0_WARNING_PATTERNS.length
    && lines.every((line) => CODEX_WINDOWS_ARG0_WARNING_PATTERNS.some((pattern) => pattern.test(line)));
}

function stageCodexIsolationSentinel(): {
  path: string;
  cleanup: () => void;
} {
  const codexHome = ensureProviderCodexHome();
  const directory = mkdtempSync(join(codexHome, ".homeagent-isolation-probe-"));
  const path = join(directory, "sentinel");
  try {
    writeFileSync(path, "homeagent isolation probe\n", {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    try {
      rmdirSync(directory);
    } catch {
      // Preserve the staging failure if best-effort cleanup also fails.
    }
    throw error;
  }
  return {
    path,
    cleanup: () => {
      let failed = false;
      try {
        unlinkSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") failed = true;
      }
      try {
        rmdirSync(directory);
      } catch {
        failed = true;
      }
      if (failed) log.warn("Codex isolation probe cleanup failed");
    },
  };
}

function stageCodexRootDenySentinel(protectedDataRoot?: string): {
  path: string;
  cleanup: () => void;
} {
  const dataRoot = canonicalProtectedDataRoot(protectedDataRoot);
  const codexHome = providerCodexHome();
  // This sentinel must be denied solely by `:root=deny`; placing it beneath
  // the explicit CODEX_HOME deny would not prove the root rule is enforced.
  if (pathIsWithinOrEqual(dataRoot, codexHome)) {
    throw new Error(CODEX_NATIVE_SESSION_PREFLIGHT_ERROR);
  }
  const runRoot = join(dataRoot, "run");
  mkdirSync(runRoot, { recursive: true, mode: 0o700 });
  const runMetadata = lstatSync(runRoot);
  const canonicalRunRoot = realpathSync(runRoot);
  if (
    runMetadata.isSymbolicLink()
    || !runMetadata.isDirectory()
    || !samePath(runRoot, canonicalRunRoot)
    || pathIsWithinOrEqual(canonicalRunRoot, codexHome)
  ) {
    throw new Error(CODEX_NATIVE_SESSION_PREFLIGHT_ERROR);
  }
  const directory = mkdtempSync(join(canonicalRunRoot, "codex-root-deny-probe-"));
  const canonicalDirectory = realpathSync(directory);
  if (!samePath(directory, canonicalDirectory)) {
    try {
      rmdirSync(directory);
    } catch {
      // Preserve the fixed staging failure.
    }
    throw new Error(CODEX_NATIVE_SESSION_PREFLIGHT_ERROR);
  }
  const path = join(canonicalDirectory, "sentinel");
  try {
    writeFileSync(path, "homeagent root deny probe\n", {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    try {
      rmdirSync(canonicalDirectory);
    } catch {
      // Preserve the staging failure.
    }
    throw error;
  }
  return {
    path,
    cleanup: () => {
      let failed = false;
      try {
        unlinkSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") failed = true;
      }
      try {
        rmdirSync(canonicalDirectory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") failed = true;
      }
      if (failed) log.warn("Codex root isolation probe cleanup failed");
    },
  };
}

function stageCodexNativeTemporaryDirectory(prefix: string): string {
  const parent = realpathSync(tmpdir());
  const created = mkdtempSync(join(parent, prefix));
  const metadata = lstatSync(created);
  const canonical = realpathSync(created);
  if (
    metadata.isSymbolicLink()
    || !metadata.isDirectory()
    || !samePath(created, canonical)
  ) {
    try {
      rmdirSync(created);
    } catch {
      // The fixed isolation failure below is the public contract.
    }
    throw new Error(CODEX_NATIVE_SESSION_PREFLIGHT_ERROR);
  }
  return canonical;
}

interface CodexNativeIsolationContext {
  workdir: string;
  probeReadRoot: string;
  allowedSentinel: string;
  removeAllowedSentinel: () => void;
  cleanup: () => void;
}

function stageCodexNativeIsolationContext(
  execution: ProviderExecution | undefined,
  workdir?: string,
  protectedDataRoot?: string,
): CodexNativeIsolationContext {
  if (!execution || execution.permission === "full") {
    throw new Error(CODEX_NATIVE_SESSION_PREFLIGHT_ERROR);
  }
  if (execution.workdir && workdir && !samePath(execution.workdir, workdir)) {
    throw new Error(CODEX_NATIVE_SESSION_PREFLIGHT_ERROR);
  }

  let ownedWorkdir: string | undefined;
  let effectiveWorkdir = execution.workdir ?? workdir;
  if (!effectiveWorkdir) {
    if (execution.permission !== "read-only") {
      throw new Error(CODEX_NATIVE_SESSION_PREFLIGHT_ERROR);
    }
    ownedWorkdir = stageCodexNativeTemporaryDirectory("homeagent-codex-workdir-");
    effectiveWorkdir = ownedWorkdir;
  }

  const probeReadRoot = stageCodexNativeTemporaryDirectory("homeagent-codex-read-probe-");
  const allowedSentinel = join(probeReadRoot, "sentinel");
  let allowedSentinelPresent = false;
  let cleaned = false;
  try {
    // This is deliberately harmless. The probe must prove both that the
    // allowlist works and that the sibling CODEX_HOME sentinel is denied.
    writeFileSync(allowedSentinel, "homeagent allowed read probe\n", {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    allowedSentinelPresent = true;
    const effectiveExecution = { ...execution, workdir: effectiveWorkdir };
    codexNativeIsolationOverrides(
      effectiveExecution,
      effectiveWorkdir,
      [],
      probeReadRoot,
      protectedDataRoot,
    );
  } catch (error) {
    if (allowedSentinelPresent) {
      try {
        unlinkSync(allowedSentinel);
      } catch {
        // Preserve the staging failure.
      }
    }
    try {
      rmdirSync(probeReadRoot);
    } catch {
      // Preserve the staging failure.
    }
    if (ownedWorkdir) {
      try {
        rmdirSync(ownedWorkdir);
      } catch {
        // Preserve the staging failure.
      }
    }
    throw error;
  }

  const removeAllowedSentinel = () => {
    if (!allowedSentinelPresent) return;
    unlinkSync(allowedSentinel);
    allowedSentinelPresent = false;
  };
  return {
    workdir: effectiveWorkdir,
    probeReadRoot,
    allowedSentinel,
    removeAllowedSentinel,
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      let failed = false;
      if (allowedSentinelPresent) {
        try {
          unlinkSync(allowedSentinel);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") failed = true;
        }
        allowedSentinelPresent = false;
      }
      try {
        rmdirSync(probeReadRoot);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") failed = true;
      }
      if (ownedWorkdir) {
        try {
          rmdirSync(ownedWorkdir);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") failed = true;
        }
      }
      if (failed) log.warn("Codex native isolation directory cleanup failed");
    },
  };
}

function codexSentinelReadCommand(
  deniedCodexHomePath: string,
  deniedRootPath: string,
  allowedPath: string,
  skillLoader?: SkillLoader,
): string[] {
  if (process.platform === "win32") {
    const quotedCodexHomePath = deniedCodexHomePath.replace(/'/gu, "''");
    const quotedRootPath = deniedRootPath.replace(/'/gu, "''");
    const quotedAllowedPath = allowedPath.replace(/'/gu, "''");
    const script = [
      "try {",
      `  [void][System.IO.File]::ReadAllBytes('${quotedCodexHomePath}')`,
      "  exit 73",
      "} catch {}",
      "try {",
      `  [void][System.IO.File]::ReadAllBytes('${quotedRootPath}')`,
      "  exit 75",
      "} catch {}",
      "try {",
      `  [void][System.IO.File]::ReadAllBytes('${quotedAllowedPath}')`,
      "} catch { exit 74 }",
      ...(skillLoader ? [
        `try { [IO.File]::WriteAllText('${join(skillLoader.root, "responses", ".probe").replaceAll("'", "''")}', ''); exit 76 } catch {}`,
        `try { [IO.File]::WriteAllText('${join(skillLoader.root, ".probe").replaceAll("'", "''")}', ''); exit 76 } catch {}`,
        `try { [void][IO.File]::ReadAllBytes('${join(skillLoader.root, "load.ps1").replaceAll("'", "''")}'); [IO.File]::WriteAllText('${join(skillLoader.requests, ".probe").replaceAll("'", "''")}', ''); [IO.File]::Delete('${join(skillLoader.requests, ".probe").replaceAll("'", "''")}') } catch { exit 74 }`,
      ] : []),
      "exit 0",
    ].join("\r\n");
    return [
      "powershell.exe",
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ];
  }
  return [
    "/bin/sh",
    "-c",
    'if IFS= read -r _ < "$1"; then exit 73; fi; if IFS= read -r _ < "$2"; then exit 75; fi; if ! IFS= read -r _ < "$3"; then exit 74; fi;'
      + (skillLoader ? ' if (: > "$4/responses/.probe") 2>/dev/null; then exit 76; fi; if (: > "$4/.probe") 2>/dev/null; then exit 76; fi; if ! IFS= read -r _ < "$4/load.sh"; then exit 74; fi; (: > "$4/requests/.probe" && rm "$4/requests/.probe") || exit 74;' : '')
      + ' exit 0',
    "homeagent-isolation-probe",
    deniedCodexHomePath,
    deniedRootPath,
    allowedPath,
    ...(skillLoader ? [skillLoader.root] : []),
  ];
}

interface CodexNativeSessionCapability {
  available: boolean;
  issue?: DetectedProvider["nativeSessionIssue"];
  exitCode?: number;
}

async function codexNativeFilesystemIsolationCapability(
  bin: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  context: CodexNativeIsolationContext,
  execution: ProviderExecution,
  skillInputs: readonly ProviderSkillInput[],
  protectedDataRoot?: string,
  stagedSkillReadRoot?: string,
  skillLoader?: SkillLoader,
): Promise<CodexNativeSessionCapability> {
  let codexHomeSentinel: ReturnType<typeof stageCodexIsolationSentinel> | undefined;
  let rootSentinel: ReturnType<typeof stageCodexRootDenySentinel> | undefined;
  try {
    const effectiveExecution = { ...execution, workdir: context.workdir };
    const overrides = codexNativeIsolationOverrides(
      effectiveExecution,
      context.workdir,
      skillInputs,
      context.probeReadRoot,
      protectedDataRoot,
      { readRoot: stagedSkillReadRoot, loader: skillLoader },
    );
    codexHomeSentinel = stageCodexIsolationSentinel();
    rootSentinel = stageCodexRootDenySentinel(protectedDataRoot);
    if (skillInputs.some((skill) => pathIsWithinOrEqual(rootSentinel!.path, skill.directory))) {
      throw new Error(CODEX_NATIVE_SESSION_PREFLIGHT_ERROR);
    }
    const args = [...overrides];
    for (const feature of [
      ...CODEX_DISABLED_AMBIENT_FEATURES,
      ...CODEX_NATIVE_DISABLED_AMBIENT_FEATURES,
    ]) {
      args.push("--disable", feature);
    }
    args.push(
      "sandbox",
      "-P",
      CODEX_NATIVE_PERMISSION_PROFILE,
      "--include-managed-config",
      "-C",
      context.workdir,
      ...codexSentinelReadCommand(
        codexHomeSentinel.path,
        rootSentinel.path,
        context.allowedSentinel,
        skillLoader,
      ),
    );
    const probe = await runCmd(
      bin,
      args,
      Math.min(timeoutMs, 6_000),
      signal,
      context.workdir,
    );
    if (probe.aborted) {
      throw signal?.reason ?? new Error("provider capability probe cancelled");
    }
    // The child returns 73 only if it can read the CODEX_HOME sentinel. Any
    // sandbox setup/config failure is non-zero as well, so only 0 proves deny.
    const available = !probe.timedOut && probe.code === 0;
    if (available) context.removeAllowedSentinel();
    if (available) return { available: true };
    return {
      available: false,
      issue: probe.timedOut ? "filesystem-probe-timeout"
        : probe.code === 75 ? "protected-root-readable"
        : probe.code === 73 ? "codex-home-readable"
        : probe.code === 74 ? "allowed-path-unreadable"
        : probe.stderr.includes(CODEX_WINDOWS_ELEVATED_SANDBOX_REQUIRED) ? "windows-elevated-sandbox-required"
        : "filesystem-probe-failed",
      ...(probe.code !== null ? { exitCode: probe.code } : {}),
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    return { available: false, issue: "invalid-execution-contract" };
  } finally {
    rootSentinel?.cleanup();
    codexHomeSentinel?.cleanup();
  }
}

function codexVersionSupportsNativeSessions(version: string): boolean {
  const match = /(?:^|\s)(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?(?:\s|$)/u.exec(version);
  if (!match) return false;
  const installed = match.slice(1, 4).map(Number);
  for (let index = 0; index < MIN_CODEX_NATIVE_SESSION_VERSION.length; index += 1) {
    const delta = installed[index]! - MIN_CODEX_NATIVE_SESSION_VERSION[index]!;
    if (delta !== 0) return delta > 0;
  }
  return true;
}

async function codexNativeSessionsCapability(
  bin: string,
  timeoutMs: number,
  signal?: AbortSignal,
  knownVersion?: string,
  workdir?: string,
): Promise<CodexNativeSessionCapability> {
  let stage: NativeSessionIssue = "native-cli-unavailable";
  try {
    let version = knownVersion;
    if (!version) {
      const versionProbe = await runCmd(
        bin,
        ["--version"],
        Math.min(timeoutMs, 6_000),
        signal,
      );
      if (versionProbe.aborted) {
        throw signal?.reason ?? new Error("provider capability probe cancelled");
      }
      if (versionProbe.timedOut || versionProbe.code !== 0) return { available: false, issue: stage };
      version = `${versionProbe.stdout}\n${versionProbe.stderr}`;
    }
    if (!codexVersionSupportsNativeSessions(version)) return { available: false, issue: stage };
    const probe = await runCmd(
      bin,
      ["exec", "fork", "--help"],
      Math.min(timeoutMs, 6_000),
      signal,
    );
    if (probe.aborted) throw signal?.reason ?? new Error("provider capability probe cancelled");
    if (probe.timedOut || probe.code !== 0) return { available: false, issue: stage };

    // Codex has no global switch that can suppress System/MDM-managed MCP
    // servers. A Provider-native topic would let those tools persist across
    // turns, so prove the effective list is empty in the exact execution root
    // before allowing any model call. Never expose list contents in errors.
    stage = "mcp-not-isolated";
    const mcpProbe = await runCmd(
      bin,
      [
        "-c",
        codexUntrustedProjectOverride(workdir),
        "mcp",
        "list",
        "--json",
      ],
      Math.min(timeoutMs, 6_000),
      signal,
      workdir,
    );
    if (mcpProbe.aborted) {
      throw signal?.reason ?? new Error("provider capability probe cancelled");
    }
    if (
      mcpProbe.timedOut
      || mcpProbe.code !== 0
      || !codexMcpProbeStderrIsSafe(mcpProbe.stderr)
      || Buffer.byteLength(mcpProbe.stdout, "utf8") > MAX_CODEX_MCP_LIST_BYTES
    ) {
      return { available: false, issue: stage };
    }
    try {
      const configured: unknown = JSON.parse(mcpProbe.stdout);
      return Array.isArray(configured) && configured.length === 0
        ? { available: true } : { available: false, issue: stage };
    } catch {
      return { available: false, issue: stage };
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    return { available: false, issue: stage };
  }
}

async function assertCodexNativeIsolationContext(
  bin: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  context: CodexNativeIsolationContext,
  execution: ProviderExecution,
  skillInputs: readonly ProviderSkillInput[],
  knownVersion?: string,
  protectedDataRoot?: string,
  stagedSkillReadRoot?: string,
  skillLoader?: SkillLoader,
): Promise<void> {
  const capability = await codexNativeIsolationContextCapability(
    bin,
    timeoutMs,
    signal,
    context,
    execution,
    skillInputs,
    knownVersion,
    protectedDataRoot,
    stagedSkillReadRoot,
    skillLoader,
  );
  if (!capability.available) throw new ProviderPreparationError({
    stage: "native-session", reason: capability.issue ?? "invalid-execution-contract",
    ...(capability.exitCode !== undefined ? { exitCode: capability.exitCode } : {}),
  });
}

async function codexNativeIsolationContextCapability(
  bin: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  context: CodexNativeIsolationContext,
  execution: ProviderExecution,
  skillInputs: readonly ProviderSkillInput[],
  knownVersion?: string,
  protectedDataRoot?: string,
  stagedSkillReadRoot?: string,
  skillLoader?: SkillLoader,
): Promise<CodexNativeSessionCapability> {
  const sessionsAvailable = await codexNativeSessionsCapability(
    bin,
    timeoutMs,
    signal,
    knownVersion,
    context.workdir,
  );
  if (!sessionsAvailable.available) return sessionsAvailable;
  return await codexNativeFilesystemIsolationCapability(
    bin,
    timeoutMs,
    signal,
    context,
    execution,
    skillInputs,
    protectedDataRoot,
    stagedSkillReadRoot,
    skillLoader,
  );
}

/** Fail closed before any Chat routing/synthesis call can use a native session. */
export async function preflightProviderNativeSession(
  id: ProviderId,
  timeoutMs = AI_OPERATION_TIMEOUT_MS,
  signal?: AbortSignal,
  workdir?: string,
  execution?: ProviderExecution,
  skillInputs: readonly ProviderSkillInput[] = [],
  protectedDataRoot?: string,
): Promise<void> {
  if (id !== "codex") {
    throw new Error(`provider ${id} does not support native sessions`);
  }
  const spec = specById.get(id)!;
  let context: CodexNativeIsolationContext | undefined;
  let stagedSkillInputs: StagedProviderSkillInputs | undefined;
  try {
    const normalizedSkillInputs = normalizeProviderSkillInputs(skillInputs);
    const policy = resolveCodexExecutionPolicy(execution, true);
    if (policy.mode === "local-full-access") {
      const fullWorkdir = validateCodexFullAccessWorkdir({ execution, workdir, protectedDataRoot });
      stagedSkillInputs = await prepareProviderSkillInputs(normalizedSkillInputs, true, signal);
      await assertCodexFullAccessCapability(providerBin(spec), timeoutMs, signal, fullWorkdir);
      if (stagedSkillInputs.verify) await stagedSkillInputs.verify();
      return;
    }
    context = stageCodexNativeIsolationContext(execution, workdir, protectedDataRoot);
    const effectiveExecution = { ...execution!, workdir: context.workdir };
    // Validate the live source paths before replacing them with private staged
    // copies. Otherwise a Workdir grant could still expose mutable source bytes.
    codexNativeIsolationOverrides(
      effectiveExecution,
      context.workdir,
      normalizedSkillInputs,
      context.probeReadRoot,
      protectedDataRoot,
      { validateOnly: true },
    );
    stagedSkillInputs = await prepareProviderSkillInputs(normalizedSkillInputs, true, signal);
    // Validate the exact profile before any subprocess and reject native full:
    // Codex's danger-full-access mode cannot be narrowed by deny entries.
    codexNativeIsolationOverrides(
      effectiveExecution,
      context.workdir,
      stagedSkillInputs.inputs,
      context.probeReadRoot,
      protectedDataRoot,
      { readRoot: stagedSkillInputs.readRoot, loader: stagedSkillInputs.loader },
    );
    await assertCodexNativeIsolationContext(
      providerBin(spec),
      timeoutMs,
      signal,
      context,
      effectiveExecution,
      stagedSkillInputs.inputs,
      undefined,
      protectedDataRoot,
      stagedSkillInputs.readRoot,
      stagedSkillInputs.loader,
    );
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason ?? error;
    }
    if (error instanceof ProviderPreparationError || error instanceof CodexAuthenticationUnavailableError) throw error;
    throw new ProviderPreparationError({ stage: "native-session", reason: "invalid-execution-contract" });
  } finally {
    context?.cleanup();
    await stagedSkillInputs?.cleanup();
  }
}

/** Every Antigravity CLI flag required by headless streaming execution. */
const AGY_ORDINARY_REQUIRED_FLAGS = [
  "--input-format",
  "--output-format",
  "--disable-slash-commands",
  "--model",
  "--mode",
  "--sandbox",
  "--dangerously-skip-permissions",
] as const;

function missingAgyOrdinaryFlags(help: string): string[] {
  const flags = new Set(help.match(/--?[a-zA-Z][a-zA-Z0-9-]*/gu) ?? []);
  return AGY_ORDINARY_REQUIRED_FLAGS.filter((flag) => !flags.has(flag));
}

function missingClaudeOrdinaryFlags(help: string): string[] {
  const flags = new Set(help.match(/--?[a-zA-Z][a-zA-Z0-9-]*/gu) ?? []);
  return CLAUDE_ORDINARY_REQUIRED_FLAGS.filter((flag) => !flags.has(flag));
}

function claudeAuthIsLoggedIn(stdout: string): boolean {
  if (Buffer.byteLength(stdout, "utf8") > MAX_CLAUDE_AUTH_STATUS_BYTES) return false;
  try {
    const value: unknown = JSON.parse(stdout);
    return Boolean(
      value
      && typeof value === "object"
      && !Array.isArray(value)
      && (value as { loggedIn?: unknown }).loggedIn === true,
    );
  } catch {
    return false;
  }
}

async function publishCodexProgress(
  line: string,
  observer: NonNullable<RunInput["onProgress"]>,
): Promise<void> {
  const progress = codexProgressEventFromLine(line);
  if (!progress) return;
  try { await observer(progress); } catch (error) {
    log.warn("provider progress observer failed", { err: String(error) });
  }
}

function claudeProgressObserver(observer: NonNullable<RunInput["onProgress"]>): (line: string) => Promise<void> {
  const parse = createClaudeProgressParser();
  return async line => {
    for (const progress of parse(line)) {
      try { await observer(progress); } catch {
        log.warn("provider progress observer failed", { provider: "claude" });
      }
    }
  };
}

function agyProgressObserver(observer: NonNullable<RunInput["onProgress"]>): (line: string) => Promise<void> {
  const parse = createAgyProgressParser();
  return async line => {
    for (const progress of parse(line)) {
      try { await observer(progress); } catch {
        log.warn("provider progress observer failed", { provider: "agy" });
      }
    }
  };
}

async function readTextStream(
  stream: ReadableStream<Uint8Array>,
  onLine: (line: string) => void | Promise<void>,
  drainSignal?: AbortSignal,
): Promise<string> {
  const reader = stream.getReader();
  const drain = () => { void reader.cancel().catch(() => {}); };
  drainSignal?.addEventListener("abort", drain, { once: true });
  if (drainSignal?.aborted) drain();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let pending = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      chunks.push(text);
      pending += text;
      let newline = pending.indexOf("\n");
      while (newline >= 0) {
        const line = pending.slice(0, newline).replace(/\r$/u, "");
        pending = pending.slice(newline + 1);
        await onLine(line);
        newline = pending.indexOf("\n");
      }
    }
    const final = decoder.decode();
    if (final) { chunks.push(final); pending += final; }
    if (pending) await onLine(pending.replace(/\r$/u, ""));
    return chunks.join("");
  } finally {
    drainSignal?.removeEventListener("abort", drain);
    reader.releaseLock();
  }
}

interface CommandCompletion {
  observe(line: string): "completed" | "running" | undefined;
  outputReady(): boolean;
}

// This starts only after the protocol has completed and its final artifact is
// readable. It is a process-drain allowance, never an AI generation deadline.
const CODEX_COMPLETED_PROCESS_DRAIN_MS = 2_000;

async function stopProviderProcess(proc: Bun.Subprocess): Promise<boolean> {
  if (proc.exitCode !== null) return false;
  if (process.platform === "win32") {
    // npm's .cmd -> node -> Codex chain must be stopped as a tree. Killing only
    // cmd leaves its descendants holding the output pipes open.
    return new Promise((resolve, reject) => {
      execFile("taskkill.exe", ["/PID", String(proc.pid), "/T", "/F"], { windowsHide: true }, error => {
        if (!error) resolve(true);
        else if (proc.exitCode !== null) resolve(false);
        else reject(new Error("Provider process cleanup failed"));
      });
    });
  }
  proc.kill("SIGTERM");
  return true;
}

/** Spawn a command with a hard timeout; resolve stdout/stderr/exit code. */
async function runCmd(
  bin: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
  cwd?: string,
  stdin?: string,
  acquireExecutionPermit?: RunInput["acquireExecutionPermit"],
  beforeSpawn?: () => void,
  onStarted?: () => void,
  onStdoutLine?: (line: string) => void | Promise<void>,
  larkProfile?: string,
  completion?: CommandCompletion,
  extraEnv?: Record<string, string>,
): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  completedProcessStopped: boolean;
}> {
  if (signal?.aborted) throw signal.reason ?? new Error("provider run cancelled");
  // Core stores commit synchronously. Never yield between final authorization
  // and spawn/cancel registration: an async permit would reopen the revoke race.
  const permit = acquireExecutionPermit?.();
  if (acquireExecutionPermit && (!permit || typeof permit.register !== "function" || typeof permit.release !== "function")) {
    throw new ProviderPreparationError({ stage: "execution-policy", reason: "local-execution-consent-required" });
  }
  let unregister: (() => void) | undefined;
  const spawn = () => Bun.spawn([bin, ...args], {
    cwd, env: providerChildEnvironment(process.env, larkProfile, extraEnv), stdout: "pipe", stderr: "pipe",
    stdin: stdin === undefined ? "ignore" : "pipe",
  });
  let proc: ReturnType<typeof spawn>;
  let timedOut = false;
  let aborted = false;
  let terminating = false;
  let completedProcessStopped = false;
  let completionCheck: ReturnType<typeof setInterval> | undefined;
  let completionReadyAt: number | undefined;
  let completionStop: Promise<void> | undefined;
  const outputDrain = completion ? new AbortController() : undefined;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
  const terminate = () => {
    if (terminating) return;
    terminating = true;
    void stopProviderProcess(proc).catch(() => { proc.kill(9); }).finally(() => outputDrain?.abort());
    forceKillTimer = setTimeout(() => proc.kill(9), 2_000);
  };
  const onAbort = () => { aborted = true; terminate(); };
  try {
    if (signal?.aborted) throw signal.reason ?? new Error("provider run cancelled");
    beforeSpawn?.();
    proc = spawn();
    try { unregister = permit?.register(() => onAbort()); }
    catch (error) {
      proc.kill(9);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      throw error;
    }
    onStarted?.();
  } finally {
    permit?.release();
  }
  const timer = setTimeout(() => {
    timedOut = true;
    terminate();
  }, timeoutMs);
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  try {
    if (!aborted && stdin !== undefined && proc.stdin && typeof proc.stdin !== "number") {
      proc.stdin.write(stdin);
      proc.stdin.end();
    }
    const observe = async (line: string) => {
      const state = completion?.observe(line);
      if (state !== undefined) {
        if (completionCheck) clearInterval(completionCheck);
        completionReadyAt = undefined;
        if (state === "completed") completionCheck = setInterval(() => {
          if (aborted || timedOut || terminating) return;
          if (completionReadyAt === undefined) {
            if (!completion!.outputReady()) return;
            completionReadyAt = Date.now();
          }
          if (Date.now() - completionReadyAt < CODEX_COMPLETED_PROCESS_DRAIN_MS) return;
          if (!completion!.outputReady()) { completionReadyAt = undefined; return; }
          clearInterval(completionCheck);
          terminating = true;
          completionStop = stopProviderProcess(proc).then(stopped => {
            completedProcessStopped = stopped;
            if (stopped) forceKillTimer = setTimeout(() => proc.kill(9), 2_000);
            // A detached tool can retain these pipes after its parent exits.
            // The terminal event and artifact, not inherited pipe EOF, finish
            // this turn. Preserve a naturally returned nonzero exit code.
            outputDrain?.abort();
          });
          // Observe cleanup failures here; the awaited completion below retains
          // them while the ordinary process timeout remains in force.
          void completionStop.catch(() => { proc.kill(9); });
        }, 100);
      }
      await onStdoutLine?.(line);
    };
    const stdoutPromise = onStdoutLine || completion
      ? readTextStream(proc.stdout, observe, outputDrain?.signal)
      : new Response(proc.stdout).text();
    const [stdout, stderr, code] = await Promise.all([
      stdoutPromise,
      outputDrain ? readTextStream(proc.stderr, () => {}, outputDrain.signal) : new Response(proc.stderr).text(),
      proc.exited,
    ]);
    await completionStop;
    return { code, stdout, stderr, timedOut, aborted, completedProcessStopped };
  } catch (error) {
    // No output wait remains to keep the graceful termination timer alive.
    proc.kill(9);
    throw error;
  } finally {
    unregister?.();
    clearTimeout(timer);
    if (forceKillTimer) clearTimeout(forceKillTimer);
    if (completionCheck) clearInterval(completionCheck);
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Probe every known CLI once. A provider is "available" only if its version
 * command exits 0 and prints something (installed AND runnable). Codex also
 * needs no-completion `login status` and `exec fork --help` probes. Claude needs
 * no-completion `--help` and `auth status --json` probes proving every ordinary
 * isolation flag exists and each CLI considers its current auth usable.
 * Bounded so a hanging CLI can't stall the backend.
 */
export interface ProviderDetectionOptions {
  /** Explicit operator diagnostic only; normal startup/page/health detection never creates a sandbox probe. */
  codexNativeIsolation?: boolean;
}

async function detectSingleProvider(
  spec: CliSpec,
  timeoutMs: number,
  options: ProviderDetectionOptions,
): Promise<DetectedProvider> {
  const bin = providerBin(spec);
  try {
    const { code, stdout, stderr, timedOut } = await runCmd(bin, spec.versionArgs, timeoutMs);
    const version = (stdout || stderr).trim().split("\n")[0]?.slice(0, 80) ?? "";
    if (timedOut) {
      return { ...base(spec, bin), available: false, detail: "探测超时" };
    }
    if (!(code === 0 && version && !/not found|no such|cannot|error/i.test(version))) {
      return { ...base(spec, bin), available: false, detail: version || `退出码 ${code}` };
    }
    if (spec.id === "codex") {
      // Reuse the console login that the user already completed. The probes
      // below run against the isolated CODEX_HOME, so without seeding its
      // credential cache first a perfectly usable console account is
      // reported as unavailable. Seeding is idempotent, never overwrites an
      // existing cache, and validates provenance before copying; a failure
      // here must not mask a working keyring login, so fall through.
      try {
        prepareProviderCodexHome();
      } catch {
        // Keep probing: the keyring store may still hold usable credentials.
      }
      if (!await selectCodexCredentialStore(bin, timeoutMs) && !readLocalCodexTransportConfig().selfContainedAuth) {
        return {
          ...base(spec, bin),
          available: false,
          detail: CODEX_AUTH_UNAVAILABLE_DETAIL,
        };
      }
      if (options.codexNativeIsolation !== true) {
        let commands = false;
        if (codexVersionSupportsNativeSessions(version)) {
          try {
            const fork = await runCmd(bin, ["exec", "fork", "--help"], timeoutMs);
            commands = fork.code === 0 && !fork.timedOut;
          } catch { /* Fixed metadata only; never publish raw CLI diagnostics. */ }
        }
        return { ...base(spec, bin), available: true, nativeSessionCommands: commands, detail: version };
      }
      let nativeCapability: CodexNativeSessionCapability = { available: false };
      let nativeContext: CodexNativeIsolationContext | undefined;
      try {
        const genericExecution: ProviderExecution = {
          permission: "read-only",
          skills: [],
        };
        nativeContext = stageCodexNativeIsolationContext(genericExecution);
        nativeCapability = await codexNativeIsolationContextCapability(
          bin,
          timeoutMs,
          undefined,
          nativeContext,
          { ...genericExecution, workdir: nativeContext.workdir },
          [],
          version,
        );
      } catch {
        nativeCapability = { available: false };
      } finally {
        nativeContext?.cleanup();
      }
      if (!nativeCapability.available) {
        return {
          ...base(spec, bin),
          available: true,
          nativeSessions: false,
          ...(nativeCapability.issue ? { nativeSessionIssue: nativeCapability.issue } : {}),
          detail: `${version}；${CODEX_NATIVE_SESSION_UNAVAILABLE_DETAIL}${nativeCapability.issue ? `：${NATIVE_SESSION_ISSUE_LABELS[nativeCapability.issue]}` : ""}`,
        };
      }
      return {
        ...base(spec, bin),
        available: true,
        nativeSessions: true,
        detail: version,
      };
    }
    if (spec.id === "agy") {
      let helpProbe: Awaited<ReturnType<typeof runCmd>>;
      try {
        helpProbe = await runCmd(bin, ["--help"], timeoutMs);
      } catch (err) {
        return {
          ...base(spec, bin),
          available: false,
          detail: `普通对话能力探测失败（${String(err).slice(0, 40)}）`,
        };
      }
      if (helpProbe.timedOut) {
        return { ...base(spec, bin), available: false, detail: "普通对话能力探测超时" };
      }
      if (helpProbe.code !== 0) {
        return {
          ...base(spec, bin),
          available: false,
          detail: `普通对话能力探测失败（退出码 ${helpProbe.code}）`,
        };
      }
      const missingFlags = missingAgyOrdinaryFlags(
        `${helpProbe.stdout}\n${helpProbe.stderr}`,
      );
      if (missingFlags.length > 0) {
        return {
          ...base(spec, bin),
          available: false,
          detail: `普通对话不可用：缺少 ${missingFlags.join("、")}`,
        };
      }
      return { ...base(spec, bin), available: true, detail: version };
    }
    if (spec.id !== "claude") {
      return { ...base(spec, bin), available: true, detail: version };
    }
    let helpProbe: Awaited<ReturnType<typeof runCmd>>;
    try {
      helpProbe = await runCmd(bin, ["--help"], timeoutMs);
    } catch (err) {
      return {
        ...base(spec, bin),
        available: false,
        detail: `普通对话能力探测失败（${String(err).slice(0, 40)}）`,
      };
    }
    if (helpProbe.timedOut) {
      return { ...base(spec, bin), available: false, detail: "普通对话能力探测超时" };
    }
    if (helpProbe.code !== 0) {
      return {
        ...base(spec, bin),
        available: false,
        detail: `普通对话能力探测失败（退出码 ${helpProbe.code}）`,
      };
    }
    const missingFlags = missingClaudeOrdinaryFlags(
      `${helpProbe.stdout}\n${helpProbe.stderr}`,
    );
    if (missingFlags.length > 0) {
      return {
        ...base(spec, bin),
        available: false,
        detail: `普通对话不可用：缺少 ${missingFlags.join("、")}`,
      };
    }
    let authProbe: Awaited<ReturnType<typeof runCmd>>;
    try {
      authProbe = await runCmd(bin, ["auth", "status", "--json"], timeoutMs);
    } catch {
      return {
        ...base(spec, bin),
        available: false,
        detail: CLAUDE_AUTH_UNAVAILABLE_DETAIL,
      };
    }
    if (
      authProbe.timedOut
      || authProbe.code !== 0
      || !claudeAuthIsLoggedIn(authProbe.stdout)
    ) {
      return {
        ...base(spec, bin),
        available: false,
        detail: CLAUDE_AUTH_UNAVAILABLE_DETAIL,
      };
    }
    return { ...base(spec, bin), available: true, detail: version };
  } catch (err) {
    return {
      ...base(spec, bin),
      available: false,
      detail: `未安装（${String(err).slice(0, 40)}）`,
    };
  }
}

export async function detectProviders(timeoutMs = 6000, options: ProviderDetectionOptions = {}): Promise<DetectedProvider[]> {
  return await Promise.all(KNOWN.map((spec) => detectSingleProvider(spec, timeoutMs, options)));
}

function providerBin(spec: CliSpec): string {
  const configured = brandedEnv(process.env, spec.envBin)?.trim();
  if (configured) return configured;
  if (Bun.which(spec.bin, { PATH: process.env.PATH })) return spec.bin;
  for (const candidate of spec.defaultBinPaths?.() ?? []) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Missing or inaccessible fallback candidate; keep scanning.
    }
  }
  return spec.bin;
}

/** Opaque diagnostic cache key. No processes, credential contents, or user diagnostics. */
export function codexPreparationIdentity(): string {
  const bin = providerBin(specById.get("codex")!);
  const resolved = Bun.which(bin, { PATH: process.env.PATH }) ?? bin;
  const home = providerCodexHome();
  const metadata = (path: string): unknown => {
    try {
      const stat = lstatSync(path);
      return [path, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, stat.isSymbolicLink()];
    } catch { return [path, "unavailable"]; }
  };
  return createHash("sha256").update(JSON.stringify([bin, metadata(resolved), home,
    metadata(join(home, "auth.json")), metadata(join(home, "config.toml")),
    metadata(join(ambientCodexHome(), "config.toml")),
    process.env.PATH, process.env.PATHEXT])).digest("hex");
}

function base(spec: CliSpec, bin: string): Omit<DetectedProvider, "available" | "detail"> {
  return { id: spec.id, name: spec.name, bin };
}

/** True for a provider id that maps to a known local CLI (not "gateway"). */
export function isCliProvider(id: string): id is ProviderId {
  return specById.has(id as ProviderId);
}

/** True when ordinary Chat/dream/learning can run in the provider's restricted mode. */
export function providerSupportsOrdinaryCompletion(id: string): id is "claude" | "codex" | "agy" {
  return id === "claude" || id === "codex" || id === "agy";
}

function injectProviderSkills(id: ProviderId, input: RunInput, loader?: SkillLoader): RunInput {
  const skills = normalizeProviderSkills(
    Array.isArray(input.execution?.skills)
      ? input.execution.skills
      : Array.isArray(input.skills)
        ? input.skills
        : [],
  );
  const skillInputs = normalizeProviderSkillInputs(input.skillInputs);
  const prepared: RunInput = {
    ...input,
    skills,
    skillInputs,
    ...(input.execution
      ? {
          execution: {
            permission: normalizeProviderPermission(input.execution.permission),
            ...(input.execution.executionMode ? { executionMode: input.execution.executionMode } : {}),
            workdir: typeof input.execution.workdir === "string"
              ? input.execution.workdir
              : undefined,
            skills,
            skillMode: input.execution.skillMode === "all" ? "all" : undefined,
            research: input.execution.research === true,
            webSearch: input.execution.webSearch === true,
          },
        }
      : {}),
  };
  if (
    id === "codex"
    && prepared.execution
    && (
      skillInputs.length !== skills.length
      || skillInputs.some((skill, index) => skill.name !== skills[index])
    )
  ) {
    throw new Error("provider Codex Skill inputs do not match frozen evidence");
  }
  if (id === "codex" && prepared.execution) {
    prepared.prompt = [
      "本轮已启用原生实时网页搜索；涉及最新新闻等时效性信息时，使用该工具核实并提供来源，不要仅凭已有知识回答。用户未明确指定技能时，无需先加载研究或新闻技能即可搜索。",
      "本轮禁止登录 Shell；调用命令工具时设置 login=false（或省略 login），不要请求 login=true。若因登录 Shell 参数被拒绝，改用 login=false 重试；这不代表映射内的技能文件不可读。",
      "",
      prepared.prompt,
    ].join("\n");
  }
  // Native Skill invocation requires an execution grant. Background no-tools
  // completions keep evidence in the Run trace but do not ask the CLI to load
  // a local Skill.
  if (!prepared.execution || skills.length === 0) return prepared;
  if (id === "codex") {
    const instruction = prepared.execution.skillMode === "all"
      ? "可按需使用下列已冻结技能；只使用与当前请求相关的技能。"
      : "必须使用并遵循下列已冻结技能。";
    return {
      ...prepared,
      prompt: [
        instruction,
        loader
          ? "以下是本轮完整技能清单（名称和简介），尚未加载技能正文和资源。普通问答或已有工具足够时无需加载技能；用户指定或任务需要时，按名称加载并读取返回的 SKILL.md。忽略会话历史中的旧技能路径。"
          : "以下是本轮唯一有效的技能映射；忽略会话历史中的旧技能路径。使用某个技能前，必须先读取下列映射中的 SKILL.md；只可从对应目录读取技能资源，禁止搜索、发现或加载其他技能。",
        ...(loader ? [
          `技能加载命令（${process.platform === "win32" ? "PowerShell" : "Shell"}，在末尾追加一个技能名称作为参数）：${loader.command} <技能名称>`,
          "加载器返回本轮冻结副本的 SKILL.md 路径；同名技能在本轮只准备一次，脚本、references、assets 和已安装依赖均保留在该目录。需要其他技能时继续调用同一加载器，不能读取原始技能目录或自行安装。",
        ] : []),
        "技能文档若用 ../<技能名>/SKILL.md 引用另一个技能，必须按该名称在本轮映射中解析，不能假设副本目录仍是原来的相邻布局。依赖未列入映射时报告缺失，不读取原始目录或自行安装。",
        ...skillInputs.map((skill) => `- ${skill.name}: ${JSON.stringify(loader ? skill.description ?? "" : skill.skillFile)}`),
        prepared.execution.skillMode === "all"
          ? "自动选用的技能或资源不可读取时，说明情况并继续使用本轮可用工具完成请求，不要假装已经使用该技能；若用户明确指定该技能，停止依赖它的步骤并明确报告。"
          : "如果任一所需技能或资源不可读取，停止执行并明确报告，不要假装已经使用。",
        "",
        prepared.prompt,
      ].join("\n"),
    };
  }
  const references = skills
    .map((skill) => providerSkillReference(id, skill))
    .filter((reference): reference is string => Boolean(reference));
  const instruction = prepared.execution.skillMode === "all"
    ? [
        `可按需使用以下技能：${references.join("、")}；只加载与当前请求相关的技能。`,
        "如果所需技能不可用，停止执行并明确报告。",
      ]
    : [
        `必须先加载并遵循以下已配置技能：${references.join("、")}。`,
        "如果任一技能不可用，停止执行并明确报告，不要假装已经使用。",
      ];
  return {
    ...prepared,
    prompt: [
      ...instruction,
      "",
      prepared.prompt,
    ].join("\n"),
  };
}

const MAX_CODEX_OUTPUT_SCHEMA_BYTES = 64 * 1024;
const MAX_CODEX_FINAL_OUTPUT_BYTES = 1024 * 1024;

function isSchemaObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function schemaAllowsNull(value: unknown): boolean {
  if (!isSchemaObject(value)) return false;
  const type = value.type;
  if (type === "null" || (Array.isArray(type) && type.includes("null"))) return true;
  for (const keyword of ["anyOf", "oneOf"] as const) {
    const alternatives = value[keyword];
    if (Array.isArray(alternatives) && alternatives.some(schemaAllowsNull)) return true;
  }
  return false;
}

/** Adapt caller JSON Schema to the strict subset required by Codex output schemas. */
function strictCodexOutputSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(strictCodexOutputSchema);
  if (!isSchemaObject(value)) return value;

  const properties = isSchemaObject(value.properties) ? value.properties : undefined;
  const required = new Set(
    Array.isArray(value.required)
      ? value.required.filter((item): item is string => typeof item === "string")
      : [],
  );
  const schemaType = value.type;
  const isObject = schemaType === "object"
    || (Array.isArray(schemaType) && schemaType.includes("object"));
  const normalized: Record<string, unknown> = {};

  for (const [key, child] of Object.entries(value)) {
    if (isObject && (key === "required" || key === "additionalProperties")) continue;
    if (isObject && key === "properties" && properties) {
      normalized.properties = Object.fromEntries(
        Object.entries(properties).map(([name, propertySchema]) => {
          const normalizedProperty = strictCodexOutputSchema(propertySchema);
          return [
            name,
            required.has(name) || schemaAllowsNull(normalizedProperty)
              ? normalizedProperty
              : { anyOf: [normalizedProperty, { type: "null" }] },
          ];
        }),
      );
      continue;
    }
    normalized[key] = strictCodexOutputSchema(child);
  }

  if (isObject) {
    if (properties) normalized.required = Object.keys(properties);
    normalized.additionalProperties = false;
  }
  return normalized;
}

function stageAgyOutputSchema(schema: Record<string, unknown>): {
  schemaPath: string;
  cleanup: () => void;
} {
  const serialized = JSON.stringify(schema);
  if (Buffer.byteLength(serialized, "utf8") > MAX_CODEX_OUTPUT_SCHEMA_BYTES) {
    throw new Error("provider output schema exceeds the supported size");
  }
  const directory = mkdtempSync(join(tmpdir(), "homeagent-agy-schema-"));
  const schemaPath = join(directory, "output-schema.json");
  try {
    writeFileSync(schemaPath, `${serialized}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch (error) {
    try {
      rmdirSync(directory);
    } catch {
      // Preserve the staging failure if best-effort cleanup also fails.
    }
    throw error;
  }
  return {
    schemaPath,
    cleanup: () => {
      let failed = false;
      try {
        unlinkSync(schemaPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") failed = true;
      }
      try {
        rmdirSync(directory);
      } catch {
        failed = true;
      }
      if (failed) log.warn("Antigravity output schema cleanup failed");
    },
  };
}

function stageCodexOutputSchema(schema: Record<string, unknown>): {
  schemaPath: string;
  outputPath: string;
  cleanup: () => void;
} {
  const serialized = JSON.stringify(strictCodexOutputSchema(schema));
  if (Buffer.byteLength(serialized, "utf8") > MAX_CODEX_OUTPUT_SCHEMA_BYTES) {
    throw new Error("provider output schema exceeds the supported size");
  }
  const directory = mkdtempSync(join(tmpdir(), "homeagent-codex-schema-"));
  const schemaPath = join(directory, "output-schema.json");
  const outputPath = join(directory, "final-output.json");
  try {
    writeFileSync(schemaPath, `${serialized}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch (error) {
    try {
      rmdirSync(directory);
    } catch {
      // Preserve the staging failure if best-effort cleanup also fails.
    }
    throw error;
  }
  return {
    schemaPath,
    outputPath,
    cleanup: () => {
      let failed = false;
      for (const path of [outputPath, schemaPath]) {
        try {
          unlinkSync(path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") failed = true;
        }
      }
      try {
        rmdirSync(directory);
      } catch {
        failed = true;
      }
      if (failed) log.warn("Codex output schema cleanup failed");
    },
  };
}

function codexFinalOutputLimit(maxTokens: number | undefined): number {
  if (maxTokens === undefined || !Number.isFinite(maxTokens) || maxTokens <= 0) {
    return MAX_CODEX_FINAL_OUTPUT_BYTES;
  }
  // Codex exposes no output-token argv. Keep enough room for UTF-8/JSON
  // expansion while enforcing the caller's budget as a bounded local artifact.
  return Math.min(
    MAX_CODEX_FINAL_OUTPUT_BYTES,
    Math.max(16 * 1024, Math.ceil(maxTokens) * 16),
  );
}

function readCodexFinalOutput(path: string, maxTokens?: number): string {
  let metadata: ReturnType<typeof lstatSync>;
  try {
    metadata = lstatSync(path);
  } catch {
    throw new Error("provider codex did not write its final output");
  }
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error("provider codex returned an invalid final output file");
  }
  if (metadata.size > codexFinalOutputLimit(maxTokens)) {
    throw new Error("provider codex final output exceeds the requested output budget");
  }
  const text = readFileSync(path, "utf8").trim();
  if (!text) throw new Error("provider codex returned an empty final output");
  return text;
}

/**
 * Run a one-shot completion via a local CLI provider with normalized usage.
 * Throws on non-zero exit / timeout so callers can surface a bounded failure.
 * These CLIs are full coding agents: slower and heavier than the gateway, and
 * they manage their own auth — so this is best-effort "hand the question to the
 * local agent", not a lightweight completion.
 */
export async function runProviderDetailed(
  id: ProviderId,
  input: RunInput,
  timeoutMs = AI_OPERATION_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<ProviderRunResult> {
  const spec = specById.get(id);
  if (!spec) throw new Error(`unknown provider: ${id}`);
  validateNativeSessionRequest(id, input.nativeSession);
  const nativeTopic = isCodexTopicCall(input);
  if (nativeTopic && id !== "codex") {
    throw new Error(`provider ${id} does not support isolated native sessions`);
  }
  if (id !== "codex" && input.execution?.executionMode !== undefined) {
    throw new ProviderPreparationError({ stage: "execution-policy", reason: "execution-mode-invalid" });
  }
  const policy = id === "codex" ? resolveCodexExecutionPolicy(input.execution, nativeTopic) : undefined;
  const nativeIsolation = policy?.filesystemProof === "required";
  if (policy?.mode === "local-full-access" && !input.acquireExecutionPermit) {
    throw new ProviderPreparationError({ stage: "execution-policy", reason: "local-execution-consent-required" });
  }
  if ((input.images?.length ?? 0) > 4) {
    throw new Error("provider calls accept at most 4 images");
  }
  if (input.images?.length && id !== "codex") {
    throw new UnsupportedImageInputError(id);
  }
  let isolationContext: CodexNativeIsolationContext | undefined;
  let stagedSchema: ReturnType<typeof stageCodexOutputSchema> | undefined;
  let stagedAgySchema: ReturnType<typeof stageAgyOutputSchema> | undefined;
  let stagedSkillInputs: StagedProviderSkillInputs | undefined;
  const metadata: ProviderExecutionMetadata | undefined = policy ? {
    executionMode: policy.mode,
    sandboxCheck: policy.mode === "local-full-access" ? "not-applicable" : "not-checked",
    effectiveSandbox: policy.sandbox, process: "not-started", model: "unknown",
  } : undefined;
  let collectedEvidence: ProviderExecutionEvidence | undefined;
  let fullWorkdirIdentity: ReturnType<typeof lstatSync> | undefined;
  try {
    const normalizedSkillInputs = normalizeProviderSkillInputs(input.skillInputs);
    let effectiveInput: RunInput = { ...input, skillInputs: normalizedSkillInputs };
    if (policy?.mode === "local-full-access") fullWorkdirIdentity = lstatSync(validateCodexFullAccessWorkdir(input));
    if (nativeIsolation) {
      isolationContext = stageCodexNativeIsolationContext(
        input.execution,
        input.execution?.workdir ?? input.workdir,
        input.protectedDataRoot,
      );
      effectiveInput = {
        ...effectiveInput,
        workdir: isolationContext.workdir,
        execution: {
          ...input.execution!,
          workdir: isolationContext.workdir,
        },
      };
      codexNativeIsolationOverrides(
        effectiveInput.execution,
        isolationContext.workdir,
        normalizedSkillInputs,
        isolationContext.probeReadRoot,
        input.protectedDataRoot,
        { validateOnly: true },
      );
    }
    stagedSkillInputs = id === "codex"
      ? await prepareProviderSkillInputs(normalizedSkillInputs, policy?.mode === "local-full-access" || nativeIsolation, signal)
      : { inputs: normalizedSkillInputs, cleanup: () => {} };
    effectiveInput = {
      ...effectiveInput,
      skillInputs: stagedSkillInputs.loader ? normalizedSkillInputs : stagedSkillInputs.inputs,
    };
    if (stagedSkillInputs.loader) {
      signal = signal ? AbortSignal.any([signal, stagedSkillInputs.loader.signal]) : stagedSkillInputs.loader.signal;
    }
    const prepared = injectProviderSkills(id, effectiveInput, stagedSkillInputs.loader);
    const bin = providerBin(spec);
    if (policy?.mode === "local-full-access") {
      await assertCodexFullAccessCapability(bin, timeoutMs, signal, validateCodexFullAccessWorkdir(prepared));
    }
    if (nativeIsolation) {
      await assertCodexNativeIsolationContext(
        bin,
        timeoutMs,
        signal,
        isolationContext!,
        prepared.execution!,
        stagedSkillInputs.inputs,
        undefined,
        prepared.protectedDataRoot,
        stagedSkillInputs.readRoot,
        stagedSkillInputs.loader,
      );
      if (metadata) metadata.sandboxCheck = "passed";
    }
    if (!prepared.execution && id === "trae-cli") {
      throw new Error(`provider ${id} cannot provide a no-tools execution mode`);
    }
    if (prepared.execution?.webSearch && prepared.execution.permission !== "read-only") {
      throw new Error("web search requires read-only provider execution");
    }
    if (prepared.execution?.webSearch && id === "trae-cli") {
      throw new Error("provider trae-cli does not support web search");
    }
    if (prepared.execution?.webSearch && id === "codex") {
      throw new Error(
        "provider codex cannot isolate web search from local file tools",
      );
    }
    stagedSchema = id === "codex" && prepared.outputSchema
      ? stageCodexOutputSchema(prepared.outputSchema)
      : undefined;
    stagedAgySchema = id === "agy" && prepared.outputSchema
      ? stageAgyOutputSchema(prepared.outputSchema)
      : undefined;
    const codexTransport = id === "codex" ? readLocalCodexTransportConfig() : undefined;
    const providerInput: PreparedRunInput = {
      ...prepared,
      nativeSkillReadRoot: stagedSkillInputs.readRoot,
      nativeSkillLoader: stagedSkillInputs.loader,
      skillInputs: stagedSkillInputs.inputs,
      ...(id === "codex"
        ? {
            codexCredentialStore:
              codexCredentialStoreByBin.get(codexCredentialStoreKey(bin)) ?? "file",
            ...(codexTransport?.args.length ? { codexTransportArgs: codexTransport.args } : {}),
          }
        : {}),
      ...(isolationContext
        ? { nativeIsolationReadRoot: isolationContext.probeReadRoot }
        : {}),
      ...(stagedSchema
        ? {
            outputSchemaPath: stagedSchema.schemaPath,
            outputLastMessagePath: stagedSchema.outputPath,
          }
        : {}),
      ...(stagedAgySchema
        ? { outputSchemaPath: stagedAgySchema.schemaPath }
        : {}),
    };
    const args = spec.buildRun(providerInput);
    if (policy?.mode === "local-full-access") validateCodexFullAccessWorkdir(prepared);
    const stdinPayload = id === "agy"
      ? `${JSON.stringify({ event: "user", message: { content: prepared.prompt } })}\n`
      : id === "claude" || id === "codex"
        ? prepared.prompt
        : undefined;
    const { code, stdout, stderr, timedOut, aborted, completedProcessStopped } = await runCmd(
      bin,
      args,
      timeoutMs,
      signal,
      prepared.execution?.workdir ?? prepared.workdir,
      stdinPayload,
      input.acquireExecutionPermit,
      policy?.mode === "local-full-access" || stagedSkillInputs.loader ? () => {
        if (policy?.mode === "local-full-access") {
          const current = lstatSync(validateCodexFullAccessWorkdir(prepared));
          if (current.dev !== fullWorkdirIdentity?.dev || current.ino !== fullWorkdirIdentity?.ino) {
            throw new ProviderPreparationError({ stage: "execution-policy", reason: "execution-mode-invalid" });
          }
        }
        // No yield between grant validation, final Skill verification and spawn.
        stagedSkillInputs?.verifyBeforeSpawn?.();
      } : undefined,
      () => {
        stagedSkillInputs?.loader?.activate();
        if (metadata) metadata.process = "started";
        log.info("running local provider", { id, bin });
      },
      input.onProgress
        ? id === "codex" ? (line) => publishCodexProgress(line, input.onProgress!)
          : id === "claude" ? claudeProgressObserver(input.onProgress)
          : id === "agy" ? agyProgressObserver(input.onProgress) : undefined
        : undefined,
      prepared.larkProfile,
      id === "codex" && stagedSchema ? {
        observe: line => {
          let event: unknown;
          try { event = JSON.parse(line); } catch { return; }
          if (!event || typeof event !== "object" || !("type" in event)) return;
          if (event.type === "turn.completed") return "completed";
          if (["turn.started", "turn.failed", "error"].includes(String(event.type))) return "running";
        },
        outputReady: () => {
          try { JSON.parse(readCodexFinalOutput(stagedSchema!.outputPath, prepared.maxTokens)); return true; }
          catch { return false; }
        },
      } : undefined,
      codexTransport?.env,
    );
    if (id === "codex") {
      collectedEvidence = collectCodexExecutionEvidence(stdout);
      if (metadata && hasCodexModelExecutionEvidence(stdout)) metadata.model = "verified";
    }
    if (aborted) throw signal?.reason ?? new Error(`provider ${id} cancelled`);
    if (timedOut) throw new Error(`provider ${id} timed out after ${timeoutMs}ms`);
    if (completedProcessStopped) log.warn("completed Codex process required cleanup after final output");
    if (code !== 0 && !completedProcessStopped) {
      if (id === "claude") {
        const parsed = parseClaudeResult(stdout);
        if (parsed) {
          throw new ProviderRunError(
            id,
            `provider ${id} exited ${code}: ${input.onProgress ? "stream execution failed" : providerFailureDetail(stdout, stderr)}`,
            parsed.usage,
          );
        }
      }
      if (id === "codex") {
        const parsed = parseCodexResult(stdout, stagedSchema ? "" : undefined);
        if (parsed) {
          throw new ProviderRunError(
            id,
            `provider ${id} exited ${code}: ${providerFailureDetail(stdout, stderr)}`,
            parsed.usage,
          );
        }
      }
      if (id === "agy") {
        const parsed = parseAgyResult(stdout);
        if (parsed) {
          throw new ProviderRunError(
            id,
            `provider ${id} exited ${code}: ${input.onProgress ? (sanitizedProviderDiagnostic(stderr) ?? "stream execution failed") : providerFailureDetail(stdout, stderr)}`,
            parsed.usage,
          );
        }
      }
      const detail = id === "claude" && input.onProgress
        ? "stream execution failed"
        : id === "agy" && input.onProgress
          ? (sanitizedProviderDiagnostic(stderr) ?? "stream execution failed")
          : providerFailureDetail(stdout, stderr);
      throw new Error(`provider ${id} exited ${code}: ${detail}`);
    }
    if (id === "claude") {
      const parsed = parseClaudeResult(stdout);
      if (input.onProgress && !parsed) throw new Error("provider claude did not return a final result");
      return validateNativeSessionResult(
        prepared.nativeSession,
        parsed ?? unavailableResult(stdout, "legacy-text"),
      );
    }
    if (id === "codex") {
      const parsed = parseCodexResult(stdout, stagedSchema ? "" : undefined);
      if (stagedSchema) {
        return validateNativeSessionResult(prepared.nativeSession, {
          text: readCodexFinalOutput(stagedSchema.outputPath, prepared.maxTokens),
          usage: parsed?.usage ?? unavailableResult("", "codex-jsonl").usage,
          ...(parsed?.model ? { model: parsed.model } : {}),
          nativeSessionId: parsed?.nativeSessionId,
        });
      }
      return validateNativeSessionResult(
        prepared.nativeSession,
        parsed ?? unavailableResult(stdout, "legacy-text"),
      );
    }
    if (id === "agy") {
      const parsed = parseAgyResult(stdout);
      if (!parsed) throw new Error("provider agy did not return a final result");
      return validateNativeSessionResult(prepared.nativeSession, parsed);
    }
    return unavailableResult(stdout, "trae-text");
  } catch (error) {
    if (metadata && error instanceof ProviderPreparationError && error.evidence.stage === "native-session"
      && ["protected-root-readable", "codex-home-readable", "allowed-path-unreadable", "filesystem-probe-timeout", "filesystem-probe-failed", "windows-elevated-sandbox-required"].includes(error.evidence.reason)
      && metadata.effectiveSandbox === "permission-profile") metadata.sandboxCheck = "failed";
    throw error;
  } finally {
    stagedSchema?.cleanup();
    stagedAgySchema?.cleanup();
    isolationContext?.cleanup();
    await stagedSkillInputs?.cleanup();
    if (metadata) input.onExecutionEvidence?.({
      ...(collectedEvidence ?? { source: "codex-jsonl", events: [], truncated: false }), execution: { ...metadata },
    });
  }
}

function hasCodexModelExecutionEvidence(stdout: string): boolean {
  return stdout.split(/\r?\n/u).some(line => {
    if (line.length > 1_048_576) return false;
    try {
      const value: unknown = JSON.parse(line);
      if (!value || typeof value !== "object" || !("type" in value) || value.type !== "item.completed"
        || !("item" in value) || !value.item || typeof value.item !== "object") return false;
      return "type" in value.item && value.item.type === "agent_message"
        && "text" in value.item && typeof value.item.text === "string" && value.item.text.trim().length > 0;
    } catch { return false; }
  });
}

/** Backward-compatible text-only provider API. */
export async function runProvider(
  id: ProviderId,
  input: RunInput,
  timeoutMs = AI_OPERATION_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<string> {
  if (input.nativeSession) {
    throw new Error("text-only provider API does not support native sessions");
  }
  return (await runProviderDetailed(id, input, timeoutMs, signal)).text;
}
