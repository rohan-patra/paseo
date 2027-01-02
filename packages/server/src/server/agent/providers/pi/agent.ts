import { failedToolDetail } from "../tool-call-mapper-utils.js";
import { mapCustomMessageToToolCall } from "../custom-message.js";
import {
  formatProviderRetryMessage,
  StreamRetryTracker,
  type StreamRetryTerminalOutcome,
} from "../stream-retry-status.js";
import {
  MessageContentStream,
  type AssistantMessageContentChunk,
} from "../message-content-stream.js";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve as resolvePath } from "node:path";
import type { Logger } from "pino";
import stripAnsi from "strip-ansi";
import { z } from "zod";

import {
  type AgentCapabilityFlags,
  type AgentClient,
  type AgentDraftControls,
  type AgentLaunchContext,
  type AgentMetadata,
  type AgentMode,
  type AgentModelDefinition,
  type McpServerConfig,
  type AgentPermissionRequest,
  type AgentPermissionResponse,
  type AgentProviderNotice,
  type AgentClientInstallation,
  type AgentPersistenceHandle,
  type AgentPromptInput,
  type AgentProvider,
  type AgentResumePurpose,
  resolveResumeSessionConfig,
  type AgentResumeSessionOptions,
  type AgentRunOptions,
  type AgentRunResult,
  type AgentRuntimeInfo,
  type AgentSelectOption,
  type AgentSession,
  type AgentSessionConfig,
  type AgentSlashCommand,
  type AgentSlashCommandKind,
  type AgentStreamEvent,
  type AgentTimelineItem,
  type FetchCatalogOptions,
  type SteerActiveTurnOptions,
  type SteerResult,
  type ImportableProviderSession,
  type ImportProviderSessionContext,
  type ImportProviderSessionInput,
  type ListImportableSessionsOptions,
  type ProviderCatalog,
  type ProviderRefreshContext,
  type ConversationRewindCut,
  RewindNotAppliedError,
} from "../../agent-sdk-types.js";
import { importSessionFromPersistence } from "../../provider-session-import.js";
import { StaleProviderSessionError } from "../../stale-provider-session-error.js";
import { createCliInstallation } from "../cli-installation.js";
import {
  compareWithLatestRelease,
  fetchReleaseField,
  type LatestReleaseLookup,
} from "../release-check.js";
import { updatedForNewAgents } from "../update-command.js";
import { runProviderRefreshActivity } from "../../provider-refresh-deadline.js";
import { runProviderTurn } from "../provider-runner.js";
import {
  checkProviderLaunchAvailable,
  resolveProviderLaunch,
  type ProviderRuntimeSettings,
  type ResolvedProviderLaunch,
} from "../../provider-launch-config.js";
import { hasImagePathsAttachment, renderPromptAttachmentAsText } from "../../prompt-attachments.js";
import { composeAgentSystemPrompt } from "../../system-prompt.js";
import {
  buildBinaryDiagnosticRows,
  buildCommandResolutionDiagnosticRows,
  formatProviderDiagnostic,
  formatProviderDiagnosticError,
  toDiagnosticErrorMessage,
} from "../diagnostic-utils.js";
import {
  getUserMessageText,
  streamPiHistory,
  type PiCapturedUserMessageEntry,
} from "./history-mapper.js";
import {
  materializeProviderImage,
  renderProviderImageOutputAsAssistantMarkdown,
  type ProviderImageOutput,
} from "../provider-image-output.js";
import { PiCliRuntime } from "./cli-runtime.js";
import {
  createPiExtensionHost,
  piExtensionRuntimeBridge,
  type PiExtensionEventOutput,
} from "./extensions/index.js";
import {
  isRecord,
  optionalString,
  QUESTION_RESPONSE_HEADER,
  resolveAllowedExtensionUiAnswer,
} from "./extension-ui-answer.js";
import { resolveResumeProcessCwd } from "../resume-process-cwd.js";
import {
  formatResumeModelId as modelToId,
  parseResumeModelReference,
  reconcileResumedModel,
} from "../resume-model.js";
import { revertPiConversation } from "./rewind.js";
import {
  copyPiSessionFileWithCwd,
  listPiImportableSessions,
  readPiImportSessionConfig,
} from "./session-descriptor.js";
import { modelDisplayLabel } from "../model-label.js";
import type { PiRuntime, PiRuntimeSession, PiStartSessionInput } from "./runtime.js";
import type {
  PiAgentSessionEvent,
  PiAgentMessage,
  PiImageContent,
  PiModel,
  PiPromptAck,
  PiRpcSlashCommand,
  PiRuntimeEvent,
  PiSessionState,
  PiThinkingLevel,
} from "./rpc-types.js";
import { PiUsagePoller, type PiUsagePollScheduler } from "./usage-poller.js";
import { PiFirstTokenTimer, piReplyStep, piSessionMetrics } from "./metrics.js";
import { type MeasuredStep, measuredTurnMetrics, TurnMeter } from "../turn-metrics.js";
import {
  renderPiPaseoToolsExtensionBridge,
  startPiPaseoToolBridge,
  type PiPaseoToolExtensionConfig,
} from "./host-tools.js";
import type { PaseoToolCatalog } from "../../tools/types.js";
import { createSessionMetricsReporter } from "../metrics.js";
import {
  parsePiSubagentLaunchCommand,
  PiSubagentIndex,
  type PiSubagentUpdate,
} from "./subagent-index.js";
import { normalizePiThinkingOption, supportedPiThinkingLevels } from "./thinking-levels.js";
import {
  mapToolDetail,
  parseToolArgs,
  parseToolResult,
  resolveToolCallName,
  extractTextFromToolResult,
  resolvePiToolMcpIdentity,
  splitPiToolResultImages,
  type PiToolResult,
  type PiTrackedToolCall,
} from "./tool-call-mapper.js";
import { mapPiTodoWrite } from "./todo-mapper.js";

const PI_PROVIDER = "pi";
const PI_PROJECT_TRUST_ARGS = ["--approve"];
const DEFAULT_PI_THINKING_LEVEL: PiThinkingLevel = "medium";
const PI_BINARY_COMMAND = process.env.PI_COMMAND ?? process.env.PI_ACP_PI_COMMAND ?? "pi";
const PASEO_PI_TREE_EXTENSION_COMMAND = "paseo_tree";
const PASEO_PI_CAPTURE_EXTENSION_COMMAND = "paseo_capture_entries";
const PASEO_PI_RELOAD_EXTENSION_COMMAND = "paseo_reload";
// Extension commands Paseo registers for its own bridges. They stay callable through
// runtimeSession.prompt(), but are not user-facing slash commands and must not appear in autocomplete.
const PASEO_PI_INTERNAL_EXTENSION_COMMANDS: ReadonlySet<string> = new Set([
  PASEO_PI_TREE_EXTENSION_COMMAND,
  PASEO_PI_CAPTURE_EXTENSION_COMMAND,
  PASEO_PI_RELOAD_EXTENSION_COMMAND,
]);
const PASEO_PI_REWIND_ENTRY_TYPE = "paseo_rewind";
const PASEO_PI_ENTRY_CAPTURE_MARKER = "PASEO_ENTRY_CAPTURE";
const PASEO_PI_SUBMITTED_USER_ENTRY_MARKER = "PASEO_SUBMITTED_USER_ENTRY";
const PASEO_PI_COMMAND_RESULT_MARKER = "PASEO_COMMAND_RESULT";
const PASEO_PI_SUBAGENT_MARKER = "PASEO_SUBAGENT";
const MAX_PI_STARTUP_SUBAGENT_UPDATES = 256;
const DEFAULT_PI_EXTENSION_RESULT_TIMEOUT_MS = 30_000;
const DEFAULT_PI_RPC_TIMEOUT_MS = 60_000;
const MAX_PI_MCP_ADAPTER_HINTS = 64;
const VOLATILE_PI_SESSION_ENV_KEYS = new Set([
  "PASEO_AGENT_ID",
  "PASEO_AGENT_CWD",
  "PASEO_WORKSPACE_ID",
]);

export const PiProviderOptionsSchema = z
  .object({
    sessionDir: z.string().min(1).optional(),
    rpcTimeoutMs: z.number().int().positive().default(DEFAULT_PI_RPC_TIMEOUT_MS),
    extensionTimeoutMs: z.number().int().positive().default(DEFAULT_PI_EXTENSION_RESULT_TIMEOUT_MS),
  })
  .strict();

const PI_HANDLED_BUILTIN_SLASH_COMMANDS: AgentSlashCommand[] = [
  {
    name: "compact",
    description: "Manually compact the session context",
    argumentHint: "[instructions]",
    kind: "command",
  },
  {
    name: "autocompact",
    description: "Toggle automatic context compaction",
    argumentHint: "[on|off|toggle]",
    kind: "command",
  },
  {
    name: "reload",
    description: "Reload extensions, skills, prompts, themes, and context files",
    argumentHint: "",
    kind: "command",
  },
];

function mapPiCommandKind(source: PiRpcSlashCommand["source"]): AgentSlashCommandKind {
  if (source === "skill") {
    return "skill";
  }
  return "command";
}

function isPaseoInternalExtensionCommand(command: PiRpcSlashCommand): boolean {
  return command.source === "extension" && PASEO_PI_INTERNAL_EXTENSION_COMMANDS.has(command.name);
}

function mapPiSlashCommands(
  commands: readonly PiRpcSlashCommand[],
  handledCommands: readonly AgentSlashCommand[] = PI_HANDLED_BUILTIN_SLASH_COMMANDS,
): AgentSlashCommand[] {
  const mappedCommands = new Map<string, AgentSlashCommand>(
    handledCommands.map((command) => [command.name, { ...command }]),
  );
  for (const command of commands) {
    if (isPaseoInternalExtensionCommand(command)) {
      continue;
    }
    const knownCommand = mappedCommands.get(command.name);
    mappedCommands.set(command.name, {
      name: command.name,
      description: command.description ?? command.source,
      argumentHint: knownCommand?.argumentHint ?? "",
      kind: mapPiCommandKind(command.source),
    });
  }
  return [...mappedCommands.values()];
}

const PI_CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsSessionListing: true,
  supportsDynamicModes: true,
  supportsMcpServers: false,
  supportsNativePaseoTools: true,
  supportsAppendSystemPrompt: true,
  supportsReasoningStream: true,
  supportsToolInvocations: true,
  supportsRewindConversation: true,
  supportsRewindFiles: false,
  supportsRewindBoth: false,
};

const PI_THINKING_OPTIONS: ReadonlyArray<{
  id: PiThinkingLevel;
  label: string;
  description: string;
}> = [
  { id: "off", label: "Off", description: "No extra reasoning" },
  { id: "minimal", label: "Minimal", description: "Light reasoning" },
  { id: "low", label: "Low", description: "Faster reasoning" },
  { id: "medium", label: "Medium", description: "Balanced reasoning" },
  { id: "high", label: "High", description: "Deeper reasoning" },
  { id: "xhigh", label: "XHigh", description: "Very deep reasoning" },
  { id: "max", label: "Max", description: "Extreme reasoning" },
] as const;

export interface PiRpcAgentClientOptions {
  logger: Logger;
  runtimeSettings?: ProviderRuntimeSettings;
  runtime?: PiRuntime;
  usagePollScheduler?: PiUsagePollScheduler;
  lookupLatestRelease?: LatestReleaseLookup;
}

const PI_INSTALL_URL = "https://pi.dev/docs/latest/quickstart";

/** The release `pi update` installs, from the endpoint Pi's own version check reads. */
const lookupLatestPiRelease: LatestReleaseLookup = ({ signal }) =>
  fetchReleaseField({ url: "https://pi.dev/api/latest-version", field: "version", signal });

interface PiPromptPayload {
  text: string;
  images?: PiImageContent[];
}

interface PiPersistenceMetadata {
  cwd?: string;
  model?: string;
  thinkingOptionId?: string;
  modeId?: string;
  systemPrompt?: string;
}

function capabilitiesForClient(): AgentCapabilityFlags {
  return withPiCapabilities(false);
}

function capabilitiesForSession(hasMcpConfig: boolean): AgentCapabilityFlags {
  return withPiCapabilities(hasMcpConfig);
}

interface StartTurnResult {
  turnId: string;
}

interface PiPendingSteerSubmission {
  text: string;
  clientMessageId: string | null;
}

// COMPAT(piSteerFallback): added in v0.5.0, remove after 2027-03-01 once the pi floor
// supports the steer RPC. Older binaries answer with "Unknown command: steer".
function isPiDefinitiveSteerRejection(error: unknown): boolean {
  return toDiagnosticErrorMessage(error) === "Unknown command: steer";
}

function isPiMissingClearQueueRpc(error: unknown): boolean {
  return toDiagnosticErrorMessage(error) === "Unknown command: clear_queue";
}

type PiSessionCleanup = () => void | Promise<void>;

interface PiRpcAgentSessionOptions {
  runtimeSession: PiRuntimeSession;
  config: AgentSessionConfig;
  initialState: PiSessionState;
  startupSubagents: PiStartupSubagentUpdates;
  capabilities: AgentCapabilityFlags;
  currentModeId?: string | null;
  persistedSessionFile?: string;
  paseoToolNames?: ReadonlySet<string>;
  cleanup?: PiSessionCleanup;
  closeAfterHistory?: boolean;
  extensionTimeoutMs?: number;
  logger: Logger;
  usagePollScheduler?: PiUsagePollScheduler;
}

interface PiMcpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

interface PiStartedMcpSession {
  runtimeSession: PiRuntimeSession;
  startupSubagents: PiStartupSubagentUpdates;
  stopStartupCapture: () => void;
  initialState: PiSessionState;
  supportsMcpServers: boolean;
  paseoToolNames?: ReadonlySet<string>;
  cleanup: PiSessionCleanup | undefined;
}

interface PiPaseoExtensionOptions {
  systemPrompt?: string;
  mcpServers?: Record<string, PiMcpServerConfig>;
  paseoTools?: PiPaseoToolExtensionConfig;
}

interface PiTempFile {
  path: string;
  cleanup: () => void;
}

interface PiCapturedEntry extends PiCapturedUserMessageEntry {
  parentId: string | null;
}

interface PendingExtensionResult {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface ExtensionUiMappingOptions {
  provider?: AgentProvider;
  label?: string;
}

interface PiSlashCommandInvocation {
  commandName: string;
  args?: string;
}

type AutoCompactMode = boolean | "toggle" | "unknown";

function parseAutoCompactMode(value: string | undefined): AutoCompactMode {
  const mode = (value ?? "toggle").trim().toLowerCase();
  if (mode === "on" || mode === "true" || mode === "enable" || mode === "enabled") {
    return true;
  }
  if (mode === "off" || mode === "false" || mode === "disable" || mode === "disabled") {
    return false;
  }
  if (mode === "toggle") {
    return "toggle";
  }
  return "unknown";
}

function describePiModelForNotice(model: PiModel | null | undefined): string {
  const id = modelToId(model);
  return id ? `model '${id}'` : "the current model";
}

// An image sent to a text-only model is persisted in history and rejected, so callers emit a file hint instead.
function piModelSupportsImageInput(model: PiModel | null | undefined): boolean {
  return model?.input?.includes("image") === true;
}

async function renderTextOnlyImageHint(image: { data: string; mimeType: string }): Promise<string> {
  try {
    const materialized = await materializeProviderImage({
      data: image.data,
      mimeType: image.mimeType,
    });
    return `[Image available at: ${materialized.path}]`;
  } catch (error) {
    return `[Image attachment omitted: failed to write local file (${toDiagnosticErrorMessage(error)})]`;
  }
}

async function convertPromptInput(
  prompt: AgentPromptInput,
  options: { model: PiModel | null | undefined },
): Promise<PiPromptPayload> {
  if (typeof prompt === "string") {
    return { text: prompt };
  }

  const textParts: string[] = [];
  const images: PiImageContent[] = [];
  const forwardImages = piModelSupportsImageInput(options.model);
  const omitTextOnlyImageHints = !forwardImages && hasImagePathsAttachment(prompt);

  for (const block of prompt) {
    if (block.type === "text") {
      textParts.push(block.text);
      continue;
    }

    if (block.type === "image") {
      if (forwardImages) {
        images.push({
          type: "image",
          data: block.data,
          mimeType: block.mimeType,
        });
      } else if (!omitTextOnlyImageHints) {
        textParts.push(await renderTextOnlyImageHint(block));
      }
      continue;
    }

    textParts.push(renderPromptAttachmentAsText(block));
  }

  const payload: PiPromptPayload = {
    text: textParts.join("\n\n"),
  };
  if (images.length > 0) {
    payload.images = images;
  }
  return payload;
}

function parsePersistenceMetadata(metadata: AgentMetadata | undefined): PiPersistenceMetadata {
  if (!metadata) {
    return {};
  }
  return {
    ...(typeof metadata.cwd === "string" ? { cwd: metadata.cwd } : {}),
    ...(typeof metadata.model === "string" ? { model: metadata.model } : {}),
    ...(typeof metadata.thinkingOptionId === "string"
      ? { thinkingOptionId: metadata.thinkingOptionId }
      : {}),
    ...(typeof metadata.modeId === "string" ? { modeId: metadata.modeId } : {}),
    ...(typeof metadata.systemPrompt === "string" ? { systemPrompt: metadata.systemPrompt } : {}),
  };
}

function resolvePiProjectTrustArgs(
  launchContext: AgentLaunchContext | undefined,
  config: AgentSessionConfig,
): string[] | undefined {
  return launchContext?.approveProjectResources && config.internal !== true
    ? PI_PROJECT_TRUST_ARGS
    : undefined;
}

function buildResumeStartInput(input: {
  resumeConfig: AgentSessionConfig;
  processCwd: string;
  sessionFile: string;
  launchContext: AgentLaunchContext | undefined;
  mcpConfigFile: PiTempFile | null;
  paseoExtension: PiTempFile | null;
  authoritativeConfig?: boolean;
}): PiStartSessionInput {
  return {
    cwd: input.processCwd,
    env: input.launchContext?.env,
    wrap: input.launchContext?.wrap,
    session: input.sessionFile,
    thinkingOptionId:
      normalizePiThinkingOption(input.resumeConfig.thinkingOptionId) ??
      (input.authoritativeConfig ? DEFAULT_PI_THINKING_LEVEL : undefined),
    mcpConfigPath: input.mcpConfigFile?.path,
    extensionPaths: input.paseoExtension ? [input.paseoExtension.path] : undefined,
    extraArgs: resolvePiProjectTrustArgs(input.launchContext, input.resumeConfig),
  };
}

function toPiMcpConfig(config: McpServerConfig): PiMcpServerConfig {
  if (config.type === "stdio") {
    return {
      command: config.command,
      ...(config.args ? { args: config.args } : {}),
      ...(config.env ? { env: config.env } : {}),
    };
  }

  return {
    url: config.url,
    ...(config.headers ? { headers: config.headers } : {}),
  };
}

function toPiMcpAdapterConfig(
  config: McpServerConfig,
): PiMcpServerConfig & { auth?: false; oauth?: false } {
  const piConfig = toPiMcpConfig(config);
  return config.type === "stdio" ? piConfig : { ...piConfig, auth: false, oauth: false };
}

function toPiBuiltinMcpServers(
  servers: Record<string, McpServerConfig>,
): Record<string, PiMcpServerConfig> {
  const piServers: Record<string, PiMcpServerConfig> = {};
  for (const [name, config] of Object.entries(servers)) {
    if (!/^[A-Za-z0-9_-]+$/.test(name)) {
      throw new Error(
        `Pi's built-in MCP cannot register server "${name}": names may only contain letters, digits, "_", and "-".`,
      );
    }
    if (config.type === "sse") {
      throw new Error(
        `Pi's built-in MCP cannot register SSE server "${name}": use streamable HTTP or load pi-mcp-adapter.`,
      );
    }
    piServers[name] = toPiMcpConfig(config);
  }
  return piServers;
}

function preparePiBuiltinMcpServers(servers: Record<string, McpServerConfig>): {
  servers: Record<string, PiMcpServerConfig> | undefined;
  error: unknown;
} {
  try {
    return { servers: toPiBuiltinMcpServers(servers), error: null };
  } catch (error) {
    return { servers: undefined, error };
  }
}

function normalizePiLaunchEnvEntries(
  env: Record<string, string> | undefined,
): Array<[string, string]> {
  if (!env) {
    return [];
  }
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || VOLATILE_PI_SESSION_ENV_KEYS.has(key)) {
      continue;
    }
    entries.push([key, value]);
  }
  entries.sort(([a], [b]) => {
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  });
  return entries;
}

function buildPiMcpAdapterHintKey(input: {
  cwd: string;
  env: Record<string, string> | undefined;
  wrap: readonly [string, ...string[]] | undefined;
  approveProjectResources: boolean;
}): string {
  return JSON.stringify([
    resolvePath(input.cwd),
    normalizePiLaunchEnvEntries(input.env),
    input.wrap ?? null,
    input.approveProjectResources,
  ]);
}

function isPiUnknownMcpConfigError(error: unknown): boolean {
  return /Unknown option:\s*--mcp-config/i.test(toDiagnosticErrorMessage(error));
}

function resolvePiAgentDir(env: Record<string, string> | undefined): string {
  const configured = env?.PI_CODING_AGENT_DIR?.trim() || process.env.PI_CODING_AGENT_DIR?.trim();
  if (!configured) {
    return join(homedir(), ".pi", "agent");
  }
  if (configured === "~") {
    return homedir();
  }
  if (configured.startsWith("~/")) {
    return resolvePath(homedir(), configured.slice(2));
  }
  return resolvePath(configured);
}

function readPiGlobalMcpConfig(env: Record<string, string> | undefined): Record<string, unknown> {
  const globalConfigPath = join(resolvePiAgentDir(env), "mcp.json");
  if (!existsSync(globalConfigPath)) {
    return {};
  }

  let globalConfig: unknown;
  try {
    globalConfig = JSON.parse(readFileSync(globalConfigPath, "utf8")) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`Failed to parse Pi MCP config: ${globalConfigPath}`, { cause: error });
    }
    throw error;
  }
  if (!isRecord(globalConfig)) {
    throw new Error(`Pi MCP config must contain a JSON object: ${globalConfigPath}`);
  }
  return globalConfig;
}

function createPiMcpConfigFile(
  servers: Record<string, McpServerConfig>,
  options?: {
    piGlobalConfigEnv?: Record<string, string>;
  },
): PiTempFile {
  const globalConfig = options?.piGlobalConfigEnv
    ? readPiGlobalMcpConfig(options.piGlobalConfigEnv)
    : {};
  let configuredServers: Record<string, unknown> = {};
  if (isRecord(globalConfig.mcpServers)) {
    configuredServers = globalConfig.mcpServers;
  } else if (isRecord(globalConfig["mcp-servers"])) {
    configuredServers = globalConfig["mcp-servers"];
  }
  const mcpServers: Record<string, unknown> = { ...configuredServers };
  for (const [name, serverConfig] of Object.entries(servers)) {
    mcpServers[name] = toPiMcpAdapterConfig(serverConfig);
  }

  const dir = mkdtempSync(join(tmpdir(), "paseo-pi-mcp-"));
  const filePath = join(dir, "mcp.json");
  const mergedConfig: Record<string, unknown> = { ...globalConfig, mcpServers };
  delete mergedConfig["mcp-servers"];
  writeFileSync(filePath, `${JSON.stringify(mergedConfig, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  return {
    path: filePath,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

async function createPiSessionCopy(sessionFile: string, cwd: string): Promise<PiTempFile> {
  const dir = mkdtempSync(join(tmpdir(), "paseo-pi-session-"));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  const filePath = join(dir, basename(sessionFile));
  try {
    await copyPiSessionFileWithCwd({ sourceFile: sessionFile, targetFile: filePath, cwd });
  } catch (error) {
    cleanup();
    throw error;
  }
  return { path: filePath, cleanup };
}

function createPiPaseoExtensionFile({
  systemPrompt,
  mcpServers = {},
  paseoTools,
}: PiPaseoExtensionOptions): PiTempFile {
  const dir = mkdtempSync(join(tmpdir(), "paseo-pi-extension-"));
  const filePath = join(dir, "paseo-integration.mjs");
  writeFileSync(
    filePath,
    `
	import { existsSync, readFileSync, statSync } from "node:fs";
	import { resolve } from "node:path";

	function decodePayload(encoded) {
	  return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
	}

	function readTextContent(content) {
	  if (typeof content === "string") {
	    return content;
	  }
	  if (!Array.isArray(content)) {
	    return "";
	  }
	  return content
	    .filter((part) => part && part.type === "text" && typeof part.text === "string")
	    .map((part) => part.text)
	    .join("\\n\\n");
	}

	const MAX_WRITE_DIFF_CHARS = 12_000;

	function writeSnapshot(ctx, input) {
	  try {
	    if (!input || typeof input !== "object" || Array.isArray(input)) return;
	    if (typeof input.path !== "string" || typeof input.content !== "string") return;
	    if (/^[~@]/.test(input.path) || input.path.includes("://") || input.content.length > MAX_WRITE_DIFF_CHARS) return;
	    const absolutePath = resolve(ctx.cwd, input.path);
	    if (!existsSync(absolutePath)) return { oldContent: "", absolutePath };
	    const stats = statSync(absolutePath);
	    if (!stats.isFile() || stats.size > MAX_WRITE_DIFF_CHARS * 4) return;
	    const oldContent = readFileSync(absolutePath, "utf8");
	    return oldContent.length <= MAX_WRITE_DIFF_CHARS && !oldContent.includes("\\0")
	      ? { oldContent, absolutePath }
	      : undefined;
	  } catch {
	    // Observing a write must never prevent it from running.
	  }
	}

	function toCapturedUserEntries(entries) {
	  return entries
	    .filter((entry) => entry.type === "message" && entry.message?.role === "user")
	    .map(toCapturedUserEntry);
	}

	function toCapturedUserEntry(entry) {
	  return {
	      id: entry.id,
	      parentId: entry.parentId ?? null,
	      text: readTextContent(entry.message.content),
	    };
	}

	function emitEntryCapture(ctx, reason, requestId) {
	  ctx.ui.notify(
	    "${PASEO_PI_ENTRY_CAPTURE_MARKER} " +
	      JSON.stringify({
	        reason,
	        requestId,
	        // Rewind targets: rows can still show entries that a rewind or compaction left off the branch.
	        treeEntries: toCapturedUserEntries(ctx.sessionManager.getEntries()),
	      }),
	    "info",
	  );
	}

	function emitCommandResult(ctx, requestId, result) {
	  ctx.ui.notify(
	    "${PASEO_PI_COMMAND_RESULT_MARKER} " + JSON.stringify({ requestId, ...result }),
	    result.ok ? "info" : "error",
	  );
	}

	// Subagents are an extension feature, not a Pi core one, so no RPC command can
	// observe them: pi answers get_subagents with "Unknown command". The shared
	// extension bus is the supported seam. The subagents extension publishes one
	// subagents:event per task change, and ui.notify is the only channel an
	// extension has to an RPC client. The task's own event log is dropped and
	// replaced by the single event that caused this publish, so the payload stays
	// a bounded delta instead of resending the whole history on every tick.
	function emitSubagentUpdate(ctx, payload) {
	  const task = payload && payload.task;
	  if (!ctx || !task || typeof task.taskId !== "string") return;
	  ctx.ui.notify(
	    "${PASEO_PI_SUBAGENT_MARKER} " +
	      JSON.stringify({
	        id: task.taskId,
	        kind: task.kind,
	        status: task.status,
	        cwd: task.cwd,
	        model: task.model,
	        effort: task.effort,
	        depth: task.depth,
	        parentTaskId: task.parentTaskId,
	        childSessionId: task.childSessionId,
	        childSessionFile: task.childSessionFile,
	        createdAt: task.createdAt,
	        updatedAt: task.updatedAt,
	        finishedAt: task.finishedAt,
	        metrics: task.metrics,
	        final: task.final,
	        pendingRequest: task.pendingRequest,
	        event: payload.event,
	      }),
	    "info",
	  );
	}

	export default function paseoIntegration(pi) {
	  if (typeof pi.registerMcpServer === "function") {
	    for (const [name, config] of Object.entries(${JSON.stringify(mcpServers)})) {
	      pi.registerMcpServer(name, config);
	    }
	  }
	  ${paseoTools ? renderPiPaseoToolsExtensionBridge(paseoTools) : ""}
	  const submittedUserMessages = [];
	  const writeSnapshots = new Map();
	  ${piExtensionRuntimeBridge}

	  function emitSubmittedUserEntries(ctx) {
	    const entries = ctx.sessionManager.getEntries();
	    for (let index = 0; index < submittedUserMessages.length; index += 1) {
	      const message = submittedUserMessages[index];
	      // Pi assigns the entry ID after message_end, then persists this same message object.
	      // Reference equality preserves the exact association even when another extension edits it.
	      const entry = entries.find(
	        (candidate) => candidate.type === "message" && candidate.message === message,
	      );
	      if (!entry) {
	        continue;
	      }
	      submittedUserMessages.splice(index, 1);
	      index -= 1;
	      ctx.ui.notify(
	        "${PASEO_PI_SUBMITTED_USER_ENTRY_MARKER} " +
	          JSON.stringify({ entry: toCapturedUserEntry(entry) }),
	        "info",
	      );
	    }
	  }

	  // Never pass --append-system-prompt: it replaces Pi's APPEND_SYSTEM.md discovery.
	  ${
      systemPrompt
        ? `// Returning \`systemPrompt\` makes Pi replace the whole prompt for the run and drop the
	  // sections that extensions after this one write, such as Pi's own mcp_servers section.
	  // Pi releases without \`systemPromptOptions\` only accept the whole prompt back.
	  pi.on("before_agent_start", async (event) => {
	    const append = ${JSON.stringify(systemPrompt)};
	    const sections = event.systemPromptOptions?.sections;
	    if (sections) {
	      sections.paseo_system_prompt = append;
	      return undefined;
	    }
	    return { systemPrompt: event.systemPrompt + "\\n\\n" + append };
	  });`
        : ""
    }

	  let uiContext;
	  const pendingSubagentUpdates = [];

	  // The bus handler has no ctx of its own, so the live one is latched at
	  // session_start. Extension load order decides whether that has happened yet:
	  // a session restoring earlier work republishes it immediately, and that can
	  // land before this extension's own session_start. Buffer until there is a ctx.
	  const unsubscribeSubagents = pi.events.on("subagents:event", (payload) => {
	    try {
	      if (!uiContext) {
	        if (pendingSubagentUpdates.length < 100) pendingSubagentUpdates.push(payload);
	        return;
	      }
	      emitSubagentUpdate(uiContext, payload);
	    } catch {
	      // A relay failure must never take down the session that is doing the work.
	    }
	  });

	  pi.on("session_shutdown", async () => {
	    unsubscribeSubagents();
	  });

	  pi.on("session_start", async (_event, ctx) => {
	    uiContext = ctx;
	    for (const payload of pendingSubagentUpdates.splice(0)) {
	      try {
	        emitSubagentUpdate(ctx, payload);
	      } catch {}
	    }
	    emitEntryCapture(ctx, "session_start");
	  });

	  pi.on("tool_call", async (event, ctx) => {
	    // Pi serializes writes to one file, but sibling calls capture their own pre-batch state.
	    if (event.toolName !== "write") return;
	    const snapshot = writeSnapshot(ctx, event.input);
	    if (snapshot) writeSnapshots.set(event.toolCallId, snapshot);
	  });

	  pi.on("tool_result", async (event) => {
	    const snapshot = writeSnapshots.get(event.toolCallId);
	    writeSnapshots.delete(event.toolCallId);
	    if (!snapshot || !existsSync(snapshot.absolutePath)) return;
	    const details = event.details && typeof event.details === "object" ? event.details : {};
	    return { details: { ...details, oldContent: snapshot.oldContent } };
	  });

	  pi.on("turn_end", async () => {
	    writeSnapshots.clear();
	  });

	  pi.on("message_end", async (event) => {
	    if (event.message?.role === "user") {
	      submittedUserMessages.push(event.message);
	    }
	  });

	  pi.on("message_start", async (event, ctx) => {
	    if (event.message?.role === "assistant") {
	      emitSubmittedUserEntries(ctx);
	    }
	  });

	  pi.on("turn_end", async (_event, ctx) => {
	    emitSubmittedUserEntries(ctx);
	    emitEntryCapture(ctx, "turn_end");
	  });

	  pi.registerCommand("${PASEO_PI_RELOAD_EXTENSION_COMMAND}", {
	    description: "Internal Paseo reload bridge",
	    handler: async (_args, ctx) => {
	      await ctx.reload();
	      return;
	    },
	  });

	  pi.registerCommand("${PASEO_PI_CAPTURE_EXTENSION_COMMAND}", {
	    description: "Internal Paseo entry capture bridge",
	    handler: async (args, ctx) => {
	      const payload = decodePayload(args.trim());
	      emitEntryCapture(ctx, "command", payload.requestId);
	    },
	  });

	  pi.registerCommand("${PASEO_PI_TREE_EXTENSION_COMMAND}", {
	    description: "Internal Paseo tree navigation bridge",
	    handler: async (args, ctx) => {
	      const payload = decodePayload(args.trim());
	      try {
	        const result = await ctx.navigateTree(payload.targetId, { summarize: false });
	        // Pi reopens a session at its last entry, so record the rewind on the new branch to keep it.
	        pi.appendEntry("${PASEO_PI_REWIND_ENTRY_TYPE}", { targetId: payload.targetId });
	        emitEntryCapture(ctx, "tree_navigation");
	        emitCommandResult(ctx, payload.requestId, { ok: true, result });
	      } catch (error) {
	        const message = error instanceof Error ? error.message : String(error);
	        emitCommandResult(ctx, payload.requestId, { ok: false, error: message });
	        throw error;
	      }
	    },
	  });
	}
`.trimStart(),
    // MCP server headers and env can carry credentials.
    { encoding: "utf8", mode: 0o600 },
  );
  return {
    path: filePath,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function combineCleanup(
  cleanups: Array<PiSessionCleanup | undefined>,
): PiSessionCleanup | undefined {
  const activeCleanups = cleanups.filter((cleanup): cleanup is PiSessionCleanup =>
    Boolean(cleanup),
  );
  if (activeCleanups.length === 0) {
    return undefined;
  }
  return async () => {
    const results = await Promise.allSettled(activeCleanups.map((cleanup) => cleanup()));
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") {
      throw failed.reason;
    }
  };
}

function isPiMcpAdapterCommand(command: PiRpcSlashCommand): boolean {
  if (command.source !== "extension" || !/^mcp(?::\d+)?$/.test(command.name)) {
    return false;
  }
  if (!command.sourceInfo) {
    return true;
  }
  return JSON.stringify(command.sourceInfo).includes("pi-mcp-adapter");
}

function isPiBuiltinMcpCommand(command: PiRpcSlashCommand): boolean {
  return (
    command.source === "extension" &&
    command.name === "mcp" &&
    command.sourceInfo?.path === "builtin:mcp"
  );
}

function withPiCapabilities(supportsMcpServers: boolean): AgentCapabilityFlags {
  return {
    ...PI_CAPABILITIES,
    supportsMcpServers,
  };
}

function isPiRequestAbortError(error: unknown): boolean {
  if (error instanceof Error && error.name === "AbortError") {
    return true;
  }

  return /\brequest was aborted\b|\babort(ed)?\b/i.test(toDiagnosticErrorMessage(error));
}

function piAssistantText(message: Extract<PiAgentMessage, { role: "assistant" }>): string | null {
  const text = message.content
    .flatMap((part) => {
      if (part.type === "text") {
        return [part.text];
      }
      if (part.type === "thinking") {
        return [part.thinking];
      }
      return [];
    })
    .join("\n\n")
    .trim();
  return text.length > 0 ? text : null;
}

function formatPiErrorMessage(message: Extract<PiAgentMessage, { role: "assistant" }>): string {
  const headline = message.errorMessage?.trim() || "Pi turn failed";
  const details = [
    message.stopReason ? `stopReason=${message.stopReason}` : null,
    message.provider && message.model ? `model=${message.provider}/${message.model}` : null,
    message.responseModel ? `responseModel=${message.responseModel}` : null,
    message.responseId ? `responseId=${message.responseId}` : null,
  ].filter((detail): detail is string => detail !== null);
  const partialText = piAssistantText(message);
  if (partialText) {
    details.push(`partial=${JSON.stringify(partialText.slice(0, 500))}`);
  }
  return details.length > 0 ? `${headline} (${details.join(", ")})` : headline;
}

function latestPiErrorMessage(messages: PiAgentMessage[]): string | null {
  const latestAssistant = messages.findLast((message) => message.role === "assistant");
  if (!latestAssistant || !latestAssistant.errorMessage?.trim()) {
    return null;
  }
  return formatPiErrorMessage(latestAssistant);
}

function isPiAbortedTerminalResponse(messages: PiAgentMessage[]): boolean {
  const latestAssistant = messages.findLast((message) => message.role === "assistant");
  return latestAssistant?.stopReason?.toLowerCase() === "aborted";
}

function toNotificationLevel(value: unknown): "info" | "warning" | "error" {
  if (value === "info" || value === "warning" || value === "error") {
    return value;
  }
  return "info";
}

function parseExtensionMarkerPayload(
  message: string,
  marker: string,
): Record<string, unknown> | null {
  const prefix = `${marker} `;
  if (!message.startsWith(prefix)) {
    return null;
  }
  try {
    const parsed = JSON.parse(message.slice(prefix.length)) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parsePiSubagentMarker(message: string): { update: PiSubagentUpdate | null } | null {
  const payload = parseExtensionMarkerPayload(message, PASEO_PI_SUBAGENT_MARKER);
  if (!payload) return null;
  return {
    update: typeof payload.id === "string" ? (payload as unknown as PiSubagentUpdate) : null,
  };
}

class PiStartupSubagentUpdates {
  readonly updates: PiSubagentUpdate[] = [];
  private overflowLogged = false;

  constructor(private readonly logger: Logger) {}

  push(update: PiSubagentUpdate): void {
    if (this.updates.length === MAX_PI_STARTUP_SUBAGENT_UPDATES) {
      if (!this.overflowLogged) {
        this.overflowLogged = true;
        this.logger.warn(
          { limit: MAX_PI_STARTUP_SUBAGENT_UPDATES },
          "Pi startup subagent buffer overflow",
        );
      }
      // Keep later updates, which can settle a child discovered earlier.
      this.updates.shift();
    }
    this.updates.push(update);
  }

  capture(event: PiRuntimeEvent): void {
    if (!isExtensionUiRequestEvent(event) || event.method !== "notify") return;
    const message = optionalString(event.message);
    if (!message) return;
    const marker = parsePiSubagentMarker(message);
    if (marker?.update) this.push(marker.update);
  }
}

function parseCapturedEntries(value: unknown): PiCapturedEntry[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry): PiCapturedEntry[] => {
    if (!isRecord(entry)) {
      return [];
    }
    const id = optionalString(entry.id)?.trim();
    const text = optionalString(entry.text);
    if (!id || text === undefined) {
      return [];
    }
    const parentId = entry.parentId === null ? null : optionalString(entry.parentId)?.trim();
    return [
      {
        id,
        parentId: parentId || null,
        text,
      },
    ];
  });
}

function isOptionalInputPlaceholder(placeholder: string | undefined): boolean {
  return /\boptional\b|\bskip\b/i.test(placeholder ?? "");
}

function getInputQuestionTitle(title: string | undefined, placeholder: string | undefined): string {
  if (!isOptionalInputPlaceholder(placeholder)) {
    return title ?? "Enter a value";
  }
  if (/\bcomment\b/i.test(`${title ?? ""}\n${placeholder ?? ""}`)) {
    return "Optional comment";
  }
  return "Optional response";
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function mapExtensionUiRequestToPermission(
  event: Extract<PiRuntimeEvent, { type: "extension_ui_request" }>,
  options: ExtensionUiMappingOptions = {},
): AgentPermissionRequest | null {
  const provider = options.provider ?? PI_PROVIDER;
  const label = options.label ?? "Pi";
  switch (event.method) {
    case "select": {
      const selectOptions = readStringArray(event.options);
      return buildExtensionUiQuestionPermission(event, {
        provider,
        label,
        question: optionalString(event.title) ?? "Select an option",
        options: selectOptions,
        multiSelect: false,
      });
    }
    case "input": {
      const placeholder = optionalString(event.placeholder);
      const title = optionalString(event.title);
      const allowEmpty = isOptionalInputPlaceholder(placeholder);
      return buildExtensionUiQuestionPermission(event, {
        provider,
        label,
        question: getInputQuestionTitle(title, placeholder),
        options: [],
        multiSelect: false,
        ...(placeholder ? { placeholder } : {}),
        ...(allowEmpty ? { allowEmpty: true, dismissLabel: "Skip" } : {}),
      });
    }
    case "editor":
      return buildExtensionUiQuestionPermission(event, {
        provider,
        label,
        question: optionalString(event.title) ?? "Edit text",
        options: [],
        multiSelect: false,
      });
    case "confirm":
      return buildExtensionUiQuestionPermission(event, {
        provider,
        label,
        question: [optionalString(event.title), optionalString(event.message)]
          .filter(Boolean)
          .join("\n\n"),
        options: ["Yes", "No"],
        multiSelect: false,
      });
    default:
      return null;
  }
}

function isExtensionUiRequestEvent(
  event: PiRuntimeEvent,
): event is Extract<PiRuntimeEvent, { type: "extension_ui_request" }> {
  return event.type === "extension_ui_request" && typeof event.id === "string";
}

function extensionUiText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = stripAnsi(value).trim();
  return text || undefined;
}

function extensionUiLines(value: unknown): string[] {
  return Array.isArray(value)
    ? value.flatMap((line) => {
        const text = extensionUiText(line);
        return text ? [text] : [];
      })
    : [];
}

type BackgroundWorkStatus = "active" | "waiting" | "completed" | "failed" | "orphaned" | "canceled";

interface BackgroundWorkRow {
  key: string;
  id: string;
  name: string;
  kind: "subagent" | "shell";
  occurrence: number;
  status: BackgroundWorkStatus;
  turnCount?: number;
  lines: string[];
}

interface BackgroundWorkRun {
  generation: number;
  status: BackgroundWorkStatus;
  turnCount?: number;
  name: string;
  text: string;
}

const BACKGROUND_WORK_HEADER = /^(?:Background work|[●○]\s+Agents\s+—\s+.+|Agents\s+—\s+.+)$/;
const BACKGROUND_WORK_TREE_PREFIX = "[├└](?:─)?\\s+";
const BACKGROUND_WORK_AGENT_ROW = new RegExp(
  `^(?:${BACKGROUND_WORK_TREE_PREFIX})?(↳|❔|○|◐|◆|✓|✗|∙|⊘)\\s+([A-Za-z0-9][A-Za-z0-9_-]{0,63})(?::(?:\\s|$).*)?$`,
);
const BACKGROUND_WORK_SHELL_ROW = new RegExp(
  `^(?:${BACKGROUND_WORK_TREE_PREFIX})?(↳|○|◐|✓|✗|⊘)\\s+shell\\s+([A-Za-z0-9_-]+)\\s+·(?:\\s|$).*$`,
);
const BACKGROUND_WORK_CONTINUATION = /^(?:\s|│)/;
const BACKGROUND_WORK_HIDDEN_ROW = /^(?:…\s+\d+\s+more\s+—.*|\+\d+\s+more(?:\s+·.*)?)$/;
const BACKGROUND_WORK_TREE_DECORATION = /^(?:[├└]─?|│)\s*/;

function backgroundWorkStatus(glyph: string): BackgroundWorkStatus {
  switch (glyph) {
    case "❔":
    case "◆":
      return "waiting";
    case "✓":
      return "completed";
    case "✗":
      return "failed";
    case "∙":
      return "orphaned";
    case "⊘":
      return "canceled";
    default:
      return "active";
  }
}

function backgroundWorkDisplayName(
  id: string,
  kind: "subagent" | "shell",
  lines: string[],
): string {
  if (kind === "shell") return `shell ${id}`;
  const taskName = id
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => `${part[0]!.toUpperCase()}${part.slice(1)}`)
    .join(" ");
  const stats = lines
    .slice(1)
    .find((line) => line.includes("·"))
    ?.trim()
    .split("·");
  const modelReference = stats?.[0]?.trim();
  const effort = stats
    ?.map((part) => part.trim().toLowerCase())
    .find((part) => ["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(part));
  if (!modelReference?.includes("/") || !effort) return taskName || id;
  // Pi model IDs encode decimal versions with hyphens (for example,
  // claude-haiku-4-5). Preserve the numeric separator before humanizing words.
  const model = modelReference
    .split("/")
    .at(-1)!
    .replace(/(\d)-(\d)(?!\d)/g, "$1.$2")
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => (/^gpt$/i.test(part) ? "GPT" : `${part[0]!.toUpperCase()}${part.slice(1)}`))
    .join(" ");
  const effortLabel = `${effort[0]!.toUpperCase()}${effort.slice(1)}`;
  return `${taskName || id} • ${model} (${effortLabel})`;
}

function parseBackgroundWorkRows(
  value: unknown,
): { rows: BackgroundWorkRow[]; otherLines: string[] } | null {
  if (!Array.isArray(value)) return null;
  const lines = value.flatMap((line) => {
    if (typeof line !== "string") return [];
    const text = stripAnsi(line).trimEnd();
    return text.trim() ? [text] : [];
  });
  if (!BACKGROUND_WORK_HEADER.test(lines[0]?.trim() ?? "")) return null;

  const rows: BackgroundWorkRow[] = [];
  const otherLines: string[] = [];
  const shellOccurrences = new Map<string, number>();
  for (let index = 1; index < lines.length; ) {
    const line = lines[index]!;
    const agentMatch = line.match(BACKGROUND_WORK_AGENT_ROW);
    const shellMatch = line.match(BACKGROUND_WORK_SHELL_ROW);
    const match = agentMatch ?? shellMatch;
    const block = [line];
    index += 1;
    while (index < lines.length && BACKGROUND_WORK_CONTINUATION.test(lines[index]!)) {
      block.push(lines[index]!);
      index += 1;
    }
    if (!match) {
      otherLines.push(...block.map((entry) => entry.replace(BACKGROUND_WORK_TREE_DECORATION, "")));
      continue;
    }
    const hiddenLines = block.filter((entry) => BACKGROUND_WORK_HIDDEN_ROW.test(entry.trimStart()));
    const rowLines = block
      .filter((entry) => !hiddenLines.includes(entry))
      .map((entry) => entry.replace(BACKGROUND_WORK_TREE_DECORATION, "  "));
    otherLines.push(...hiddenLines);
    const turnMatch = rowLines
      .slice(1)
      .join(" ")
      .match(/\b(\d+)\s+turns?\b/);
    const glyph = match[1]!;
    const id = match[2]!;
    const kind = shellMatch ? "shell" : "subagent";
    const occurrence = kind === "shell" ? (shellOccurrences.get(id) ?? 0) + 1 : 1;
    if (kind === "shell") shellOccurrences.set(id, occurrence);
    rows.push({
      key: `${kind}:${id}${occurrence > 1 ? `:${occurrence}` : ""}`,
      id,
      name: backgroundWorkDisplayName(id, kind, rowLines),
      kind,
      occurrence,
      status: backgroundWorkStatus(glyph),
      ...(turnMatch ? { turnCount: Number(turnMatch[1]) } : {}),
      lines: rowLines,
    });
  }
  return { rows, otherLines };
}

function advanceBackgroundWorkRun(
  previous: BackgroundWorkRun | undefined,
  row: BackgroundWorkRow,
  text: string,
): BackgroundWorkRun {
  const resumed = previous !== undefined && previous.status !== "active" && row.status === "active";
  return {
    // Internal model turns are ordinary progress within one visible run. Only
    // create a later timeline row when the task visibly resumes from a
    // non-active state; widget clears use a separate epoch boundary.
    generation: previous ? previous.generation + (resumed ? 1 : 0) : 1,
    status: row.status,
    turnCount: row.turnCount ?? previous?.turnCount,
    name: row.name.includes(" • ") ? row.name : (previous?.name ?? row.name),
    text,
  };
}

function backgroundWorkRunChanged(
  previous: BackgroundWorkRun | undefined,
  run: BackgroundWorkRun,
): boolean {
  return (
    previous?.generation !== run.generation ||
    previous.status !== run.status ||
    previous.text !== run.text
  );
}

function backgroundWorkTimelineItem(
  row: BackgroundWorkRow,
  run: BackgroundWorkRun,
  incarnation: string,
  epoch: number,
): Extract<AgentTimelineItem, { type: "tool_call" }> {
  const common = {
    type: "tool_call" as const,
    callId: `pi-background-work:${incarnation}:${epoch}:${row.key}:run:${run.generation}`,
    name: run.name,
    detail: { type: "plain_text" as const, text: run.text, icon: "sparkles" as const },
    metadata: {
      source: "pi_extension_ui",
      method: "setWidget",
      widgetKey: "background-work",
      backgroundWorkKind: row.kind,
      backgroundWorkId: row.id,
      backgroundWorkOccurrence: row.occurrence,
      runGeneration: run.generation,
      backgroundWorkStatus: row.status,
    },
  };
  if (row.status === "active") return { ...common, status: "running", error: null };
  if (row.status === "failed") {
    return { ...common, status: "failed", error: run.text };
  }
  if (row.status === "canceled" || row.status === "orphaned") {
    return { ...common, status: "canceled", error: null };
  }
  // Waiting is a settled run segment: answering the question starts a fresh
  // call ID. Completed work naturally settles the same way.
  return { ...common, status: "completed", error: null };
}

function backgroundWorkOtherItem(
  lines: string[],
  incarnation: string,
  epoch: number,
): Extract<AgentTimelineItem, { type: "tool_call" }> {
  return {
    type: "tool_call",
    callId: `pi-background-work:${incarnation}:${epoch}:other`,
    name: "Background work",
    status: "completed",
    error: null,
    detail: { type: "plain_text", text: lines.join("\n"), icon: "sparkles" },
    metadata: { source: "pi_extension_ui", method: "setWidget" },
  };
}

function extensionUiCallId(method: string, event: Record<string, unknown>): string {
  const keyedId = method === "setWidget" ? extensionUiText(event.widgetKey) : undefined;
  return keyedId
    ? `pi-extension-ui:keyed:${method}:${keyedId}`
    : `pi-extension-ui:event:${event.id}`;
}

function extensionUiName(value: string): string {
  const normalized = value.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  return normalized ? normalized[0]!.toUpperCase() + normalized.slice(1) : "Update";
}

function mapExtensionUiSideEffect(
  event: Extract<PiRuntimeEvent, { type: "extension_ui_request" }>,
): Extract<AgentTimelineItem, { type: "tool_call" }> | null {
  let name: string;
  let text: string | undefined;

  switch (event.method) {
    case "setWidget": {
      const key = extensionUiText(event.widgetKey) ?? "update";
      const lines = extensionUiLines(event.widgetLines);
      name = extensionUiName(key);
      text = lines.length > 0 ? lines.join("\n") : "Cleared";
      break;
    }
    case "setTitle":
      name = "Session title";
      text = extensionUiText(event.title) ?? "Cleared";
      break;
    case "set_editor_text":
      name = "Editor draft";
      text = extensionUiText(event.text) ?? "Cleared";
      break;
    default:
      return null;
  }

  return {
    type: "tool_call",
    callId: extensionUiCallId(event.method, event),
    name,
    status: "completed",
    error: null,
    detail: { type: "plain_text", text, icon: "sparkles" },
    metadata: { source: "pi_extension_ui", method: event.method },
  };
}

const PI_STREAM_RETRY_IDENTITY = {
  name: "pi_retry",
  source: "pi_stream_retry",
  callIdPrefix: "pi-retry",
} as const;

function isProcessExitEvent(
  event: PiRuntimeEvent,
): event is Extract<PiRuntimeEvent, { type: "process_exit" }> {
  return event.type === "process_exit" && typeof event.error === "string";
}

function isPiAgentSessionEvent(event: PiRuntimeEvent): event is PiAgentSessionEvent {
  switch (event.type) {
    case "thinking_level_changed":
      return typeof event.level === "string" && normalizePiThinkingOption(event.level) !== null;
    case "agent_start":
    case "turn_start":
    case "message_start":
    case "message_end":
    case "tool_execution_start":
    case "tool_execution_update":
    case "tool_execution_end":
    case "compaction_start":
    case "compaction_end":
    case "agent_end":
    case "agent_settled":
    case "auto_retry_start":
    case "auto_retry_end":
      return true;
    case "message_update":
      return (
        isRecord(event.assistantMessageEvent) &&
        typeof event.assistantMessageEvent.type === "string"
      );
    default:
      return false;
  }
}

function buildExtensionUiQuestionPermission(
  event: Extract<PiRuntimeEvent, { type: "extension_ui_request" }>,
  input: {
    provider: AgentProvider;
    label: string;
    question: string;
    options: string[];
    multiSelect: boolean;
    placeholder?: string;
    allowEmpty?: boolean;
    dismissLabel?: string;
  },
): AgentPermissionRequest {
  return {
    id: event.id,
    provider: input.provider,
    name: `${input.label} ${event.method}`,
    kind: "question",
    title: input.question,
    input: {
      questions: [
        {
          question: input.question,
          header: QUESTION_RESPONSE_HEADER,
          options: input.options.map((label) => ({ label })),
          multiSelect: input.multiSelect,
          ...(input.placeholder ? { placeholder: input.placeholder } : {}),
          ...(input.allowEmpty ? { allowEmpty: true } : {}),
          ...(input.dismissLabel ? { dismissLabel: input.dismissLabel } : {}),
        },
      ],
    },
    metadata: {
      extensionUiMethod: event.method,
      answerHeader: QUESTION_RESPONSE_HEADER,
    },
  };
}

function buildExtensionUiResponse(
  request: AgentPermissionRequest,
  response: AgentPermissionResponse,
): { value?: string; confirmed?: boolean; cancelled?: boolean } {
  if (response.behavior === "deny") {
    return { cancelled: true };
  }

  const method = optionalString(request.metadata?.extensionUiMethod);
  const answer = resolveAllowedExtensionUiAnswer(request, response);

  if (method === "confirm") {
    return { confirmed: /^yes$/i.test(answer.trim()) };
  }
  return { value: answer };
}

function resolvePiThinkingConfig(
  model: PiModel,
): Pick<AgentModelDefinition, "thinkingOptions" | "defaultThinkingOptionId"> {
  if (!model.reasoning) {
    return { thinkingOptions: undefined, defaultThinkingOptionId: undefined };
  }

  const supportedOptions = PI_THINKING_OPTIONS.filter((option) => {
    const mapped = model.thinkingLevelMap?.[option.id];
    if (mapped === null) {
      return false;
    }
    if (option.id === "xhigh" || option.id === "max") {
      return mapped !== undefined;
    }
    return true;
  });
  const defaultIndex = PI_THINKING_OPTIONS.findIndex(
    (option) => option.id === DEFAULT_PI_THINKING_LEVEL,
  );
  // Pi clamps upward first, then falls back to the highest remaining lower level.
  const higherDefault = supportedOptions.find(
    (option) => PI_THINKING_OPTIONS.indexOf(option) >= defaultIndex,
  );
  const defaultOption = higherDefault ?? supportedOptions.at(-1);
  const defaultThinkingOptionId = defaultOption?.id ?? "off";
  return {
    thinkingOptions: supportedOptions.map((option) => {
      const mappedOption: AgentSelectOption = {
        id: option.id,
        label: option.label,
        description: option.description,
      };
      if (option.id === defaultThinkingOptionId) {
        mappedOption.isDefault = true;
      }
      return mappedOption;
    }),
    defaultThinkingOptionId,
  };
}

function mapPiModel(model: PiModel, provider: AgentProvider): AgentModelDefinition {
  const { thinkingOptions, defaultThinkingOptionId } = resolvePiThinkingConfig(model);
  return {
    provider,
    id: `${model.provider}/${model.id}`,
    label: modelDisplayLabel(model),
    description: `${model.provider}/${model.id}`,
    metadata: {
      provider: model.provider,
      modelId: model.id,
    },
    thinkingOptions,
    defaultThinkingOptionId,
  };
}

function createRuntime(
  logger: Logger,
  runtimeSettings: ProviderRuntimeSettings | undefined,
  requestTimeoutMs: number,
): PiRuntime {
  return new PiCliRuntime({
    logger,
    runtimeSettings,
    command: [PI_BINARY_COMMAND],
    commandsRpcName: "get_commands",
    requestTimeoutMs,
  });
}

interface ActivePiToolCall {
  callId: string;
  /** The call whose timeline row covers this one: itself, or the outermost call that led to it. */
  rowCallId: string;
  toolCall: PiTrackedToolCall;
}

function isNested(call: ActivePiToolCall): boolean {
  return call.rowCallId !== call.callId;
}

export class PiRpcAgentSession implements AgentSession {
  readonly provider: AgentProvider;
  readonly capabilities: AgentCapabilityFlags;

  private readonly subscribers = new Set<(event: AgentStreamEvent) => void>();
  private readonly activeToolCalls = new Map<string, ActivePiToolCall>();
  private lastTodoItem: Extract<AgentTimelineItem, { type: "todo" }> | null = null;
  private readonly subagentIndex = new PiSubagentIndex();
  private startupSubagents: PiStartupSubagentUpdates | null;
  private readonly pendingExtensionUiRequests = new Map<string, AgentPermissionRequest>();
  private readonly backgroundWorkIncarnation = randomUUID();
  private backgroundWorkEpoch = 1;
  private backgroundWorkVisible = false;
  private readonly backgroundWorkRuns = new Map<string, BackgroundWorkRun>();
  private backgroundWorkOtherText: string | null = null;
  private readonly extensionHost: ReturnType<typeof createPiExtensionHost>;
  private activeTurnId: string | null = null;
  private activeClientMessageId: string | null = null;
  private activeAssistantMessageId: string | null = null;
  private reasoningSequence = 0;
  private readonly activeAssistantContent = new MessageContentStream();
  private readonly streamRetry = new StreamRetryTracker(PI_STREAM_RETRY_IDENTITY);
  private activeTurnStarted = false;
  private activeTurnStartedEmitted = false;
  // A run Pi starts by itself (extension message, process exit notice, answered ask) has no
  // Paseo turn. This id names it, so the manager can steer it like a Paseo turn.
  private autonomousTurnId: string | null = null;
  private pendingSettledMessages: PiAgentMessage[] | null = null;
  private activeNoTurnPromptText: string | null = null;
  private readonly pendingNoTurnOutputs: Array<{ turnId: string; message: string }> = [];
  private readonly pendingNoTurnUiItems: Array<{ turnId: string; item: AgentTimelineItem }> = [];
  private activePromptRequestId: string | null = null;
  // Pi answers `prompt` only after extension preflight (input handlers, the compaction check and
  // before_agent_start), and a prompt is sent only after manual compaction ends, so events can
  // arrive for a turn whose prompt is still unanswered.
  private promptPreflight: { turnId: string; sawCustomMessage: boolean } | null = null;
  private readonly pendingPromptResults = new Map<string, boolean>();
  private readonly pendingSteerSubmissions: PiPendingSteerSubmission[] = [];
  currentLeafOverrideId: string | null | undefined;
  private readonly treeUserEntriesById = new Map<string, PiCapturedEntry>();
  private readonly pendingExtensionResults = new Map<string, PendingExtensionResult>();
  private compactionPromise: Promise<void> | null = null;
  private outOfBandCompactionEmit: ((event: AgentStreamEvent) => void) | null = null;
  private outOfBandCompactionStarted = false;
  private outOfBandCompactionCompleted = false;
  private commandCache: AgentSlashCommand[] | null = null;
  private extensionCommandNames = new Set<string>();
  private state: PiSessionState;
  // `runId` is forward-compatible protocol metadata only. Current Pi RPC omits
  // it, so lifecycle authority remains causally ordered agent_end → agent_settled.
  // When a future Pi sends IDs on both events, reject a mismatched settlement.
  private pendingSettlement: {
    turnId: string | undefined;
    messages: PiAgentMessage[];
    piRunId?: string;
  } | null = null;
  private readonly currentModeId: string | null;
  private readonly logger: Logger;
  private readonly usagePoller: PiUsagePoller;
  private readonly turnMeter = new TurnMeter();
  private readonly firstToken = new PiFirstTokenTimer();
  private lastReply: MeasuredStep | null = null;
  private readonly reportSessionMetrics = createSessionMetricsReporter((metrics) =>
    this.emit({ type: "session_metrics_updated", provider: this.provider, metrics }),
  );
  private closed = false;
  private runtimeExit: "unexpected" | "stopped" | null = null;
  // Pi reports an aborted OpenAI Responses stream before the abort RPC resolves.
  // Identifies the turn an in-flight interrupt() targets so late aborted
  // terminal responses are suppressed instead of surfacing as failures.
  private interruptingTurnId: string | null = null;
  // Autonomous runs have no Paseo turn ID. Retain their terminal errors until
  // the nonblocking abort promise settles.
  private interruptingTurn: { error: string | null } | null = null;
  // Abort RPC still settling inside pi after interrupt() already acknowledged.
  // Runtime mutations that need an idle pi (startTurn, rewind) await it so they
  // cannot talk to the dying run; abortGeneration invalidates pending starts
  // when a second stop lands during the settle window.
  private abortInFlight: Promise<void> | null = null;
  private abortGeneration = 0;
  private interruptedTerminalError: { turnId: string; error: string } | null = null;
  private readonly closeController = new AbortController();
  private readonly pendingExtensionHydrations = new Set<Promise<void>>();
  private pendingOutput: Promise<void> | null = null;

  private readonly usageSessionKey = randomUUID();

  usageSession() {
    const env = this.runtimeSession.environment;
    if (this.closed) return null;
    return {
      provider: "pi",
      model: modelToId(this.state.model) ?? undefined,
      env,
      sessionKey: this.usageSessionKey,
    };
  }

  constructor(options: PiRpcAgentSessionOptions) {
    this.runtimeSession = options.runtimeSession;
    this.config = options.config;
    this.state = options.initialState;
    this.config.thinkingOptionId = this.state.thinkingLevel;
    this.capabilities = options.capabilities;
    this.provider = PI_PROVIDER;
    this.currentModeId = options.currentModeId ?? null;
    this.persistedSessionFile = options.persistedSessionFile;
    this.paseoToolNames = options.paseoToolNames;
    this.cleanup = options.cleanup;
    this.closeAfterHistory = options.closeAfterHistory ?? false;
    this.startupSubagents = this.closeAfterHistory ? null : options.startupSubagents;
    this.extensionTimeoutMs = options.extensionTimeoutMs ?? DEFAULT_PI_EXTENSION_RESULT_TIMEOUT_MS;
    this.logger = options.logger;
    this.extensionHost = createPiExtensionHost(
      this.logger,
      undefined,
      undefined,
      this.mcpServerNames(),
    );
    this.extensionHost.follow((event) => {
      if (!this.closeController.signal.aborted) this.emit(event);
    });
    this.usagePoller = new PiUsagePoller({
      scheduler: options.usagePollScheduler,
      readStats: () => this.runtimeSession.getSessionStats(),
      onUsage: (usage, turnId, stats) => {
        this.emit({
          type: "usage_updated",
          provider: this.provider,
          usage,
          ...(turnId === undefined ? {} : { turnId }),
        });
        this.reportSessionMetrics(piSessionMetrics(stats, this.lastReply));
      },
      onPollError: (error) => {
        this.logger.debug({ err: error }, "Pi context usage poll failed");
      },
    });

    this.runtimeSession.onEvent((event) => {
      this.handleRuntimeEvent(event);
    });
  }

  private readonly runtimeSession: PiRuntimeSession;
  private readonly config: AgentSessionConfig;
  private readonly persistedSessionFile?: string;
  private readonly paseoToolNames?: ReadonlySet<string>;
  private readonly cleanup?: PiSessionCleanup;
  private readonly closeAfterHistory: boolean;
  private readonly extensionTimeoutMs: number;

  get id(): string | null {
    return this.state.sessionId;
  }

  async run(prompt: AgentPromptInput, options?: AgentRunOptions): Promise<AgentRunResult> {
    return runProviderTurn({
      prompt,
      runOptions: options,
      startTurn: (p, o) => this.startTurn(p, o),
      subscribe: (callback) => this.subscribe(callback),
      getSessionId: () => this.state.sessionId,
      reduceFinalText: ({ current, item }) =>
        item.type === "assistant_message" ? `${current}${item.text}` : current,
    });
  }

  async startTurn(prompt: AgentPromptInput, options?: AgentRunOptions): Promise<StartTurnResult> {
    this.requireRuntimeForPrompt();
    const abortGeneration = this.abortGeneration;
    if (this.abortInFlight) {
      // A rejected abort propagates here so the turn fails visibly instead of
      // steering onto a run whose cancellation was lost.
      await this.abortInFlight;
    }
    if (abortGeneration !== this.abortGeneration) {
      throw new Error("Turn was canceled before it could start");
    }
    this.requireRuntimeForPrompt();
    if (this.activeTurnId) {
      throw new Error("A Pi turn is already active");
    }

    const turnId = randomUUID();
    this.activeTurnId = turnId;
    this.turnMeter.begin(Date.now());
    this.usagePoller.startTurn();
    this.activeClientMessageId = options?.clientMessageId ?? null;
    this.activeAssistantMessageId = null;
    this.activeAssistantContent.reset();
    this.activeTurnStarted = false;
    this.activeTurnStartedEmitted = false;
    this.autonomousTurnId = null;
    this.pendingSettledMessages = null;
    this.activePromptRequestId = null;
    this.pendingSteerSubmissions.length = 0;
    this.clearNoTurnBuffers();
    // tryHandleOutOfBand decides synchronously, so learn the extension commands before a
    // slash command can arrive mid-turn.
    void this.runtimeSession.getCommands().then(
      (commands) => this.rememberExtensionCommands(commands),
      () => undefined,
    );
    const payload = await convertPromptInput(prompt, { model: this.state.model });
    if (this.closed) throw new Error("Pi session is closed");
    if (this.activeTurnId !== turnId) return { turnId };
    this.activeNoTurnPromptText = payload.text;

    void (async () => {
      try {
        const preflight = { turnId, sawCustomMessage: false };
        this.promptPreflight = preflight;
        let ack: PiPromptAck;
        try {
          if (this.compactionPromise) {
            // Pi RPC rejects prompts until the manual compaction request settles.
            await this.compactionPromise.catch(() => undefined);
            const turnCanceled =
              this.closed || this.activeTurnId !== turnId || this.interruptingTurnId === turnId;
            if (turnCanceled) {
              return;
            }
          }
          ack = await this.runtimeSession.prompt(payload.text, payload.images);
        } finally {
          if (this.promptPreflight === preflight) this.promptPreflight = null;
        }
        this.activePromptRequestId = ack.requestId ?? null;
        const correlatedResult = ack.requestId
          ? this.pendingPromptResults.get(ack.requestId)
          : undefined;
        if (ack.requestId) {
          this.pendingPromptResults.delete(ack.requestId);
        }
        const agentInvoked = correlatedResult ?? ack.agentInvoked;
        if (agentInvoked === false) {
          await this.completeNoTurnPrompt(turnId);
          return;
        }
        // A custom message or a handled acknowledgment can precede a run started by the extension.
        if (
          agentInvoked === undefined &&
          (preflight.sawCustomMessage ||
            ack.handledByExtension ||
            this.parseSlashCommandInput(payload.text) !== null)
        ) {
          await this.completePromptIfHandledWithoutTurn(turnId);
        }
      } catch (error) {
        if (this.closed || this.activeTurnId !== turnId) {
          return;
        }
        this.flushActiveAssistantContent(turnId);
        this.usagePoller.stopTurn();
        this.activeTurnId = null;
        this.pendingSettlement = null;
        this.activeClientMessageId = null;
        this.activeTurnStarted = false;
        this.activeTurnStartedEmitted = false;
        this.autonomousTurnId = null;
        this.pendingSettledMessages = null;
        this.activeAssistantMessageId = null;
        this.pendingSteerSubmissions.length = 0;
        this.clearNoTurnBuffers();
        const aborted = isPiRequestAbortError(error);
        this.settleStreamRetry(
          aborted
            ? { status: "canceled" }
            : { status: "failed", error: toDiagnosticErrorMessage(error) },
          turnId,
        );
        if (aborted) {
          this.emit({
            type: "turn_canceled",
            provider: this.provider,
            turnId,
            reason: toDiagnosticErrorMessage(error),
          });
          return;
        }
        this.emit({
          type: "turn_failed",
          provider: this.provider,
          turnId,
          error: toDiagnosticErrorMessage(error),
        });
      }
    })();

    return { turnId };
  }

  async steerActiveTurn(
    prompt: AgentPromptInput,
    options: SteerActiveTurnOptions,
  ): Promise<SteerResult> {
    if (this.closed || this.currentTurnIdForEvent() !== options.expectedTurnId) {
      return { status: "unavailable" };
    }
    const payload = await convertPromptInput(prompt, { model: this.state.model });
    if (this.closed || this.currentTurnIdForEvent() !== options.expectedTurnId)
      return { status: "unavailable" };
    // Pi rejects steer RPCs that are extension commands, so slash inputs keep the
    // interrupt-and-replace fallback where they can run directly.
    if (this.parseSlashCommandInput(payload.text)) {
      return { status: "unavailable" };
    }

    try {
      await this.runtimeSession.steer(payload.text, payload.images);
    } catch (error) {
      if (isPiDefinitiveSteerRejection(error)) {
        return { status: "unavailable" };
      }
      throw error;
    }
    // The steer is already queued inside pi; if the turn moved on meanwhile its fate
    // is ambiguous, so surface it instead of replacing the wrong turn.
    if (this.closed || this.currentTurnIdForEvent() !== options.expectedTurnId) {
      return { status: "unavailable" };
    }
    this.pendingSteerSubmissions.push({
      text: payload.text,
      clientMessageId: options.clientMessageId ?? null,
    });
    if (options.clearPendingPermissions) {
      await this.clearPendingPermissionsForSteer();
    }
    return { status: "accepted" };
  }

  private async clearPendingPermissionsForSteer(): Promise<void> {
    const requestIds = Array.from(this.pendingExtensionUiRequests.keys());
    for (const requestId of requestIds) {
      if (!this.pendingExtensionUiRequests.has(requestId)) continue;
      await this.respondToPermission(requestId, {
        behavior: "deny",
        message: "The user answered with a message instead of approving. Their message follows.",
      });
    }
  }

  private takePendingSteerSubmission(text: string): PiPendingSteerSubmission | undefined {
    const index = this.pendingSteerSubmissions.findIndex((submission) => submission.text === text);
    if (index < 0) {
      return undefined;
    }
    const [submission] = this.pendingSteerSubmissions.splice(index, 1);
    return submission;
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    const startup = this.startupSubagents;
    this.startupSubagents = null;
    if (startup) {
      // The manager drains its event queue as soon as subscribe returns.
      const firstSubscriber = [callback];
      for (const update of startup.updates) {
        if (this.closed) break;
        for (const event of this.subagentIndex.apply(update)) {
          if (this.closed) break;
          this.publish(event, firstSubscriber);
        }
      }
      if (this.runtimeExit !== null && !this.closed) {
        for (const event of this.subagentIndex.terminalizeRunning()) {
          this.publish(event, firstSubscriber);
        }
      }
    }
    return () => {
      this.subscribers.delete(callback);
    };
  }

  private mcpServerNames(): string[] {
    return Object.keys(this.config.mcpServers ?? {});
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
    try {
      await this.requestEntryCapture("history");
      const history = await this.runtimeSession.getHistory();
      const replay = yield* streamPiHistory(
        this.provider,
        history.messages,
        history.userEntries,
        {
          ...(this.paseoToolNames ? { paseoToolNames: this.paseoToolNames } : {}),
          isAgentRunning: () => this.activeTurnId !== null || this.activeTurnStarted,
        },
        // At most eight 2 MiB child files per replay; later cards retain their summaries.
        createPiExtensionHost(this.logger, undefined, 16 * 1024 * 1024, this.mcpServerNames()),
        this.closeController.signal,
      );
      this.lastReply ??= replay.lastReply;
      this.lastTodoItem ??= replay.lastTodoItem;
      const stats = await this.runtimeSession.getSessionStats().catch((error: unknown) => {
        this.logger.debug({ err: error }, "Pi session stats unavailable for history");
        return null;
      });
      if (stats && !this.closeController.signal.aborted) {
        yield {
          type: "session_metrics_updated",
          provider: this.provider,
          metrics: piSessionMetrics(stats, this.lastReply),
        };
      }
    } finally {
      if (this.closeAfterHistory) await this.close();
    }
  }

  async getRuntimeInfo(): Promise<AgentRuntimeInfo> {
    await this.refreshState();
    return {
      provider: this.provider,
      sessionId: this.state.sessionId,
      model: modelToId(this.state.model),
      thinkingOptionId: this.state.thinkingLevel,
      modeId: this.currentModeId,
    };
  }

  async getAvailableModes(): Promise<AgentMode[]> {
    return [];
  }

  async getCurrentMode(): Promise<string | null> {
    return this.currentModeId;
  }

  async setMode(_modeId: string): Promise<void | AgentProviderNotice> {
    throw new Error("Pi does not expose selectable modes");
  }

  getPendingPermissions(): AgentPermissionRequest[] {
    return [...this.pendingExtensionUiRequests.values()];
  }

  async respondToPermission(requestId: string, response: AgentPermissionResponse): Promise<void> {
    const request = this.pendingExtensionUiRequests.get(requestId);
    if (!request) {
      throw new Error(`No pending permission request with id '${requestId}'`);
    }

    const mapped = this.extensionHost.respondToPermission(request, response);
    const replies = mapped?.responses ?? [
      { id: requestId, response: buildExtensionUiResponse(request, response) },
    ];
    this.pendingExtensionUiRequests.delete(requestId);
    for (const reply of replies) {
      this.runtimeSession.respondToExtensionUiRequest(reply.id, reply.response);
    }
    this.emit({
      type: "permission_resolved",
      provider: this.provider,
      requestId,
      resolution: response,
      turnId: this.currentTurnIdForEvent(),
    });
  }

  describePersistence(): AgentPersistenceHandle | null {
    return {
      provider: this.provider,
      sessionId: this.state.sessionId,
      nativeHandle: this.persistedSessionFile ?? this.state.sessionFile,
      metadata: {
        cwd: this.config.cwd,
        ...(this.config.model ? { model: this.config.model } : {}),
        ...(this.config.thinkingOptionId ? { thinkingOptionId: this.config.thinkingOptionId } : {}),
        ...(this.currentModeId ? { modeId: this.currentModeId } : {}),
      },
    };
  }

  async interrupt(): Promise<void> {
    const turnId = this.activeTurnId;
    // Autonomous runs have no Paseo turn but carry the session-assigned id in events.
    const autonomousTurnId = turnId ? undefined : this.currentTurnIdForEvent();
    const autonomousInterruption = !turnId && this.activeTurnStarted ? { error: null } : null;
    this.abortGeneration += 1;
    if (!turnId && !autonomousInterruption && this.abortInFlight) {
      // Turnless stop while an abort is already settling: acknowledge
      // immediately. The in-flight abort owns the settle; the generation bump
      // above already cancels any pending start waiting behind it.
      return;
    }
    this.interruptingTurn = autonomousInterruption;
    if (turnId) {
      this.interruptingTurnId = turnId;
    }
    // New turns wait behind abortInFlight, so a timeout can retire this process
    // only while it still owns the interrupted run.
    let stopping = Boolean(turnId || autonomousInterruption);
    const canRetire = stopping ? () => stopping : undefined;
    void this.runtimeSession.clearQueue(canRetire).catch((error: unknown) => {
      // COMPAT(piClearQueueFallback): added in v0.5.0, remove after 2027-03-01 once
      // the pi floor supports clear_queue (added in pi 0.84.4).
      if (!isPiMissingClearQueueRpc(error)) {
        this.logger.warn({ err: error }, "Pi clear queue rejected during interrupt");
      }
    });
    // ESC parity: pi's RPC abort only responds after full idle, including
    // extension agent_settled handlers, which blew past AgentManager's 2s
    // interrupt acknowledgement budget and failed stops with "active run
    // cancellation was not acknowledged". The CLI's ESC fires agent.abort()
    // and returns immediately; mirror that by acknowledging locally now and
    // letting the runtime event stream own the real settle.
    const settledAbort = this.runtimeSession
      .abort(canRetire)
      .then(() => {
        stopping = false;
        if (this.interruptingTurnId === turnId) {
          this.interruptingTurnId = null;
        }
        if (this.interruptedTerminalError?.turnId === turnId) {
          this.interruptedTerminalError = null;
        }
        if (this.interruptingTurn === autonomousInterruption && this.activeTurnStarted) {
          this.flushActiveAssistantContent(autonomousTurnId);
          this.settleStreamRetry({ status: "canceled" }, autonomousTurnId);
          this.usagePoller.stopTurn();
          this.activeTurnStarted = false;
          this.activeTurnStartedEmitted = false;
          this.autonomousTurnId = null;
          this.pendingSettledMessages = null;
          this.activeAssistantMessageId = null;
          this.pendingSteerSubmissions.length = 0;
          this.clearNoTurnBuffers();
          this.abandonActiveToolCalls();
          this.emit({
            type: "turn_canceled",
            provider: this.provider,
            reason: "interrupted",
            turnId: autonomousTurnId,
          });
          this.interruptingTurn = null;
        }
        return undefined;
      })
      .catch((error: unknown) => {
        stopping = false;
        if (this.interruptingTurnId === turnId) {
          this.interruptingTurnId = null;
        }
        if (this.interruptedTerminalError?.turnId === turnId) {
          this.interruptedTerminalError = null;
        }
        const terminalError =
          this.interruptingTurn === autonomousInterruption ? autonomousInterruption?.error : null;
        if (this.interruptingTurn === autonomousInterruption) {
          this.interruptingTurn = null;
        }
        if (terminalError && this.activeTurnStarted) {
          this.flushActiveAssistantContent(autonomousTurnId);
          this.settleStreamRetry({ status: "failed", error: terminalError }, autonomousTurnId);
          this.usagePoller.stopTurn();
          this.activeTurnStarted = false;
          this.activeTurnStartedEmitted = false;
          this.autonomousTurnId = null;
          this.pendingSettledMessages = null;
          this.activeAssistantMessageId = null;
          this.pendingSteerSubmissions.length = 0;
          this.clearNoTurnBuffers();
          this.emit({
            type: "turn_failed",
            provider: this.provider,
            turnId: autonomousTurnId,
            error: terminalError,
          });
        }
        // Process death is reported via handleProcessExit; anything else is a
        // lost abort signal. Rethrow into the settlement barrier so startTurn
        // and rewind fail loudly instead of talking to a pi that never stopped.
        this.logger.warn({ err: error }, "Pi abort rejected after interrupt was acknowledged");
        throw error instanceof Error ? error : new Error(String(error));
      });
    this.abortInFlight = settledAbort;
    // Cleared only on success: a rejected abort stays installed as a sticky
    // barrier so later prompts/rewinds keep failing until the session is
    // closed or replaced.
    void settledAbort.then(
      () => {
        if (this.abortInFlight === settledAbort) {
          this.abortInFlight = null;
        }
        return undefined;
      },
      () => undefined,
    );
    if (turnId && this.activeTurnId === turnId) {
      this.flushActiveAssistantContent(turnId);
      this.settleStreamRetry({ status: "canceled" }, turnId);
      this.usagePoller.stopTurn();
      this.activeTurnId = null;
      this.activeClientMessageId = null;
      this.activeTurnStarted = false;
      this.activeTurnStartedEmitted = false;
      this.autonomousTurnId = null;
      this.pendingSettledMessages = null;
      this.activeAssistantMessageId = null;
      this.pendingSteerSubmissions.length = 0;
      this.clearNoTurnBuffers();
      if (this.pendingSettlement?.turnId === turnId) {
        this.pendingSettlement = null;
      }
      // The blanket dying-run event guard drops late tool_execution_end
      // events, so clear their local bookkeeping here instead.
      this.abandonActiveToolCalls();
      this.emit({
        type: "turn_canceled",
        provider: this.provider,
        reason: "interrupted",
        turnId,
      });
    }
    if (autonomousInterruption) {
      await settledAbort;
    }
  }

  /**
   * End interrupted tool calls locally, including for extension adapters.
   * Their tool_execution_end never arrives, and pi-ask-user would otherwise
   * answer later dialogs from the abandoned question's state.
   */
  private abandonActiveToolCalls(): void {
    for (const [callId, { toolCall }] of this.activeToolCalls) {
      this.extensionHost.onToolEnd({
        callId,
        toolName: toolCall.toolName,
        args: toolCall.args,
        status: "failed",
        result: null,
      });
    }
    this.activeToolCalls.clear();
  }

  async revertConversation(input: { messageId: string }): Promise<ConversationRewindCut> {
    let targetEntry: PiCapturedEntry;
    try {
      this.requireSessionAfterStop();
      await this.abortInFlight;
      if (this.activeTurnId) {
        throw new Error("Cannot rewind the Pi conversation while a turn is active");
      }
      await this.refreshState().catch(() => undefined);
      await this.requestEntryCapture("rewind");
      const entry = this.treeUserEntriesById.get(input.messageId);
      if (!entry) {
        throw new Error(
          `Pi rewind target ${input.messageId} was not found in captured tree entries`,
        );
      }
      targetEntry = entry;
    } catch (error) {
      throw RewindNotAppliedError.from(error);
    }
    // A failed navigation may still have moved the session, so its error is left unknown.
    await revertPiConversation({
      messageId: input.messageId,
      navigator: {
        navigateTree: (treeEntryId) => this.runPiTreeExtensionCommand(treeEntryId),
      },
    });
    this.currentLeafOverrideId = targetEntry.parentId;
    this.activeToolCalls.clear();
    this.lastTodoItem = null;
    return { kind: "at_target" };
  }

  private async runPiTreeExtensionCommand(targetId: string): Promise<unknown> {
    const requestId = randomUUID();
    const resultPromise = this.waitForExtensionResult(requestId);
    const payload = Buffer.from(JSON.stringify({ targetId, requestId })).toString("base64url");
    await this.runtimeSession.prompt(`/${PASEO_PI_TREE_EXTENSION_COMMAND} ${payload}`);
    return await resultPromise;
  }

  async canStopRuntime(): Promise<boolean> {
    if (
      this.closed ||
      this.activeTurnId ||
      this.activeTurnStarted ||
      this.subagentIndex.hasRunning ||
      this.backgroundWorkVisible ||
      this.pendingExtensionUiRequests.size ||
      this.pendingExtensionResults.size ||
      this.pendingExtensionHydrations.size ||
      this.pendingOutput ||
      this.pendingSteerSubmissions.length ||
      this.pendingNoTurnOutputs.length ||
      this.interruptingTurn
    )
      return false;
    // The Pi process exit was observed: getState() would throw "process is closed" on every
    // idle sweep and the dead runtime would never be collected.
    if (this.runtimeExit !== null) return true;
    const state = await this.runtimeSession.getState();
    return !state.isStreaming && !state.isCompacting && state.pendingMessageCount === 0;
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.startupSubagents = null;
    this.closeController.abort();
    this.extensionHost.close();
    this.usagePoller.close();
    try {
      for (const event of this.subagentIndex.terminalizeRunning()) this.publish(event);
      await this.runtimeSession.close();
    } finally {
      await Promise.all([this.pendingOutput, ...this.pendingExtensionHydrations]);
      this.rejectAllExtensionResults(new Error("Pi session closed"));
      await this.cleanup?.();
    }
  }

  async listCommands(): Promise<AgentSlashCommand[]> {
    if (this.commandCache) {
      return this.commandCache;
    }
    const commands = await this.runtimeSession.getCommands();
    this.rememberExtensionCommands(commands);
    const mappedCommands = mapPiSlashCommands(commands);
    return mappedCommands;
  }

  private rememberExtensionCommands(commands: PiRpcSlashCommand[]): void {
    this.extensionCommandNames = new Set(
      commands.filter((command) => command.source === "extension").map((command) => command.name),
    );
  }

  tryHandleOutOfBand(
    prompt: AgentPromptInput,
  ): ReturnType<NonNullable<AgentSession["tryHandleOutOfBand"]>> {
    if (typeof prompt !== "string") {
      return null;
    }
    const parsed = this.parseSlashCommandInput(prompt);
    if (!parsed) {
      return null;
    }
    const commandName = parsed.commandName.toLowerCase();
    if (commandName === "compact") {
      return {
        settlesOnReturn: true,
        run: async ({ emit }) => {
          await this.executeCompactCommand(parsed.args, emit);
        },
      };
    }
    if (commandName === "autocompact") {
      return {
        run: async ({ emit }) => {
          await this.executeAutoCompactCommand(parsed.args, emit);
        },
      };
    }
    if (commandName === "reload") {
      return {
        run: async ({ emit }) => {
          await this.executeReloadCommand(parsed.args, emit);
        },
      };
    }
    if (
      (this.activeTurnId || this.autonomousTurnId) &&
      this.extensionCommandNames.has(parsed.commandName)
    ) {
      // Pi runs extension commands as soon as the prompt arrives, even mid-turn, so the turn
      // keeps running. Pi acks only when the command returns; waiting here would hold the
      // foreground lane, and Stop with it, while an interactive command waits for an answer.
      const text = prompt.trim();
      return {
        run: async ({ emit }) => {
          void (async () => {
            try {
              const ack = await this.runtimeSession.prompt(text);
              if (ack.requestId) this.pendingPromptResults.delete(ack.requestId);
            } catch (error) {
              emit({
                type: "timeline",
                provider: this.provider,
                item: {
                  type: "assistant_message",
                  text: `[Error] ${toDiagnosticErrorMessage(error)}`,
                },
              });
            }
          })();
        },
      };
    }
    return null;
  }

  private requireRuntimeForPrompt(): void {
    this.requireSessionAfterStop();
    if (this.runtimeExit === "unexpected") {
      throw new Error("Pi process exited. Reload agent before sending another message.");
    }
  }

  private requireSessionAfterStop(): void {
    if (this.runtimeExit === "stopped") {
      throw new StaleProviderSessionError(this.state.sessionId, "after its process was stopped");
    }
  }

  async setModel(modelId: string | null): Promise<{ model: string | null }> {
    const parsedReference = parseResumeModelReference(modelId);
    if (!parsedReference) {
      return { model: modelToId(this.state.model) };
    }
    if (!parsedReference.provider) {
      throw new Error(`Pi model id must include a provider: ${modelId}`);
    }

    this.requireSessionAfterStop();
    const model = await this.runtimeSession.setModel(parsedReference.provider, parsedReference.id);
    await this.refreshState();
    this.config.model = `${model.provider}/${model.id}`;
    return { model: modelToId(this.state.model) };
  }

  async setThinkingOption(thinkingOptionId: string | null): Promise<void | AgentProviderNotice> {
    this.requireSessionAfterStop();
    const requested = normalizePiThinkingOption(thinkingOptionId) ?? DEFAULT_PI_THINKING_LEVEL;
    // Ask the runtime first: Pi clamps unsupported requests itself, so send the
    // requested level verbatim and adopt whatever get_state reports afterwards.
    await this.runtimeSession.setThinkingLevel(requested);
    await this.refreshState();
    const effective = normalizePiThinkingOption(this.state.thinkingLevel) ?? requested;
    if (effective !== requested) {
      return {
        type: "info",
        message: `Thinking level '${requested}' is not supported by ${describePiModelForNotice(this.state.model)}; using '${effective}'.`,
      };
    }
  }

  async getAvailableThinkingLevels(): Promise<PiThinkingLevel[]> {
    try {
      const levels = await this.runtimeSession.getAvailableThinkingLevels();
      if (levels.length > 0) {
        return levels;
      }
    } catch {
      // COMPAT(piAvailableThinkingLevels): added in v0.2.3 — older Pi binaries
      // lack the `get_available_thinking_levels` RPC; derive supported levels
      // from the model's thinkingLevelMap below. Remove after 2026-08-01 once
      // the supported Pi floor includes the RPC.
    }
    return supportedPiThinkingLevels(this.state.model);
  }

  private emit(event: AgentStreamEvent): void {
    // Extensions show todo lists too; todowrite compares against whichever list is on screen.
    if (event.type === "timeline" && event.item.type === "todo") this.lastTodoItem = event.item;
    if (this.pendingOutput) {
      this.emitAsync(() => Promise.resolve([event]));
      return;
    }
    this.publish(event);
  }

  private publish(
    event: AgentStreamEvent,
    subscribers: Iterable<(event: AgentStreamEvent) => void> = this.subscribers,
  ): void {
    for (const subscriber of subscribers) subscriber(event);
  }

  // Keep timeline order while images are materialized, without delaying provider state changes.
  private emitAsync(render: () => Promise<AgentStreamEvent[]>): void {
    const pending = (this.pendingOutput ?? Promise.resolve())
      .then(render)
      .then((events) => {
        if (!this.closed) for (const event of events) this.publish(event);
        return undefined;
      })
      .catch((error) => this.logger.error({ err: error }, "Pi output rendering failed"));
    this.pendingOutput = pending;
    void pending.then(() => {
      if (this.pendingOutput === pending) this.pendingOutput = null;
      return undefined;
    });
  }

  private emitExtensionOutput(output: PiExtensionEventOutput | undefined, turnId?: string): void {
    if (!output || this.closed) return;
    for (const event of output.events) {
      this.emit(event.type === "timeline" ? { ...event, turnId } : event);
    }
    const pending = output.hydration
      .then((events) => {
        if (this.closeController.signal.aborted) return;
        for (const event of events) this.emit(event);
        return undefined;
      })
      .catch((error) => {
        this.logger.warn({ err: error }, "Pi extension hydration failed");
      });
    this.pendingExtensionHydrations.add(pending);
    void pending.then(() => this.pendingExtensionHydrations.delete(pending));
  }

  private currentTurnIdForEvent(): string | undefined {
    return this.activeTurnId ?? this.autonomousTurnId ?? undefined;
  }

  private claimAutonomousTurnId(): void {
    if (!this.activeTurnId && !this.autonomousTurnId) {
      this.autonomousTurnId = `autonomous-${randomUUID()}`;
    }
  }

  private async completeNoTurnPrompt(turnId: string): Promise<void> {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    if (this.activeTurnId !== turnId || this.activeTurnStarted) {
      return;
    }
    this.emitBufferedNoTurnOutputs(turnId);
    this.completeTurn(turnId, []);
  }

  private async completePromptIfHandledWithoutTurn(turnId: string): Promise<void> {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

    let runtimeState: PiSessionState;
    try {
      runtimeState = await this.runtimeSession.getState();
    } catch (error) {
      if (this.activeTurnId === turnId && !this.activeTurnStarted) {
        throw error;
      }
      return;
    }
    this.state = runtimeState;

    if (this.activeTurnId !== turnId || this.activeTurnStarted || runtimeState.isStreaming) {
      return;
    }

    this.emitBufferedNoTurnOutputs(turnId);
    this.completeTurn(turnId, []);
  }

  private clearNoTurnBuffers(): void {
    this.activeNoTurnPromptText = null;
    this.activePromptRequestId = null;
    this.pendingNoTurnOutputs.splice(0, this.pendingNoTurnOutputs.length);
    this.pendingNoTurnUiItems.splice(0, this.pendingNoTurnUiItems.length);
  }

  private emitBufferedNoTurnOutputs(turnId: string): void {
    const promptText = this.activeNoTurnPromptText;
    const outputs = this.pendingNoTurnOutputs.filter((output) => output.turnId === turnId);
    const uiItems = this.pendingNoTurnUiItems.filter((entry) => entry.turnId === turnId);
    this.clearNoTurnBuffers();
    if (promptText) {
      this.emit({
        type: "timeline",
        provider: this.provider,
        turnId,
        item: {
          type: "user_message",
          text: promptText,
          ...(this.activeClientMessageId ? { clientMessageId: this.activeClientMessageId } : {}),
        },
      });
    }
    for (const output of outputs) {
      this.emit({
        type: "timeline",
        provider: this.provider,
        turnId,
        item: {
          type: "assistant_message",
          text: output.message,
        },
      });
    }
    for (const entry of uiItems) {
      this.emit({
        type: "timeline",
        provider: this.provider,
        turnId,
        item: entry.item,
      });
    }
  }

  private bufferNoTurnOutput(message: string): void {
    if (!this.activeTurnId || this.activeTurnStarted) {
      return;
    }
    this.pendingNoTurnOutputs.push({ turnId: this.activeTurnId, message });
  }

  private parseSlashCommandInput(text: string): PiSlashCommandInvocation | null {
    const trimmed = text.trim();
    if (!trimmed.startsWith("/") || trimmed.length <= 1) {
      return null;
    }
    const withoutPrefix = trimmed.slice(1);
    const firstWhitespaceIdx = withoutPrefix.search(/\s/);
    const commandName =
      firstWhitespaceIdx === -1 ? withoutPrefix : withoutPrefix.slice(0, firstWhitespaceIdx);
    if (!commandName || commandName.includes("/")) {
      return null;
    }
    const rawArgs =
      firstWhitespaceIdx === -1 ? "" : withoutPrefix.slice(firstWhitespaceIdx + 1).trim();
    return rawArgs.length > 0 ? { commandName, args: rawArgs } : { commandName };
  }

  private async executeCompactCommand(
    customInstructions: string | undefined,
    emit: (event: AgentStreamEvent) => void,
  ): Promise<void> {
    if (this.outOfBandCompactionEmit) {
      throw new Error("A Pi compact command is already running");
    }
    this.outOfBandCompactionEmit = emit;
    this.outOfBandCompactionStarted = false;
    this.outOfBandCompactionCompleted = false;
    try {
      this.compactionPromise = this.runtimeSession.compact(customInstructions);
      await this.compactionPromise;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        this.outOfBandCompactionEmit === emit &&
        this.outOfBandCompactionStarted &&
        !this.outOfBandCompactionCompleted
      ) {
        this.emitCompactionTimeline({
          turnId: undefined,
          item: {
            type: "compaction",
            status: "completed",
            trigger: "manual",
          },
        });
      }
      emit({
        type: "timeline",
        provider: this.provider,
        item: {
          type: "assistant_message",
          text: `[Error] Failed to compact context: ${message}`,
        },
      });
    } finally {
      this.compactionPromise = null;
      if (this.outOfBandCompactionEmit === emit && !this.outOfBandCompactionStarted) {
        this.outOfBandCompactionEmit = null;
        this.outOfBandCompactionStarted = false;
        this.outOfBandCompactionCompleted = false;
      }
    }
  }

  private async executeReloadCommand(
    args: string | undefined,
    emit: (event: AgentStreamEvent) => void,
  ): Promise<void> {
    if (args) {
      emit({
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "[Error] Usage: /reload" },
      });
      return;
    }
    const state = await this.runtimeSession.getState();
    if (state.isStreaming || state.isCompacting) {
      emit({
        type: "timeline",
        provider: this.provider,
        item: {
          type: "assistant_message",
          text: "[Error] Wait for the current response to finish before reloading.",
        },
      });
      return;
    }
    try {
      await this.runtimeSession.prompt(`/${PASEO_PI_RELOAD_EXTENSION_COMMAND}`);
      emit({
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "Reloaded Pi resources." },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      emit({
        type: "timeline",
        provider: this.provider,
        item: {
          type: "assistant_message",
          text: `[Error] Failed to reload Pi resources: ${message}`,
        },
      });
    }
  }

  private async executeAutoCompactCommand(
    mode: string | undefined,
    emit: (event: AgentStreamEvent) => void,
  ): Promise<void> {
    let enabled = parseAutoCompactMode(mode);
    if (enabled === "unknown") {
      emit({
        type: "timeline",
        provider: this.provider,
        item: {
          type: "assistant_message",
          text: "[Error] Usage: /autocompact [on|off|toggle]",
        },
      });
      return;
    }
    if (enabled === "toggle") {
      const state = await this.runtimeSession.getState();
      if (typeof state.autoCompactionEnabled !== "boolean") {
        emit({
          type: "timeline",
          provider: this.provider,
          item: {
            type: "assistant_message",
            text: "[Error] Auto-compaction state is unavailable. Use /autocompact on or /autocompact off.",
          },
        });
        return;
      }
      enabled = !state.autoCompactionEnabled;
    }

    try {
      await this.runtimeSession.setAutoCompaction(enabled);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      emit({
        type: "timeline",
        provider: this.provider,
        item: {
          type: "assistant_message",
          text: `[Error] Failed to set auto-compaction: ${message}`,
        },
      });
      return;
    }
    this.state = {
      ...this.state,
      autoCompactionEnabled: enabled,
    };
    emit({
      type: "timeline",
      provider: this.provider,
      item: {
        type: "assistant_message",
        text: `Auto-compaction ${enabled ? "enabled" : "disabled"}.`,
      },
    });
  }

  private async requestEntryCapture(reason: string): Promise<void> {
    const requestId = randomUUID();
    const resultPromise = this.waitForExtensionResult(requestId);
    const payload = Buffer.from(JSON.stringify({ requestId, reason })).toString("base64url");
    await this.runtimeSession.prompt(`/${PASEO_PI_CAPTURE_EXTENSION_COMMAND} ${payload}`);
    await resultPromise;
  }

  private waitForExtensionResult(requestId: string): Promise<unknown> {
    const result = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingExtensionResults.delete(requestId);
        reject(new Error(`Pi extension result timed out for request ${requestId}`));
      }, this.extensionTimeoutMs);
      this.pendingExtensionResults.set(requestId, { resolve, reject, timer });
    });
    // The prompt can fail before the caller awaits the extension result.
    void result.catch(() => undefined);
    return result;
  }

  private resolveExtensionResult(requestId: string, result: unknown): void {
    const pending = this.pendingExtensionResults.get(requestId);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timer);
    this.pendingExtensionResults.delete(requestId);
    pending.resolve(result);
  }

  private rejectExtensionResult(requestId: string, error: Error): void {
    const pending = this.pendingExtensionResults.get(requestId);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timer);
    this.pendingExtensionResults.delete(requestId);
    pending.reject(error);
  }

  private rejectAllExtensionResults(error: Error): void {
    for (const requestId of this.pendingExtensionResults.keys()) {
      this.rejectExtensionResult(requestId, error);
    }
  }

  private recordCapturedUserEntries(entries: PiCapturedEntry[]): void {
    this.treeUserEntriesById.clear();
    for (const entry of entries) {
      this.treeUserEntriesById.set(entry.id, entry);
    }
  }

  private handleSubmittedUserEntryMarker(message: string): boolean {
    const payload = parseExtensionMarkerPayload(message, PASEO_PI_SUBMITTED_USER_ENTRY_MARKER);
    if (!payload) {
      return false;
    }
    const [entry] = parseCapturedEntries([payload.entry]);
    if (!entry) {
      return true;
    }
    const pendingSteer = this.takePendingSteerSubmission(entry.text);
    const clientMessageId = pendingSteer
      ? pendingSteer.clientMessageId
      : this.activeClientMessageId;
    this.emit({
      type: "timeline",
      provider: this.provider,
      turnId: this.currentTurnIdForEvent(),
      item: {
        type: "user_message",
        text: entry.text,
        messageId: entry.id,
        ...(clientMessageId ? { clientMessageId } : {}),
      },
    });
    return true;
  }

  private handleEntryCaptureMarker(message: string): boolean {
    const payload = parseExtensionMarkerPayload(message, PASEO_PI_ENTRY_CAPTURE_MARKER);
    if (!payload) {
      return false;
    }
    this.recordCapturedUserEntries(parseCapturedEntries(payload.treeEntries));
    if (typeof payload.requestId === "string") {
      this.resolveExtensionResult(payload.requestId, undefined);
    }
    return true;
  }

  private handleCommandResultMarker(message: string): boolean {
    const payload = parseExtensionMarkerPayload(message, PASEO_PI_COMMAND_RESULT_MARKER);
    if (!payload) {
      return false;
    }
    if (typeof payload.requestId !== "string") {
      return true;
    }
    if (payload.ok === true) {
      this.resolveExtensionResult(payload.requestId, payload.result);
      return true;
    }
    const error = typeof payload.error === "string" ? payload.error : "Pi extension command failed";
    this.rejectExtensionResult(payload.requestId, new Error(error));
    return true;
  }

  /**
   * Scrape the `background-work` widget into parent timeline cards.
   *
   * This predates the structured relay and remains the only view of background
   * *shells*. Once the relay has reported a subagent, the subagent rows here are
   * dropped: the same child would otherwise appear twice, once as a scraped card
   * in the parent transcript and once as its own pane. An older subagents
   * extension that never publishes on the bus keeps the scraped rows, so the
   * fallback degrades instead of disappearing.
   */
  private mapBackgroundWorkWidget(
    event: Extract<PiRuntimeEvent, { type: "extension_ui_request" }>,
  ): Array<Extract<AgentTimelineItem, { type: "tool_call" }>> | null {
    if (event.method !== "setWidget" || extensionUiText(event.widgetKey) !== "background-work") {
      return null;
    }
    if (!Array.isArray(event.widgetLines) || event.widgetLines.length === 0) {
      if (this.backgroundWorkVisible) {
        this.backgroundWorkRuns.clear();
        this.backgroundWorkOtherText = null;
        this.backgroundWorkEpoch += 1;
        this.backgroundWorkVisible = false;
      }
      return [];
    }
    const parsed = parseBackgroundWorkRows(event.widgetLines);
    if (!parsed) return null;
    this.backgroundWorkVisible = true;

    const items: Array<Extract<AgentTimelineItem, { type: "tool_call" }>> = [];
    for (const row of parsed.rows) {
      if (row.kind === "subagent" && this.subagentIndex.active) continue;
      const previous = this.backgroundWorkRuns.get(row.key);
      const run = advanceBackgroundWorkRun(previous, row, row.lines.join("\n"));
      this.backgroundWorkRuns.set(row.key, run);
      if (backgroundWorkRunChanged(previous, run)) {
        items.push(
          backgroundWorkTimelineItem(
            row,
            run,
            this.backgroundWorkIncarnation,
            this.backgroundWorkEpoch,
          ),
        );
      }
    }

    const otherText = parsed.otherLines.join("\n");
    if (otherText && otherText !== this.backgroundWorkOtherText) {
      items.push(
        backgroundWorkOtherItem(
          parsed.otherLines,
          this.backgroundWorkIncarnation,
          this.backgroundWorkEpoch,
        ),
      );
    }
    this.backgroundWorkOtherText = otherText || null;
    return items;
  }

  private emitExtensionUiItem(item: AgentTimelineItem): void {
    if (this.activeTurnId && !this.activeTurnStarted) {
      this.pendingNoTurnUiItems.push({ turnId: this.activeTurnId, item });
      return;
    }
    this.emit({
      type: "timeline",
      provider: this.provider,
      turnId: this.currentTurnIdForEvent(),
      item,
    });
  }

  private handleExtensionUiRequest(
    event: Extract<PiRuntimeEvent, { type: "extension_ui_request" }>,
  ): void {
    // Status updates are transient TUI chrome, not causal agent activity. Emitting
    // them as tool calls would interrupt reasoning whenever an extension animates.
    // Pi sends them fire-and-forget, so no extension_ui_response is owed.
    if (event.method === "setStatus") return;

    const message = optionalString(event.message);
    if (event.method === "notify" && message) {
      const extensionMapping = this.extensionHost.mapRuntimeNotification(message);
      if (extensionMapping) {
        this.emitExtensionOutput(extensionMapping, this.currentTurnIdForEvent());
        return;
      }
      if (
        this.handleSubmittedUserEntryMarker(message) ||
        this.handleEntryCaptureMarker(message) ||
        this.handleCommandResultMarker(message) ||
        this.handleSubagentMarker(message)
      ) {
        return;
      }
      this.emit({
        type: "timeline",
        provider: this.provider,
        item: {
          type: "notification",
          level: toNotificationLevel(event.notifyType),
          message: extensionUiText(message) ?? message,
        },
      });
      return;
    }

    const backgroundWorkItems = this.mapBackgroundWorkWidget(event);
    if (backgroundWorkItems) {
      for (const item of backgroundWorkItems) this.emitExtensionUiItem(item);
      return;
    }

    const sideEffect = mapExtensionUiSideEffect(event);
    if (sideEffect) {
      this.emitExtensionUiItem(sideEffect);
      return;
    }

    const mapped = this.extensionHost.mapDialog(event, this.provider);
    if (mapped?.type === "response") {
      this.runtimeSession.respondToExtensionUiRequest(event.id, mapped.response);
      return;
    }
    if (mapped?.type === "deferred") return;
    const request =
      mapped?.type === "permission"
        ? mapped.request
        : mapExtensionUiRequestToPermission(event, { provider: this.provider, label: "Pi" });
    if (!request) {
      return;
    }

    this.pendingExtensionUiRequests.set(request.id, request);
    this.emit({
      type: "permission_requested",
      provider: this.provider,
      request,
      turnId: this.currentTurnIdForEvent(),
    });
  }

  private handleCommandOutput(textValue: unknown): void {
    if (!this.activeTurnId) {
      return;
    }
    const text = stripAnsi(optionalString(textValue) ?? "").trim();
    if (!text) {
      return;
    }
    if (!this.activeTurnStarted) {
      this.bufferNoTurnOutput(text);
      return;
    }
    this.emit({
      type: "timeline",
      provider: this.provider,
      turnId: this.currentTurnIdForEvent(),
      item: { type: "assistant_message", text },
    });
  }

  /**
   * Decode one `PASEO_SUBAGENT` relay marker into provider subagent events.
   *
   * The marker is the only channel that exists: subagents are an extension
   * feature and Pi's RPC surface has no command that can see them (pi 0.83.0
   * answers `get_subagents` with `Unknown command`). `paseo-integration.mjs`
   * subscribes to the extension bus and republishes each task update here.
   */
  private handleSubagentMarker(message: string): boolean {
    const marker = parsePiSubagentMarker(message);
    if (!marker) return false;
    const { update } = marker;
    if (!update || this.closed) return true;
    if (this.startupSubagents) {
      this.startupSubagents.push(update);
    } else {
      for (const event of this.subagentIndex.apply(update)) this.emit(event);
    }
    return true;
  }

  /**
   * Link a child to the parent Bash call that launched it.
   *
   * `extensions/subagents` launches children through Bash, and the extension bus
   * payload carries neither the parent tool call id nor the task text (the task
   * prompt is stripped before publishing). The launcher command line carries
   * both, so it is the only place the child can be attached to the parent turn
   * that asked for it.
   */
  private noteSubagentLaunch(toolCallId: string, toolCall: PiTrackedToolCall): void {
    if (toolCall.kind !== "bash") return;
    const command = toolCall.args?.command;
    if (typeof command !== "string") return;
    const launch = parsePiSubagentLaunchCommand(command);
    if (!launch) return;
    const { name, ...input } = launch;
    this.subagentIndex.noteLaunch(name, { toolCallId, ...input }, this.config.cwd);
  }

  private handleRuntimeEvent(event: PiRuntimeEvent): void {
    if (isExtensionUiRequestEvent(event)) {
      this.handleExtensionUiRequest(event);
      return;
    }
    if (isProcessExitEvent(event)) {
      this.handleProcessExit(event.error, event.stopTimedOut === true);
      return;
    }
    if (event.type === "command_output") {
      this.handleCommandOutput(event.text);
      return;
    }
    if (event.type === "prompt_result") {
      const requestId = optionalString("id" in event ? event.id : undefined);
      const agentInvoked =
        "agentInvoked" in event && typeof event.agentInvoked === "boolean"
          ? event.agentInvoked
          : undefined;
      if (requestId && agentInvoked !== undefined) {
        if (
          requestId === this.activePromptRequestId &&
          agentInvoked === false &&
          this.activeTurnId
        ) {
          void this.completeNoTurnPrompt(this.activeTurnId);
        } else if (this.activePromptRequestId === null) {
          this.pendingPromptResults.set(requestId, agentInvoked);
        }
      }
      return;
    }
    if (isPiAgentSessionEvent(event)) {
      // Between the local interrupt acknowledgement and pi's actual settlement
      // every runtime event belongs to the dying run. Drop it: a late turn_start
      // would resurrect the agent as an untracked autonomous run and stray
      // deltas/tool rows have no turn identity to live under.
      if (!this.shouldDropDyingRunEvent()) {
        if (event.type === "agent_end" || event.type === "agent_settled") {
          this.handleTurnBoundaryEvent({ event, turnId: this.currentTurnIdForEvent() });
        } else {
          this.handleSessionEvent(event);
        }
      }
      return;
    }
  }

  private handleProcessExit(error: string, stopped: boolean): void {
    this.runtimeExit = stopped ? "stopped" : "unexpected";
    // Children are separate OS processes the parent extension kills on shutdown,
    // so a row left running against a dead parent would never resolve. State is
    // kept, not cleared: a restarted runtime republishes from the same ids and
    // must land on the existing descriptors rather than duplicate them.
    for (const event of this.subagentIndex.terminalizeRunning()) this.emit(event);
    this.rejectAllExtensionResults(new Error(error));
    this.pendingSettlement = null;
    this.interruptingTurn = null;
    if (!this.activeTurnId && !this.activeTurnStarted) {
      this.activeAssistantContent.reset();
      // A retry reported after a failed Stop has no turn, but its row is still open.
      this.settleStreamRetry(
        stopped ? { status: "canceled" } : { status: "failed", error },
        undefined,
      );
      return;
    }
    const turnId = this.currentTurnIdForEvent();
    this.flushActiveAssistantContent(turnId);
    this.usagePoller.stopTurn();
    this.activeTurnId = null;
    this.activeClientMessageId = null;
    this.activeAssistantMessageId = null;
    this.activeTurnStarted = false;
    this.activeTurnStartedEmitted = false;
    this.autonomousTurnId = null;
    this.pendingSettledMessages = null;
    this.pendingSteerSubmissions.length = 0;
    this.clearNoTurnBuffers();
    // Shutdown preserves unfinished work, but a timed-out Stop still cancels it.
    if (this.closed && !stopped) {
      this.streamRetry.clear();
      return;
    }
    this.settleStreamRetry(stopped ? { status: "canceled" } : { status: "failed", error }, turnId);
    this.emit(
      stopped
        ? { type: "turn_canceled", provider: this.provider, turnId, reason: "interrupted" }
        : { type: "turn_failed", provider: this.provider, turnId, error },
    );
  }

  private shouldDropDyingRunEvent(): boolean {
    return this.interruptingTurnId !== null && !this.activeTurnId && this.abortInFlight !== null;
  }

  private handleSessionEvent(event: PiAgentSessionEvent): void {
    const turnId = this.currentTurnIdForEvent();
    switch (event.type) {
      case "thinking_level_changed":
        this.state = { ...this.state, thinkingLevel: event.level };
        this.config.thinkingOptionId = event.level;
        this.emit({
          type: "thinking_option_changed",
          provider: this.provider,
          thinkingOptionId: event.level,
        });
        return;
      case "agent_start":
        this.activeTurnStarted = true;
        this.claimAutonomousTurnId();
        this.clearNoTurnBuffers();
        this.emit({
          type: "thread_started",
          provider: this.provider,
          sessionId: this.state.sessionId,
        });
        return;
      case "turn_start":
        this.firstToken.requestSent(Date.now());
        this.activeTurnStarted = true;
        this.claimAutonomousTurnId();
        this.clearNoTurnBuffers();
        if (this.activeTurnStartedEmitted) {
          return;
        }
        this.activeTurnStartedEmitted = true;
        this.emit({
          type: "turn_started",
          provider: this.provider,
          turnId: this.currentTurnIdForEvent(),
        });
        return;
      case "message_start":
        this.handleMessageStart(event, turnId);
        return;
      case "message_end":
        this.handleMessageEnd(event, turnId);
        return;
      case "message_update":
        this.handleMessageUpdate(event, turnId);
        return;
      case "tool_execution_start":
        this.handleToolExecutionStart(event, turnId);
        return;
      case "tool_execution_update": {
        const call = this.activeToolCalls.get(event.toolCallId);
        if (!call) {
          return;
        }

        if (!mapPiTodoWrite(call.toolCall.toolName, call.toolCall.args)) {
          const partialResult = parseToolResult(event.partialResult);
          this.emitToolCallEvent(call, "running", partialResult);
        }
        return;
      }
      case "tool_execution_end": {
        this.turnMeter.toolEnded(event.toolCallId, Date.now());
        this.handleToolExecutionEnd(event);
        return;
      }
      case "compaction_start":
        this.emitCompactionTimeline({
          turnId,
          item: {
            type: "compaction",
            status: "loading",
            trigger: event.reason === "manual" ? "manual" : "auto",
          },
        });
        return;
      case "compaction_end":
        this.emitCompactionTimeline({
          turnId,
          item: {
            type: "compaction",
            status: "completed",
            trigger: event.reason === "manual" ? "manual" : "auto",
          },
        });
        return;
      case "auto_retry_start":
        this.handleAutoRetryStart(event, turnId);
        return;
      case "auto_retry_end":
        this.handleAutoRetryEnd(event, turnId);
        return;
      default:
        return;
    }
  }

  private handleTurnBoundaryEvent({
    event,
    turnId,
  }: {
    event: Extract<PiAgentSessionEvent, { type: "agent_end" | "agent_settled" }>;
    turnId: string | undefined;
  }): void {
    if (!this.activeTurnId && !this.activeTurnStarted) {
      return;
    }
    if (event.type === "agent_end") {
      // COMPAT(piAgentSettled): added in v0.5.0, remove after 2027-02-21 once the Pi
      // floor emits agent_settled and willRetry.
      if (event.willRetry === undefined) {
        this.completeTurn(turnId, event.messages ?? []);
        return;
      }
      this.pendingSettledMessages = event.messages ?? [];
      return;
    }
    this.completeTurn(turnId, this.pendingSettledMessages ?? []);
  }

  private handleToolExecutionEnd(
    event: Extract<PiAgentSessionEvent, { type: "tool_execution_end" }>,
  ): void {
    const call = this.activeToolCalls.get(event.toolCallId) ?? this.openToolCall(event, null);
    const { toolCall } = call;
    this.activeToolCalls.delete(event.toolCallId);

    // Pull image blocks out of the result so base64 never reaches the tool output, then render
    // each one as an assistant_message markdown image after the tool_call (mirroring the Claude
    // provider, upstream #1717).
    const { images, result } = splitPiToolResultImages(parseToolResult(event.result));
    const status = event.isError ? "failed" : "completed";
    this.extensionHost.onToolEnd({
      callId: event.toolCallId,
      toolName: toolCall.toolName,
      args: toolCall.args,
      status,
      result,
    });
    const todo = event.isError ? null : mapPiTodoWrite(event.toolName, toolCall.args);
    if (todo) {
      this.emitTodoItem(todo);
    } else {
      this.emitToolCallEvent(call, status, result);
    }
    if (images.length === 0 || isNested(call)) return;
    const turnId = this.currentTurnIdForEvent();
    this.emitAsync(() => this.renderToolResultImages(images, turnId, event.toolCallId));
  }

  private async renderToolResultImages(
    images: ProviderImageOutput[],
    turnId: string | undefined,
    toolCallId: string,
  ): Promise<AgentStreamEvent[]> {
    const events: AgentStreamEvent[] = [];
    for (const [imageIndex, image] of images.entries()) {
      const imageItem = await renderProviderImageOutputAsAssistantMarkdown(image, {
        materialize: materializeProviderImage,
        toolCallId,
        imageIndex,
      });
      if (imageItem && !this.closed) {
        events.push({
          type: "timeline",
          provider: this.provider,
          turnId,
          item: imageItem,
        });
      }
    }
    return events;
  }

  private emitTodoItem(item: Extract<AgentTimelineItem, { type: "todo" }>): void {
    if (JSON.stringify(item) === JSON.stringify(this.lastTodoItem)) {
      return;
    }
    this.emit({
      type: "timeline",
      provider: this.provider,
      turnId: this.currentTurnIdForEvent(),
      item,
    });
  }

  private emitCompactionTimeline(input: {
    turnId: string | undefined;
    item: Extract<AgentStreamEvent, { type: "timeline" }>["item"];
  }): void {
    const emitOutOfBand = this.outOfBandCompactionEmit;
    if (emitOutOfBand && input.item.type === "compaction") {
      if (input.item.status === "loading") {
        this.outOfBandCompactionStarted = true;
      }
      if (input.item.status === "completed") {
        this.outOfBandCompactionCompleted = true;
      }
    }
    const event: AgentStreamEvent = {
      type: "timeline",
      provider: this.provider,
      ...(emitOutOfBand ? {} : { turnId: input.turnId }),
      item: input.item,
    };
    if (emitOutOfBand) {
      emitOutOfBand(event);
      if (input.item.type === "compaction" && input.item.status === "completed") {
        this.outOfBandCompactionEmit = null;
        this.outOfBandCompactionStarted = false;
        this.outOfBandCompactionCompleted = false;
      }
      return;
    }
    this.emit(event);
  }

  private handleMessageUpdate(
    event: Extract<PiAgentSessionEvent, { type: "message_update" }>,
    turnId: string | undefined,
  ): void {
    if (event.message && event.message.role !== "assistant") {
      return;
    }
    this.firstToken.replyUpdated(event.assistantMessageEvent, Date.now());
    const message = event.message?.role === "assistant" ? event.message : undefined;
    const chunks = this.activeAssistantContent.update(event.assistantMessageEvent);
    if (chunks.length > 0) {
      this.settleStreamRetry({ status: "completed" }, turnId);
    }
    this.emitMessageContentChunks(chunks, turnId, message?.responseId);
  }

  private handleToolExecutionStart(
    event: Extract<PiAgentSessionEvent, { type: "tool_execution_start" }>,
    turnId: string | undefined,
  ): void {
    this.flushActiveAssistantContent(turnId);
    this.settleStreamRetry({ status: "completed" }, turnId);
    this.turnMeter.toolStarted(event.toolCallId, Date.now());
    const call = this.openToolCall(event, event.args);
    this.activeToolCalls.set(event.toolCallId, call);
    // A launch made from inside a script links to the script's row, the only one rendered.
    this.noteSubagentLaunch(call.rowCallId, call.toolCall);
    const request = this.extensionHost.onToolStart(
      {
        callId: event.toolCallId,
        toolName: event.toolName,
        args: call.toolCall.args,
        status: "running",
        result: null,
      },
      this.provider,
    );
    if (request) {
      this.pendingExtensionUiRequests.set(request.id, request);
      this.emit({
        type: "permission_requested",
        provider: this.provider,
        request,
        turnId: this.currentTurnIdForEvent(),
      });
    }
    if (!mapPiTodoWrite(event.toolName, call.toolCall.args)) {
      this.emitToolCallEvent(call, "running", null);
    }
  }

  private handleAutoRetryStart(
    event: Extract<PiAgentSessionEvent, { type: "auto_retry_start" }>,
    turnId: string | undefined,
  ): void {
    this.emit({
      type: "timeline",
      provider: this.provider,
      turnId,
      item: this.streamRetry.update({
        message: formatProviderRetryMessage(event.attempt, event.errorMessage),
      }),
    });
  }

  private handleAutoRetryEnd(
    event: Extract<PiAgentSessionEvent, { type: "auto_retry_end" }>,
    turnId: string | undefined,
  ): void {
    if (event.success) {
      this.settleStreamRetry({ status: "completed" }, turnId);
      return;
    }
    const error =
      event.finalError?.trim() || this.streamRetry.currentMessage || "Provider retry failed";
    this.settleStreamRetry({ status: "failed", error }, turnId);
  }

  private settleStreamRetry(outcome: StreamRetryTerminalOutcome, turnId: string | undefined): void {
    const item = this.streamRetry.settle(outcome);
    if (!item) return;
    this.emit({
      type: "timeline",
      provider: this.provider,
      turnId,
      item,
    });
  }

  private flushActiveAssistantContent(turnId: string | undefined, responseId?: string): void {
    this.emitMessageContentChunks(this.activeAssistantContent.finish(), turnId, responseId);
  }

  private emitMessageContentChunks(
    chunks: AssistantMessageContentChunk[],
    turnId: string | undefined,
    responseId?: string,
  ): void {
    for (const chunk of chunks) {
      if (chunk.type === "text") {
        // Pi-compatible runtimes may emit updates without a preceding message_start.
        this.activeAssistantMessageId ??= responseId || randomUUID();
        this.emit({
          type: "timeline",
          provider: this.provider,
          turnId,
          item: {
            type: "assistant_message",
            text: chunk.text,
            messageId: this.activeAssistantMessageId,
          },
        });
        continue;
      }
      this.activeAssistantMessageId ??= responseId || `response-${++this.reasoningSequence}`;
      this.emit({
        type: "timeline",
        provider: this.provider,
        turnId,
        item: {
          type: "reasoning",
          text: chunk.text,
          reasoningId: `${this.activeAssistantMessageId}:reasoning:${chunk.contentIndex ?? 0}`,
        },
      });
    }
  }

  private handleMessageStart(
    event: Extract<PiAgentSessionEvent, { type: "message_start" }>,
    turnId: string | undefined,
  ): void {
    if (event.message.role === "assistant") {
      this.flushActiveAssistantContent(turnId);
      this.activeAssistantMessageId = event.message.responseId || null;
      this.activeAssistantContent.reset();
      this.firstToken.replyStarted(Date.now());
    }
  }

  private handleMessageEnd(
    event: Extract<PiAgentSessionEvent, { type: "message_end" }>,
    turnId: string | undefined,
  ): void {
    if (event.message.role === "assistant") {
      this.flushActiveAssistantContent(turnId, event.message.responseId);
      this.activeAssistantMessageId = null;
      const step = piReplyStep(event.message, this.firstToken.replyEnded());
      if (step) {
        this.turnMeter.step(step, Date.now());
        this.lastReply = step;
      }
      return;
    }
    if (event.message.role === "custom") {
      // Extension output can arrive after cancellation. It is not a terminal
      // event unless a live Paseo turn still owns it.
      const foregroundTurn = turnId && turnId !== this.autonomousTurnId;
      if (foregroundTurn ? turnId !== this.activeTurnId : !this.activeTurnStarted) return;
      const customMapping = this.extensionHost.mapCustomMessage(event.message);
      this.emitExtensionOutput(customMapping, turnId);
      const text = getUserMessageText(event.message.content);
      if (event.message.display !== false && text) {
        this.emit({
          type: "timeline",
          provider: this.provider,
          turnId,
          item: mapCustomMessageToToolCall(
            event.message,
            text,
            `${this.provider}-custom-${randomUUID()}`,
          ),
        });
      }
      // An extension can send context from preflight, before Pi answers the prompt. Whether a run
      // follows is known once Pi answers; startTurn checks then.
      const preflight = this.promptPreflight;
      if (preflight && preflight.turnId === turnId) {
        preflight.sawCustomMessage = true;
      } else if (!this.activeTurnStarted && this.pendingSettlement?.turnId !== turnId) {
        this.completeTurn(turnId, []);
      }
      return;
    }
  }

  private openToolCall(
    event: { toolCallId: string; toolName: string; parentToolCallId?: string },
    args: unknown,
  ): ActivePiToolCall {
    const parentId = event.parentToolCallId;
    return {
      callId: event.toolCallId,
      // A nested call can make calls of its own; they all belong to the outermost one's row.
      rowCallId: parentId
        ? (this.activeToolCalls.get(parentId)?.rowCallId ?? parentId)
        : event.toolCallId,
      toolCall: parseToolArgs(event.toolName, args),
    };
  }

  private emitToolCallEvent(
    call: ActivePiToolCall,
    status: "running" | "completed" | "failed",
    result: PiToolResult,
  ): boolean {
    const { toolCall } = call;
    const turnId = this.currentTurnIdForEvent();
    const mapping = this.extensionHost.mapToolCall({
      callId: call.callId,
      rowCallId: call.rowCallId,
      toolName: toolCall.toolName,
      args: toolCall.args,
      status,
      result,
    });
    const detail = mapping?.detail ?? mapToolDetail(toolCall, result);
    if (!detail) {
      return false;
    }
    if (isNested(call)) {
      // A row of its own would vanish when Pi's session is imported, and a loop would add
      // thousands of them.
      if (status === "completed" && detail.type === "shell") {
        this.emit({ type: "command_finished", provider: this.provider, command: detail.command });
      }
      this.emitExtensionOutput(mapping, turnId);
      return true;
    }
    const mcp = resolvePiToolMcpIdentity({
      toolName: toolCall.toolName,
      result,
      extensionMcp: mapping?.mcp,
      paseoToolNames: this.paseoToolNames,
    });
    const baseItem = {
      type: "tool_call" as const,
      callId: call.callId,
      name: mapping?.name ?? resolveToolCallName(toolCall, result),
      ...(mcp ? { mcp } : {}),
      detail,
    };
    let item: AgentTimelineItem;
    if (status === "failed") {
      let error = mapping?.error ?? result;
      if (!mapping?.error && detail.type === "search") {
        error = extractTextFromToolResult(result) ?? result;
      }
      item = { ...baseItem, status, error, detail: failedToolDetail(detail, error) };
    } else {
      item = { ...baseItem, status, error: null };
    }
    this.emit({
      type: "timeline",
      provider: this.provider,
      turnId,
      item,
    });
    this.emitExtensionOutput(mapping, turnId);
    return true;
  }

  private completeTurn(turnId: string | undefined, messages: PiAgentMessage[]): void {
    this.flushActiveAssistantContent(turnId);
    this.activeAssistantMessageId = null;
    const errorMessage = latestPiErrorMessage(messages);
    if (turnId && turnId !== this.autonomousTurnId) {
      // Terminal delivery is exactly once and only for the live Paseo turn.
      // Pi can emit late/overlapping terminal-shaped events (custom message_end,
      // agent_end, agent_settled) around cancellation and extension handling.
      if (this.activeTurnId !== turnId) return;
      if (this.interruptingTurnId === turnId && isPiAbortedTerminalResponse(messages)) {
        this.interruptedTerminalError = {
          turnId,
          error: errorMessage ?? "Pi turn failed",
        };
        return;
      }
    } else {
      if (!this.activeTurnStarted) return;
      if (this.interruptingTurn && (errorMessage || isPiAbortedTerminalResponse(messages))) {
        this.interruptingTurn.error = errorMessage ?? "Pi turn failed";
        return;
      }
      this.interruptingTurn = null;
    }
    this.activeTurnId = null;
    this.pendingSettlement = null;
    this.activeClientMessageId = null;
    this.activeAssistantMessageId = null;
    this.activeTurnStarted = false;
    this.activeTurnStartedEmitted = false;
    this.autonomousTurnId = null;
    this.pendingSettledMessages = null;
    this.pendingSteerSubmissions.length = 0;
    this.clearNoTurnBuffers();
    const measured = this.turnMeter.finish(Date.now());
    this.turnMeter.reset();
    if (typeof errorMessage === "string" && errorMessage.length > 0) {
      this.settleStreamRetry({ status: "failed", error: errorMessage }, turnId);
      this.usagePoller.stopTurn();
      this.emit({
        type: "turn_failed",
        provider: this.provider,
        turnId,
        error: errorMessage,
      });
      return;
    }
    this.settleStreamRetry({ status: "completed" }, turnId);
    const finalUsage = this.usagePoller.completeTurn(turnId);
    this.emit({
      type: "turn_completed",
      provider: this.provider,
      turnId,
      metrics: measuredTurnMetrics(measured),
    });
    void this.refreshAfterTurn(finalUsage);
  }

  private async refreshState(): Promise<void> {
    this.state = await this.runtimeSession.getState();
    this.config.thinkingOptionId = this.state.thinkingLevel;
  }

  private async refreshAfterTurn(finalUsage: Promise<void>): Promise<void> {
    await Promise.all([this.refreshState().catch(() => undefined), finalUsage]);
  }
}

export class PiRpcAgentClient implements AgentClient {
  readonly provider: AgentProvider;
  readonly capabilities: AgentCapabilityFlags;
  readonly installation: AgentClientInstallation;

  private readonly logger: Logger;
  private readonly runtimeSettings?: ProviderRuntimeSettings;
  private readonly runtime?: PiRuntime;
  private readonly usagePollScheduler?: PiUsagePollScheduler;
  private readonly adapterHints = new Set<string>();

  constructor(options: PiRpcAgentClientOptions) {
    this.provider = PI_PROVIDER;
    this.capabilities = capabilitiesForClient();
    this.logger = options.logger;
    this.runtimeSettings = options.runtimeSettings;
    this.runtime = options.runtime;
    this.usagePollScheduler = options.usagePollScheduler;
    const lookup = options.lookupLatestRelease ?? lookupLatestPiRelease;
    this.installation = createCliInstallation({
      name: "Pi",
      defaultBinary: PI_BINARY_COMMAND,
      runtimeSettings: options.runtimeSettings,
      installUrl: PI_INSTALL_URL,
      updateUrl: PI_INSTALL_URL,
      checkForUpdates: async ({ cli, installedVersion, signal }) =>
        compareWithLatestRelease({
          installed: installedVersion,
          latest: await lookup({ executablePath: cli.command, signal }),
        }),
      // `--self` updates Pi itself and leaves installed Pi packages alone.
      update: { args: ["update", "--self"], successMessage: updatedForNewAgents("Pi") },
    });
  }

  async createSession(
    config: AgentSessionConfig,
    launchContext?: AgentLaunchContext,
  ): Promise<AgentSession> {
    const providerOptions = PiProviderOptionsSchema.parse(config.providerOptions ?? {});
    const runtime = this.resolveRuntime(providerOptions.rpcTimeoutMs);
    const { env, wrap } = launchContext ?? {};
    const mcpEnv = { ...this.runtimeSettings?.env, ...env };
    const extraArgs = resolvePiProjectTrustArgs(launchContext, config);
    const started = await this.startSessionWithMcp({
      cwd: config.cwd,
      mcpEnv,
      wrap,
      approveProjectResources: Boolean(extraArgs?.length),
      systemPrompt: composeAgentSystemPrompt(config),
      mcpServers: config.mcpServers,
      paseoToolsCatalog: launchContext?.paseoTools,
      startRuntimeSession: ({ mcpConfigFile, paseoExtension }) =>
        runtime.startSession({
          cwd: config.cwd,
          model: config.model,
          thinkingOptionId: normalizePiThinkingOption(config.thinkingOptionId) ?? undefined,
          noSession: config.internal === true,
          env,
          wrap,
          mcpConfigPath: mcpConfigFile?.path,
          extensionPaths: [paseoExtension.path],
          extraArgs,
        }),
    });
    try {
      return this.initializeSession(started, started.initialState, {
        config,
        paseoToolNames: started.paseoToolNames,
        cleanup: started.cleanup,
        extensionTimeoutMs: providerOptions.extensionTimeoutMs,
      });
    } catch (error) {
      started.stopStartupCapture();
      await started.runtimeSession.close().catch(() => undefined);
      await started.cleanup?.();
      throw error;
    }
  }

  private buildDefaultModelProbe(input: {
    authoritativeConfig: boolean;
    purpose?: AgentResumePurpose;
    runtime: PiRuntime;
    cwd: string;
    launchContext: AgentLaunchContext | undefined;
  }) {
    if (!input.authoritativeConfig || input.purpose === "history") {
      return undefined;
    }
    return {
      runtime: input.runtime,
      cwd: input.cwd,
      launchContext: input.launchContext,
    };
  }

  async resumeSession(
    handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
    launchContext?: AgentLaunchContext,
    options?: AgentResumeSessionOptions,
  ): Promise<AgentSession> {
    const sessionFile = handle.nativeHandle;
    if (!sessionFile) {
      throw new Error("Pi resume requires a native session file handle");
    }

    const persistenceMetadata = parsePersistenceMetadata(handle.metadata);
    const authoritativeConfig = options?.authoritativeConfig === true;
    const resumeConfig = resolveResumeSessionConfig({
      provider: this.provider,
      metadata: persistenceMetadata,
      overrides,
      authoritativeConfig,
      fallbackCwd: process.cwd(),
    });
    const processCwd = await resolveResumeProcessCwd(resumeConfig.cwd, options?.purpose);

    const providerOptions = PiProviderOptionsSchema.parse(resumeConfig.providerOptions ?? {});
    const runtime = this.resolveRuntime(providerOptions.rpcTimeoutMs);
    const mcpEnv = {
      ...this.runtimeSettings?.env,
      ...launchContext?.env,
    };
    const extraArgs = resolvePiProjectTrustArgs(launchContext, resumeConfig);
    const sessionCopy =
      processCwd !== resumeConfig.cwd ? await createPiSessionCopy(sessionFile, processCwd) : null;
    let started: PiStartedMcpSession;
    try {
      started = await this.startSessionWithMcp({
        cwd: processCwd,
        mcpEnv,
        wrap: launchContext?.wrap,
        approveProjectResources: Boolean(extraArgs?.length),
        systemPrompt: composeAgentSystemPrompt(resumeConfig),
        mcpServers: resumeConfig.mcpServers,
        paseoToolsCatalog: launchContext?.paseoTools,
        startRuntimeSession: ({ mcpConfigFile, paseoExtension }) =>
          runtime.startSession(
            buildResumeStartInput({
              resumeConfig,
              processCwd,
              sessionFile: sessionCopy?.path ?? sessionFile,
              launchContext,
              mcpConfigFile,
              paseoExtension,
              authoritativeConfig,
            }),
          ),
      });
    } catch (error) {
      sessionCopy?.cleanup();
      throw error;
    }
    try {
      const initialState = await this.applyResumeModel(
        started.runtimeSession,
        resumeConfig.model,
        started.initialState,
        this.buildDefaultModelProbe({
          authoritativeConfig,
          purpose: options?.purpose,
          runtime,
          cwd: processCwd,
          launchContext,
        }),
      );
      return this.createResumedSession({
        started: {
          ...started,
          cleanup: combineCleanup([started.cleanup, sessionCopy?.cleanup]),
        },
        resumeConfig,
        initialState,
        persistedSessionFile: sessionCopy ? sessionFile : undefined,
        closeAfterHistory: options?.purpose === "history",
        extensionTimeoutMs: providerOptions.extensionTimeoutMs,
      });
    } catch (error) {
      started.stopStartupCapture();
      await started.runtimeSession.close().catch(() => undefined);
      await started.cleanup?.();
      sessionCopy?.cleanup();
      throw error;
    }
  }

  private createResumedSession(input: {
    started: PiStartedMcpSession;
    resumeConfig: AgentSessionConfig;
    initialState: PiSessionState;
    persistedSessionFile: string | undefined;
    closeAfterHistory: boolean;
    extensionTimeoutMs: number;
  }): PiRpcAgentSession {
    return this.initializeSession(input.started, input.initialState, {
      config: {
        ...input.resumeConfig,
        model: modelToId(input.initialState.model) ?? input.resumeConfig.model,
      },
      paseoToolNames: input.started.paseoToolNames,
      cleanup: input.started.cleanup,
      persistedSessionFile: input.persistedSessionFile,
      closeAfterHistory: input.closeAfterHistory,
      extensionTimeoutMs: input.extensionTimeoutMs,
    });
  }

  private captureStartupSubagents(runtimeSession: PiRuntimeSession) {
    const startupSubagents = new PiStartupSubagentUpdates(this.logger);
    const stopStartupCapture = runtimeSession.onEvent((event) => startupSubagents.capture(event));
    return { startupSubagents, stopStartupCapture };
  }

  private initializeSession(
    started: PiStartedMcpSession,
    initialState: PiSessionState,
    options: Omit<
      PiRpcAgentSessionOptions,
      | "runtimeSession"
      | "initialState"
      | "startupSubagents"
      | "capabilities"
      | "logger"
      | "usagePollScheduler"
    >,
  ): PiRpcAgentSession {
    // Attach the live listener in the same synchronous continuation as the detach.
    started.stopStartupCapture();
    return new PiRpcAgentSession({
      ...options,
      runtimeSession: started.runtimeSession,
      initialState,
      startupSubagents: started.startupSubagents,
      capabilities: capabilitiesForSession(started.supportsMcpServers),
      logger: this.logger,
      usagePollScheduler: this.usagePollScheduler,
    });
  }

  // Pi resumes a session on the model it recorded, or on its default when that model
  // is gone. Switching afterwards keeps a removed model from blocking the resume.
  private async applyResumeModel(
    runtimeSession: PiRuntimeSession,
    requestedModel: string | undefined,
    initialState?: PiSessionState,
    defaultProbe?: {
      runtime: PiRuntime;
      cwd: string;
      launchContext: AgentLaunchContext | undefined;
    },
  ): Promise<PiSessionState> {
    return reconcileResumedModel({
      providerLabel: "Pi",
      runtimeSession,
      requestedModel,
      initialState,
      resolveDefaultModel: defaultProbe ? () => this.findDefaultModel(defaultProbe) : undefined,
      logger: this.logger,
    });
  }

  private async findDefaultModel(input: {
    runtime: PiRuntime;
    cwd: string;
    launchContext: AgentLaunchContext | undefined;
  }): Promise<string | null> {
    let probe: PiRuntimeSession | undefined;
    try {
      probe = await input.runtime.startSession({
        cwd: input.cwd,
        env: input.launchContext?.env,
        wrap: input.launchContext?.wrap,
        noSession: true,
      });
      return modelToId((await probe.getState()).model);
    } catch {
      return null;
    } finally {
      await probe?.close().catch(() => undefined);
    }
  }

  async fetchCatalog(
    options: FetchCatalogOptions,
    context?: ProviderRefreshContext,
  ): Promise<ProviderCatalog> {
    const providerOptions = PiProviderOptionsSchema.parse(options.providerOptions ?? {});
    const runtime = this.resolveRuntime(providerOptions.rpcTimeoutMs);
    let runtimeSession: PiRuntimeSession | undefined;
    let closePromise: Promise<void> | undefined;
    const closeSession = () => {
      if (!runtimeSession) return Promise.resolve();
      closePromise ??= runtimeSession.close();
      return closePromise;
    };
    const handleAbort = () => void closeSession().catch(() => undefined);
    context?.signal.addEventListener("abort", handleAbort, { once: true });
    try {
      await runProviderRefreshActivity(context, "runtime.start", async () => {
        runtimeSession = await runtime.startSession({
          cwd: options.scope === "global" ? homedir() : options.cwd,
          signal: context?.signal,
        });
        if (context?.signal.aborted) await closeSession();
      });
      if (!runtimeSession) throw new Error("Pi catalog runtime did not start");
      const catalogSession = runtimeSession;
      const piModels = await runProviderRefreshActivity(context, "get_available_models", () =>
        catalogSession.getAvailableModels(null),
      );
      // A fresh Pi session starts on the model Pi resolves from its own settings.
      const { model: configuredModel } = await runProviderRefreshActivity(
        context,
        "get_state",
        () => catalogSession.getState(),
      );
      const models = piModels.map((model) => {
        const mapped = mapPiModel(model, PI_PROVIDER);
        const isConfigured =
          model.provider === configuredModel?.provider && model.id === configuredModel?.id;
        if (isConfigured) mapped.isDefault = true;
        return mapped;
      });
      return { models, modes: [] };
    } finally {
      context?.signal.removeEventListener("abort", handleAbort);
      await closeSession();
    }
  }

  async listControls(config: AgentSessionConfig): Promise<AgentDraftControls> {
    return { controls: [], options: config.providerOptions ?? {} };
  }

  async listImportableSessions(
    options?: ListImportableSessionsOptions,
  ): Promise<ImportableProviderSession[]> {
    return await listPiImportableSessions({
      ...options,
      sessionDir: PiProviderOptionsSchema.parse(options?.providerOptions ?? {}).sessionDir,
      runtimeSettings: this.runtimeSettings,
    });
  }

  async importSession(input: ImportProviderSessionInput, context: ImportProviderSessionContext) {
    const importConfig = await readPiImportSessionConfig(input.providerHandleId);
    return importSessionFromPersistence({
      provider: this.provider,
      request: input,
      context,
      resumeSession: this.resumeSession.bind(this),
      config: importConfig,
    });
  }

  async isAvailable(): Promise<boolean> {
    try {
      const launch = await this.resolvePiLaunch();
      const availability = await checkProviderLaunchAvailable(launch);
      return availability.available;
    } catch {
      return false;
    }
  }

  async getDiagnostic(): Promise<{ diagnostic: string }> {
    try {
      const launch = await this.resolvePiLaunch();
      const availability = await checkProviderLaunchAvailable(launch);
      const authConfigPath = join(homedir(), ".pi", "agent", "auth.json");

      return {
        diagnostic: formatProviderDiagnostic("Pi", [
          ...(await buildCommandResolutionDiagnosticRows(launch, {
            knownBinaryNames: [launch.command],
          })),
          ...(await buildBinaryDiagnosticRows(launch, availability)),
          {
            label: "Auth config (~/.pi/agent/auth.json)",
            value: existsSync(authConfigPath) ? "found" : "not found",
          },
        ]),
      };
    } catch (error) {
      this.logger.debug({ err: error }, "Pi diagnostic lookup failed");
      return {
        diagnostic: formatProviderDiagnosticError("Pi", error),
      };
    }
  }

  private resolveRuntime(rpcTimeoutMs: number): PiRuntime {
    return this.runtime ?? createRuntime(this.logger, this.runtimeSettings, rpcTimeoutMs);
  }

  private hasAdapterHint(key: string): boolean {
    if (!this.adapterHints.has(key)) {
      return false;
    }
    this.adapterHints.delete(key);
    this.adapterHints.add(key);
    return true;
  }

  private recordAdapterHint(key: string): void {
    this.adapterHints.delete(key);
    this.adapterHints.add(key);
    if (this.adapterHints.size > MAX_PI_MCP_ADAPTER_HINTS) {
      const oldest = this.adapterHints.values().next().value;
      if (oldest !== undefined) {
        this.adapterHints.delete(oldest);
      }
    }
  }

  private async startSessionWithMcp(input: {
    cwd: string;
    mcpEnv: Record<string, string>;
    wrap: readonly [string, ...string[]] | undefined;
    approveProjectResources: boolean;
    systemPrompt: string | undefined;
    mcpServers: Record<string, McpServerConfig> | undefined;
    paseoToolsCatalog: PaseoToolCatalog | undefined;
    startRuntimeSession: (files: {
      mcpConfigFile: PiTempFile | null;
      paseoExtension: PiTempFile;
    }) => Promise<PiRuntimeSession>;
  }): Promise<PiStartedMcpSession> {
    const toolBridge = await startPiPaseoToolBridge({
      catalog: input.paseoToolsCatalog,
      logger: this.logger,
    });
    try {
      const started = await this.startSessionWithPreparedTools({
        cwd: input.cwd,
        mcpEnv: input.mcpEnv,
        wrap: input.wrap,
        approveProjectResources: input.approveProjectResources,
        systemPrompt: input.systemPrompt,
        mcpServers: input.mcpServers,
        paseoTools: toolBridge?.extensionConfig,
        startRuntimeSession: input.startRuntimeSession,
      });
      return {
        ...started,
        paseoToolNames: toolBridge?.toolNames,
        cleanup: combineCleanup([
          started.cleanup,
          toolBridge ? () => toolBridge.close() : undefined,
        ]),
      };
    } catch (error) {
      await toolBridge?.close().catch(() => undefined);
      throw error;
    }
  }

  private async startSessionWithPreparedTools(input: {
    cwd: string;
    mcpEnv: Record<string, string>;
    wrap: readonly [string, ...string[]] | undefined;
    approveProjectResources: boolean;
    systemPrompt: string | undefined;
    mcpServers: Record<string, McpServerConfig> | undefined;
    paseoTools: PiPaseoToolExtensionConfig | undefined;
    startRuntimeSession: (files: {
      mcpConfigFile: PiTempFile | null;
      paseoExtension: PiTempFile;
    }) => Promise<PiRuntimeSession>;
  }): Promise<PiStartedMcpSession> {
    if (!input.mcpServers || Object.keys(input.mcpServers).length === 0) {
      const paseoExtension = createPiPaseoExtensionFile({
        systemPrompt: input.systemPrompt,
        paseoTools: input.paseoTools,
      });
      let runtimeSession: PiRuntimeSession | null = null;
      let stopStartupCapture: (() => void) | undefined;
      try {
        runtimeSession = await input.startRuntimeSession({ mcpConfigFile: null, paseoExtension });
        const capture = this.captureStartupSubagents(runtimeSession);
        stopStartupCapture = capture.stopStartupCapture;
        const initialState = await runtimeSession.getState();
        return {
          runtimeSession,
          ...capture,
          initialState,
          supportsMcpServers: false,
          cleanup: paseoExtension.cleanup,
        };
      } catch (error) {
        stopStartupCapture?.();
        await runtimeSession?.close().catch(() => undefined);
        paseoExtension.cleanup();
        throw error;
      }
    }

    const adapterHintKey = buildPiMcpAdapterHintKey({
      cwd: input.cwd,
      env: input.mcpEnv,
      wrap: input.wrap,
      approveProjectResources: input.approveProjectResources,
    });
    if (this.hasAdapterHint(adapterHintKey)) {
      try {
        return await this.startAdapterSession({
          mcpServers: input.mcpServers,
          mcpEnv: input.mcpEnv,
          systemPrompt: input.systemPrompt,
          paseoTools: input.paseoTools,
          startRuntimeSession: input.startRuntimeSession,
        });
      } catch (error) {
        if (!isPiUnknownMcpConfigError(error)) {
          throw error;
        }
        this.logger.debug(
          { err: error, cwd: input.cwd },
          "Pi rejected --mcp-config on hinted adapter launch; clearing hint and retrying",
        );
        this.adapterHints.delete(adapterHintKey);
        return this.startOptimisticSession({
          mcpServers: input.mcpServers,
          mcpEnv: input.mcpEnv,
          systemPrompt: input.systemPrompt,
          paseoTools: input.paseoTools,
          adapterHintKey,
          allowAdapterRelaunch: false,
          startRuntimeSession: input.startRuntimeSession,
        });
      }
    }

    return this.startOptimisticSession({
      mcpServers: input.mcpServers,
      mcpEnv: input.mcpEnv,
      systemPrompt: input.systemPrompt,
      paseoTools: input.paseoTools,
      adapterHintKey,
      allowAdapterRelaunch: true,
      startRuntimeSession: input.startRuntimeSession,
    });
  }

  private async startAdapterSession(input: {
    mcpServers: Record<string, McpServerConfig>;
    mcpEnv: Record<string, string>;
    systemPrompt: string | undefined;
    paseoTools: PiPaseoToolExtensionConfig | undefined;
    startRuntimeSession: (files: {
      mcpConfigFile: PiTempFile | null;
      paseoExtension: PiTempFile;
    }) => Promise<PiRuntimeSession>;
  }): Promise<PiStartedMcpSession> {
    const mcpConfigFile = createPiMcpConfigFile(input.mcpServers, {
      piGlobalConfigEnv: input.mcpEnv,
    });
    let paseoExtension: PiTempFile | null = null;
    let runtimeSession: PiRuntimeSession | null = null;
    let stopStartupCapture: (() => void) | undefined;
    try {
      paseoExtension = createPiPaseoExtensionFile({
        systemPrompt: input.systemPrompt,
        paseoTools: input.paseoTools,
      });
      runtimeSession = await input.startRuntimeSession({ mcpConfigFile, paseoExtension });
      const capture = this.captureStartupSubagents(runtimeSession);
      stopStartupCapture = capture.stopStartupCapture;
      const initialState = await runtimeSession.getState();
      return {
        runtimeSession,
        ...capture,
        initialState,
        supportsMcpServers: true,
        cleanup: combineCleanup([mcpConfigFile.cleanup, paseoExtension.cleanup]),
      };
    } catch (error) {
      stopStartupCapture?.();
      await runtimeSession?.close().catch(() => undefined);
      paseoExtension?.cleanup();
      mcpConfigFile.cleanup();
      throw error;
    }
  }

  private async startOptimisticSession(input: {
    mcpServers: Record<string, McpServerConfig>;
    mcpEnv: Record<string, string>;
    systemPrompt: string | undefined;
    paseoTools: PiPaseoToolExtensionConfig | undefined;
    adapterHintKey: string;
    allowAdapterRelaunch: boolean;
    startRuntimeSession: (files: {
      mcpConfigFile: PiTempFile | null;
      paseoExtension: PiTempFile;
    }) => Promise<PiRuntimeSession>;
  }): Promise<PiStartedMcpSession> {
    const builtin = preparePiBuiltinMcpServers(input.mcpServers);
    const paseoExtension = createPiPaseoExtensionFile({
      systemPrompt: input.systemPrompt,
      mcpServers: builtin.servers,
      paseoTools: input.paseoTools,
    });
    let runtimeSession: PiRuntimeSession | null = null;
    let capture: ReturnType<PiRpcAgentClient["captureStartupSubagents"]> | undefined;
    let initialState: PiSessionState;
    let commands: PiRpcSlashCommand[];
    try {
      runtimeSession = await input.startRuntimeSession({ mcpConfigFile: null, paseoExtension });
      capture = this.captureStartupSubagents(runtimeSession);
      [initialState, commands] = await Promise.all([
        runtimeSession.getState(),
        runtimeSession.getCommands(),
      ]);
    } catch (error) {
      capture?.stopStartupCapture();
      await runtimeSession?.close().catch(() => undefined);
      paseoExtension.cleanup();
      throw error;
    }

    if (commands.some(isPiMcpAdapterCommand)) {
      capture.stopStartupCapture();
      await runtimeSession.close().catch(() => undefined);
      paseoExtension.cleanup();
      if (!input.allowAdapterRelaunch) {
        throw new Error(
          "Pi reported pi-mcp-adapter after rejecting --mcp-config as an unknown option",
        );
      }
      this.recordAdapterHint(input.adapterHintKey);
      return this.startAdapterSession(input);
    }

    if (commands.some(isPiBuiltinMcpCommand)) {
      if (builtin.error) {
        capture.stopStartupCapture();
        await runtimeSession.close().catch(() => undefined);
        paseoExtension.cleanup();
        throw builtin.error;
      }
      return {
        runtimeSession,
        ...capture,
        initialState,
        supportsMcpServers: true,
        cleanup: paseoExtension.cleanup,
      };
    }

    return {
      runtimeSession,
      ...capture,
      initialState,
      supportsMcpServers: false,
      cleanup: paseoExtension.cleanup,
    };
  }

  private async resolvePiLaunch(): Promise<ResolvedProviderLaunch> {
    return resolveProviderLaunch({
      commandConfig: this.runtimeSettings?.command,
      defaultBinary: PI_BINARY_COMMAND,
    });
  }
}
