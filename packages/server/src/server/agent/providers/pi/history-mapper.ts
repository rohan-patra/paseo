import { failedToolDetail } from "../tool-call-mapper-utils.js";
import { mapCustomMessageToToolCall } from "../custom-message.js";
import type {
  AgentMetric,
  AgentStreamEvent,
  AgentTimelineItem,
  ToolCallDetail,
  McpToolIdentity,
} from "../../agent-sdk-types.js";
import type { MeasuredStep } from "../turn-metrics.js";
import { piReplayedTurns } from "./metrics.js";
import {
  materializeProviderImage,
  renderProviderImageOutputAsAssistantMarkdown,
} from "../provider-image-output.js";
import {
  createPiExtensionHost,
  type PiExtensionEventOutput,
  type PiExtensionHost,
} from "./extensions/index.js";
import type { PiAgentMessage, PiImageContent, PiTextContent } from "./rpc-types.js";
import { mapPiTodoWrite } from "./todo-mapper.js";
import {
  extractTextFromToolResult,
  mapToolDetail,
  parseToolArgs,
  parseToolResult,
  resolvePiToolMcpIdentity,
  splitPiToolResultImages,
  type PiToolResult,
  type PiTrackedToolCall,
  resolveToolCallName,
} from "./tool-call-mapper.js";

export interface PiCapturedUserMessageEntry {
  id: string;
  text: string;
}

export interface PiHistoryMapperHooks {
  mapCustomMessage?: (
    text: string,
    provider: string,
  ) => Extract<AgentStreamEvent, { type: "timeline" }> | null;
  resolveToolCallId?: (toolCallId: string, toolCall: PiTrackedToolCall) => string;
  mapToolDetail?: (
    toolCall: PiTrackedToolCall,
    result: PiToolResult,
    context: { toolCallId: string },
  ) => ToolCallDetail | null;
  paseoToolNames?: ReadonlySet<string>;
  /** Whether the agent may still be executing the transcript's last tool calls. */
  isAgentRunning?: () => boolean;
}

function isTextContentBlock(block: unknown): block is PiTextContent {
  return (
    typeof block === "object" &&
    block !== null &&
    !Array.isArray(block) &&
    Reflect.get(block, "type") === "text" &&
    typeof Reflect.get(block, "text") === "string"
  );
}

export function getUserMessageText(content: string | (PiTextContent | PiImageContent)[]): string {
  if (typeof content === "string") {
    return content;
  }

  const textParts: string[] = [];
  for (const block of content) {
    if (isTextContentBlock(block)) {
      textParts.push(block.text);
    }
  }
  return textParts.join("\n\n");
}

export class PiHistoryMapper {
  private readonly pendingToolCalls = new Map<string, PiTrackedToolCall>();
  /** The todo list on screen after the rows replayed so far. */
  lastTodoItem: Extract<AgentTimelineItem, { type: "todo" }> | null = null;
  private readonly hydrations: Promise<AgentStreamEvent[]>[] = [];
  private userIndex = 0;
  private assistantIndex = 0;
  private customIndex = 0;

  constructor(
    private readonly provider: string,
    private readonly userEntries: readonly PiCapturedUserMessageEntry[] = [],
    private readonly hooks: PiHistoryMapperHooks = {},
    private readonly extensionHost: PiExtensionHost = createPiExtensionHost(),
  ) {}

  async mapMessages(messages: readonly PiAgentMessage[]): Promise<AgentStreamEvent[]> {
    const events: AgentStreamEvent[] = [];

    for (const message of messages) {
      switch (message.role) {
        case "user":
          // A later user message proves earlier calls without a result can no longer be running.
          events.push(...(await this.settleInterruptedToolCalls()));
          events.push(...this.mapUserMessage(message));
          break;
        case "custom":
          events.push(...this.mapCustomMessage(message));
          break;
        case "assistant":
          events.push(...this.mapAssistantMessage(message));
          break;
        case "toolResult":
          events.push(...(await this.mapToolResultMessage(message)));
          break;
        case "bashExecution":
          events.push(this.mapBashExecutionMessage(message));
          break;
      }
    }

    return events;
  }

  /** Settles calls that never got a result once the history ends while the agent is idle. */
  async settleOpenToolCallsAtEnd(): Promise<AgentStreamEvent[]> {
    return this.hooks.isAgentRunning?.() ? [] : this.settleInterruptedToolCalls();
  }

  async hydrate(): Promise<AgentStreamEvent[]> {
    return (await Promise.all(this.hydrations)).flat();
  }

  private async settleInterruptedToolCalls(): Promise<AgentStreamEvent[]> {
    const events: AgentStreamEvent[] = [];
    for (const [toolCallId, tracked] of this.pendingToolCalls) {
      events.push(
        ...(await this.mapToolResultMessage({
          role: "toolResult",
          toolCallId,
          toolName: tracked.toolName,
          content: [{ type: "text", text: "Interrupted" }],
          isError: true,
        })),
      );
    }
    return events;
  }

  private mapUserMessage(message: Extract<PiAgentMessage, { role: "user" }>): AgentStreamEvent[] {
    const text = getUserMessageText(message.content);
    this.userIndex += 1;
    if (!text) {
      return [];
    }
    const userEntry = this.userEntries[this.userIndex - 1];
    return [
      {
        type: "timeline",
        provider: this.provider,
        item: {
          type: "user_message",
          text,
          ...(userEntry ? { messageId: userEntry.id } : {}),
        },
      },
    ];
  }

  private mapCustomMessage(
    message: Extract<PiAgentMessage, { role: "custom" }>,
  ): AgentStreamEvent[] {
    const extensionMapping = this.extensionHost.mapCustomMessage(message);
    const extensionEvents = this.extensionEvents(extensionMapping);
    if (message.display === false) return extensionEvents;
    const text = getUserMessageText(message.content);
    const mappedEvent = text ? this.hooks.mapCustomMessage?.(text, this.provider) : null;
    if (mappedEvent) {
      return [...extensionEvents, mappedEvent];
    }
    return [
      ...extensionEvents,
      ...(text
        ? [
            {
              type: "timeline",
              provider: this.provider,
              item: mapCustomMessageToToolCall(
                message,
                text,
                `${this.provider}-custom-${++this.customIndex}`,
              ),
            } as AgentStreamEvent,
          ]
        : []),
    ];
  }

  private mapAssistantMessage(
    message: Extract<PiAgentMessage, { role: "assistant" }>,
  ): AgentStreamEvent[] {
    const events: AgentStreamEvent[] = [];
    this.assistantIndex += 1;
    const messageId =
      message.responseId || `${this.provider}-history-assistant-${this.assistantIndex}`;
    for (const [contentIndex, content] of message.content.entries()) {
      if (content.type === "text" && content.text) {
        events.push({
          type: "timeline",
          provider: this.provider,
          item: { type: "assistant_message", text: content.text, messageId },
        });
        continue;
      }
      if (content.type === "thinking" && content.thinking) {
        events.push({
          type: "timeline",
          provider: this.provider,
          item: {
            type: "reasoning",
            text: content.thinking,
            reasoningId: `${messageId}:reasoning:${contentIndex}`,
          },
        });
        continue;
      }
      if (content.type === "toolCall") {
        const tracked = parseToolArgs(content.name, content.arguments);
        this.pendingToolCalls.set(content.id, tracked);
        const mapping = this.extensionHost.mapToolCall({
          callId: content.id,
          toolName: tracked.toolName,
          args: tracked.args,
          status: "running",
          result: null,
        });
        if (!mapPiTodoWrite(tracked.toolName, tracked.args)) {
          const detail = this.mapToolDetail(content.id, tracked, null, mapping?.detail);
          const mcp = resolvePiToolMcpIdentity({
            toolName: tracked.toolName,
            result: null,
            extensionMcp: mapping?.mcp,
            paseoToolNames: this.hooks.paseoToolNames,
          });
          if (detail)
            events.push({
              type: "timeline",
              provider: this.provider,
              item: {
                type: "tool_call",
                callId: this.resolveToolCallId(content.id, tracked),
                name: mapping?.name ?? tracked.toolName,
                ...(mcp ? { mcp } : {}),
                status: "running",
                detail,
                error: null,
              },
            });
        }
        events.push(...this.extensionEvents(mapping));
      }
    }
    return events;
  }

  private async mapToolResultMessage(
    message: Extract<PiAgentMessage, { role: "toolResult" }>,
  ): Promise<AgentStreamEvent[]> {
    const tracked =
      this.pendingToolCalls.get(message.toolCallId) ?? parseToolArgs(message.toolName, null);
    this.pendingToolCalls.delete(message.toolCallId);
    const { images, result } = splitPiToolResultImages(
      parseToolResult({ content: message.content, details: message.details }),
    );
    const mapping = this.extensionHost.mapToolCall({
      callId: message.toolCallId,
      toolName: tracked.toolName,
      args: tracked.args,
      status: message.isError ? "failed" : "completed",
      result,
    });
    const extensionEvents = this.extensionEvents(mapping);
    const imageEvents: AgentStreamEvent[] = [];
    for (const [imageIndex, image] of images.entries()) {
      const item = await renderProviderImageOutputAsAssistantMarkdown(image, {
        materialize: materializeProviderImage,
        toolCallId: message.toolCallId,
        imageIndex,
      });
      if (item) imageEvents.push({ type: "timeline", provider: this.provider, item });
    }
    const todo = message.isError ? null : mapPiTodoWrite(tracked.toolName, tracked.args);
    if (todo) {
      if (JSON.stringify(todo) === JSON.stringify(this.lastTodoItem)) {
        return [...imageEvents, ...extensionEvents];
      }
      this.lastTodoItem = todo;
      return [
        { type: "timeline", provider: this.provider, item: todo },
        ...imageEvents,
        ...extensionEvents,
      ];
    }
    const detail = this.mapToolDetail(message.toolCallId, tracked, result, mapping?.detail);
    if (!detail) return [...imageEvents, ...extensionEvents];
    return [
      {
        type: "timeline",
        provider: this.provider,
        item: toToolResultTimelineItem({
          callId: this.resolveToolCallId(message.toolCallId, tracked),
          name: mapping?.name ?? resolveToolCallName(tracked, result),
          mcp: resolvePiToolMcpIdentity({
            toolName: tracked.toolName,
            result,
            extensionMcp: mapping?.mcp,
            paseoToolNames: this.hooks.paseoToolNames,
          }),
          isError: Boolean(message.isError),
          detail,
          errorText: mapping?.error ?? extractTextFromToolResult(result) ?? "Tool call failed",
        }),
      },
      ...imageEvents,
      ...extensionEvents,
    ];
  }

  private extensionEvents(mapping: PiExtensionEventOutput | undefined): AgentStreamEvent[] {
    if (!mapping) return [];
    for (const event of mapping.events) {
      if (event.type === "timeline" && event.item.type === "todo") this.lastTodoItem = event.item;
    }
    this.hydrations.push(mapping.hydration);
    return mapping.events;
  }

  private mapBashExecutionMessage(
    message: Extract<PiAgentMessage, { role: "bashExecution" }>,
  ): AgentStreamEvent {
    const detail: ToolCallDetail = {
      type: "shell",
      command: message.command,
      output: message.output,
      exitCode: message.exitCode ?? null,
    };
    return {
      type: "timeline",
      provider: this.provider,
      item: {
        type: "tool_call",
        callId: `pi-bash-${message.timestamp}`,
        name: "bash",
        status: message.cancelled ? "canceled" : "completed",
        detail,
        error: null,
      },
    };
  }

  private resolveToolCallId(toolCallId: string, toolCall: PiTrackedToolCall): string {
    return this.hooks.resolveToolCallId?.(toolCallId, toolCall) ?? toolCallId;
  }

  private mapToolDetail(
    toolCallId: string,
    toolCall: PiTrackedToolCall,
    result: PiToolResult,
    extensionDetail?: ToolCallDetail,
  ): ToolCallDetail | null {
    const hook = this.hooks.mapToolDetail;
    return hook
      ? hook(toolCall, result, { toolCallId })
      : (extensionDetail ?? mapToolDetail(toolCall, result));
  }
}

export async function* streamPiHistory(
  provider: string,
  messages: PiAgentMessage[],
  userEntries: readonly PiCapturedUserMessageEntry[] = [],
  hooks: PiHistoryMapperHooks = {},
  // At most eight 2 MiB child files per replay; remaining cards keep their summaries.
  extensionHost: PiExtensionHost = createPiExtensionHost(undefined, undefined, 16 * 1024 * 1024),
  signal?: AbortSignal,
): AsyncGenerator<AgentStreamEvent, PiHistoryReplay> {
  const mapper = new PiHistoryMapper(provider, userEntries, hooks, extensionHost);
  const turns = piReplayedTurns();
  const replay: PiHistoryReplay = { lastReply: null, lastTodoItem: null };
  // Each finished turn's metrics follow its rows, as they do live.
  const turnCompleted = (metrics: AgentMetric[]): AgentStreamEvent[] =>
    metrics.length ? [{ type: "turn_completed", provider, metrics }] : [];
  for (const message of messages) {
    if (signal?.aborted) return replay;
    const events = [
      ...turnCompleted(turns.observe(message)),
      ...(await mapper.mapMessages([message])),
    ];
    for (const event of events) {
      if (signal?.aborted) return replay;
      yield event;
    }
  }
  yield* await mapper.settleOpenToolCallsAtEnd();
  yield* turnCompleted(turns.end());
  replay.lastReply = turns.lastReply;
  replay.lastTodoItem = mapper.lastTodoItem;
  for (const event of await mapper.hydrate()) {
    if (signal?.aborted) return replay;
    yield event;
  }
  return replay;
}

export interface PiHistoryReplay {
  /** The most recent reply replayed, for the session's metrics. */
  lastReply: MeasuredStep | null;
  /** The last todo list replayed, so the live stream does not show it again. */
  lastTodoItem: Extract<AgentTimelineItem, { type: "todo" }> | null;
}

function toToolResultTimelineItem(input: {
  callId: string;
  name: string;
  mcp: McpToolIdentity | undefined;
  isError: boolean;
  detail: ToolCallDetail;
  errorText: string;
}): AgentTimelineItem {
  if (input.isError) {
    return {
      type: "tool_call",
      callId: input.callId,
      name: input.name,
      ...(input.mcp ? { mcp: input.mcp } : {}),
      status: "failed",
      detail: failedToolDetail(input.detail, input.errorText),
      error: input.errorText,
    };
  }
  return {
    type: "tool_call",
    callId: input.callId,
    name: input.name,
    ...(input.mcp ? { mcp: input.mcp } : {}),
    status: "completed",
    detail: input.detail,
    error: null,
  };
}
