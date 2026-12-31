import { describe, expect, test } from "vitest";

import {
  extractTextFromToolResult,
  mapToolDetail,
  parseToolArgs,
  parseToolResult,
  resolveToolCallName,
  resolvePiToolMcpIdentity,
  splitPiToolResultImages,
} from "./tool-call-mapper.js";

describe("Pi tool call mapper", () => {
  test("maps bash args and result to shell detail", () => {
    const toolCall = parseToolArgs("bash", { command: "echo hello" });
    const result = parseToolResult({ output: "hello\n", exitCode: 0 });

    expect(mapToolDetail(toolCall, result)).toEqual({
      type: "shell",
      command: "echo hello",
      output: "hello\n",
      exitCode: 0,
    });
  });

  test("puts the agent's command description above the command", () => {
    const toolCall = parseToolArgs("bash", {
      command: "npm test",
      description: "Running the\n  unit tests",
    });

    expect(mapToolDetail(toolCall)).toMatchObject({
      type: "shell",
      command: "# Running the unit tests\nnpm test",
    });
  });

  test.each([undefined, "", "  \n ", 7])(
    "leaves the command alone when the description is %o",
    (description) => {
      const toolCall = parseToolArgs("bash", { command: "npm test", description });

      expect(mapToolDetail(toolCall)).toMatchObject({ type: "shell", command: "npm test" });
    },
  );

  test("strips control characters from the description", () => {
    const toolCall = parseToolArgs("bash", {
      command: "npm test",
      description: "Running\u0085the\u0007tests\u2028now",
    });

    expect(mapToolDetail(toolCall)).toMatchObject({
      command: "# Running the tests now\nnpm test",
    });
  });

  test("does not repeat a description the command already starts with", () => {
    const toolCall = parseToolArgs("bash", {
      command: "# Running tests\nnpm test",
      description: "Running tests",
    });

    expect(mapToolDetail(toolCall)).toMatchObject({ command: "# Running tests\nnpm test" });
  });

  test("prefers the native edit patch over Pi's display diff", () => {
    const toolCall = parseToolArgs("edit", {
      path: "app.ts",
      old_string: "before",
      new_string: "after",
    });
    const result = parseToolResult({
      details: { diff: " 1|before\n-2|before\n+2|after", patch: "@@ -1 +1 @@\n-before\n+after" },
    });

    expect(mapToolDetail(toolCall, result)).toEqual({
      type: "edit",
      filePath: "app.ts",
      oldString: "before",
      newString: "after",
      unifiedDiff: "@@ -1 +1 @@\n-before\n+after",
    });
  });

  test("turns writes with a captured original file into diff details", () => {
    const toolCall = parseToolArgs("write", { path: "notes.txt", content: "after\n" });

    expect(
      mapToolDetail(toolCall, parseToolResult({ details: { oldContent: "before\n" } })),
    ).toEqual({
      type: "edit",
      filePath: "notes.txt",
      oldString: "before\n",
      newString: "after\n",
      unifiedDiff: undefined,
    });
  });

  test("renders a new write as a diff when its captured original is empty", () => {
    const toolCall = parseToolArgs("write", { path: "notes.txt", content: "created\n" });

    expect(mapToolDetail(toolCall, parseToolResult({ details: { oldContent: "" } }))).toMatchObject(
      {
        type: "edit",
        filePath: "notes.txt",
        oldString: "",
        newString: "created\n",
      },
    );
  });

  test("keeps a result whose patch and original file are not text", () => {
    const details = { patch: { hunks: [] }, oldContent: null };
    const result = parseToolResult({ content: [{ type: "text", text: "Done" }], details });

    expect(mapToolDetail(parseToolArgs("deploy", { target: "a" }), result)).toEqual({
      type: "unknown",
      input: { target: "a" },
      output: result,
    });
    expect(extractTextFromToolResult(result)).toBe("Done");
    expect(mapToolDetail(parseToolArgs("write", { path: "a", content: "b" }), result)).toEqual({
      type: "write",
      filePath: "a",
      content: "b",
    });
  });

  test("keeps a result whose diff is not text", () => {
    const result = parseToolResult({
      content: [{ type: "text", text: "Done" }],
      details: { diff: { hunks: [] } },
    });

    expect(extractTextFromToolResult(result)).toBe("Done");
    const toolCall = parseToolArgs("edit", { path: "a", old_string: "x", new_string: "y" });
    expect(mapToolDetail(toolCall, result)).toMatchObject({ unifiedDiff: undefined });
  });

  test.each([null, "raw log", [1]])("keeps a result whose details are %j", (details) => {
    const result = parseToolResult({ content: [{ type: "text", text: "Done" }], details });

    expect(extractTextFromToolResult(result)).toBe("Done");
    expect(mapToolDetail(parseToolArgs("deploy", {}), result)).toMatchObject({ type: "unknown" });
  });

  test("uses the display diff when the patch is not text", () => {
    const toolCall = parseToolArgs("edit", { path: "a", old_string: "x", new_string: "y" });
    const result = parseToolResult({ details: { patch: { hunks: [] }, diff: "-x\n+y" } });

    expect(mapToolDetail(toolCall, result)).toMatchObject({ unifiedDiff: "-x\n+y" });
  });

  test("preserves ordinary writes as write details", () => {
    const toolCall = parseToolArgs("write", { path: "notes.txt", content: "unchanged\n" });

    expect(mapToolDetail(toolCall, parseToolResult({ text: "Wrote notes.txt" }))).toEqual({
      type: "write",
      filePath: "notes.txt",
      content: "unchanged\n",
    });
  });

  test("maps executed xdev writes to their wrapped tool detail", () => {
    const toolCall = parseToolArgs("write", {
      path: "xd://browser",
      content: "{}",
    });
    const result = parseToolResult({
      content: [{ type: "text", text: "Opened Example Domain" }],
      details: {
        xdev: {
          tool: "browser",
          mode: "execute",
          args: { action: "open", url: "https://example.com" },
          inner: { title: "Example Domain" },
        },
        oldContent: "must not become a file diff",
      },
    });

    expect(mapToolDetail(toolCall, result)).toEqual({
      type: "unknown",
      input: { action: "open", url: "https://example.com" },
      output: {
        content: [{ type: "text", text: "Opened Example Domain" }],
        details: { title: "Example Domain" },
      },
    });
    expect(resolveToolCallName(toolCall, result)).toBe("browser");
  });

  test("does not treat xdev help metadata as an executed inner tool", () => {
    const toolCall = parseToolArgs("write", {
      path: "xd://browser",
      content: "",
    });
    const result = parseToolResult({
      details: {
        xdev: {
          tool: "browser",
          mode: "help",
          inner: "Browser help",
        },
      },
    });

    expect(mapToolDetail(toolCall, result)).toEqual({
      type: "unknown",
      input: { path: "xd://browser", content: "" },
      output: result,
    });
    expect(resolveToolCallName(toolCall, result)).toBe("write");
  });

  test("does not treat malformed xdev metadata as an executed inner tool", () => {
    const toolCall = parseToolArgs("write", {
      path: "xd://browser",
      content: "{}",
    });
    const result = parseToolResult({
      details: {
        xdev: {
          tool: "",
          mode: "execute",
          args: { action: "open" },
          inner: { title: "must not surface" },
        },
      },
    });

    expect(mapToolDetail(toolCall, result)).toEqual({
      type: "unknown",
      input: { path: "xd://browser", content: "{}" },
      output: result,
    });
    expect(resolveToolCallName(toolCall, result)).toBe("write");
  });

  test("surfaces any path-based tool with a supplied patch as an edit", () => {
    const toolCall = parseToolArgs("ast_grep_replace", { path: "src/app.ts", pattern: "old" });
    const result = parseToolResult({ details: { patch: "@@ -1 +1 @@\n-old\n+new" } });

    expect(mapToolDetail(toolCall, result)).toEqual({
      type: "edit",
      filePath: "src/app.ts",
      unifiedDiff: "@@ -1 +1 @@\n-old\n+new",
    });
  });

  test("preserves unknown tool input and parsed output", () => {
    const toolCall = parseToolArgs("custom_tool", { value: 42 });
    const result = parseToolResult({ text: "custom result" });

    expect(mapToolDetail(toolCall, result)).toEqual({
      type: "unknown",
      input: { value: 42 },
      output: { text: "custom result" },
    });
  });

  test("preserves generic task input while running", () => {
    const toolCall = parseToolArgs("task", {
      agent: "explore",
      task: "Trace the Pi provider tool mapper",
    });

    expect(mapToolDetail(toolCall, null)).toEqual({
      type: "unknown",
      input: { agent: "explore", task: "Trace the Pi provider tool mapper" },
      output: null,
    });
  });

  test("preserves completed generic subagent input and result", () => {
    const toolCall = parseToolArgs("subagent", {
      agent: "reviewer",
      task: "Review the Pi mapper change",
    });
    const result = parseToolResult({
      content: [{ type: "text", text: "The mapper change preserves provider status." }],
    });

    expect(mapToolDetail(toolCall, result)).toEqual({
      type: "unknown",
      input: { agent: "reviewer", task: "Review the Pi mapper change" },
      output: result,
    });
  });
  test("extracts object result text blocks for grep, find, and ls search details", () => {
    const result = parseToolResult({
      content: [
        { type: "text", text: "src/alpha.ts:12:needle" },
        { type: "text", text: "src/beta.ts:5:needle" },
      ],
    });

    expect(mapToolDetail(parseToolArgs("grep", { pattern: "needle" }), result)).toEqual({
      type: "search",
      query: "needle",
      toolName: "grep",
      content: "src/alpha.ts:12:needle\nsrc/beta.ts:5:needle",
    });
    expect(
      mapToolDetail(parseToolArgs("find", { pattern: "needle", path: "src", limit: 5 }), result),
    ).toEqual({
      type: "search",
      query: "needle",
      toolName: "search",
      content: "src/alpha.ts:12:needle\nsrc/beta.ts:5:needle",
    });
    expect(mapToolDetail(parseToolArgs("ls", { path: "src" }), result)).toEqual({
      type: "search",
      query: "src",
      content: "src/alpha.ts:12:needle\nsrc/beta.ts:5:needle",
    });
  });

  test("preserves raw string results as grep search content", () => {
    expect(
      mapToolDetail(
        parseToolArgs("grep", { pattern: "needle" }),
        parseToolResult("src/alpha.ts:12:needle"),
      ),
    ).toEqual({
      type: "search",
      query: "needle",
      toolName: "grep",
      content: "src/alpha.ts:12:needle",
    });
  });
});

describe("splitPiToolResultImages", () => {
  test("extracts image blocks and replaces them with [image] placeholders", () => {
    const parsed = parseToolResult({
      content: [
        { type: "text", text: "shot taken" },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
      ],
    });
    const { images, result } = splitPiToolResultImages(parsed);

    expect(images).toEqual([{ data: "aGVsbG8=", mimeType: "image/png" }]);
    expect(result).toEqual({
      content: [
        { type: "text", text: "shot taken" },
        { type: "text", text: "[image]" },
      ],
    });
  });

  test("replaces image-only results with a non-empty placeholder", () => {
    const parsed = parseToolResult({
      content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/jpeg" }],
    });
    const { images, result } = splitPiToolResultImages(parsed);

    expect(images).toHaveLength(1);
    expect(extractTextFromToolResult(result)).toBe("[image]");
  });

  test("passes through string results and results without images", () => {
    expect(splitPiToolResultImages("plain output")).toEqual({
      images: [],
      result: "plain output",
    });
    const textOnly = parseToolResult({ content: [{ type: "text", text: "no images" }] });
    expect(splitPiToolResultImages(textOnly)).toEqual({ images: [], result: textOnly });
    expect(splitPiToolResultImages(null)).toEqual({ images: [], result: null });
  });

  test("keeps other fields on the result object", () => {
    const parsed = parseToolResult({
      exitCode: 0,
      content: [{ type: "image", data: "aGVsbG8=" }],
    });
    const { result } = splitPiToolResultImages(parsed);
    expect(result).toMatchObject({ exitCode: 0 });
  });
});

test("tool-result images remove nested structured image data while preserving metadata", () => {
  const data = Buffer.from("nested screenshot bytes").toString("base64");
  const result = parseToolResult({
    content: [{ type: "image", data, mimeType: "image/png" }],
    structuredContent: {
      content: [{ type: "image", data, mimeType: "image/png", width: 64 }],
      captureId: "capture-1",
      read: { type: "image", data, mimeType: "image/png", note: "Read image file" },
      extra: { data: "keep ordinary data" },
    },
  });
  const split = splitPiToolResultImages(result);
  const detail = mapToolDetail(parseToolArgs("screenshot", {}), split.result);
  expect(JSON.stringify(detail)).not.toContain(data);
  expect(split.images).toEqual([{ data, mimeType: "image/png" }]);
  expect(split.result).toMatchObject({
    structuredContent: {
      content: [{ type: "image", data: "[image]", mimeType: "image/png", width: 64 }],
      captureId: "capture-1",
      read: { type: "image", data: "[image]", mimeType: "image/png", note: "Read image file" },
      extra: { data: "keep ordinary data" },
    },
  });
});

test("splitPiToolResultImages scrubs top-level structuredContent.image.data on projected browser_screenshot results", () => {
  const data = Buffer.from("browser screenshot png bytes").toString("base64");
  const result = parseToolResult({
    content: [
      { type: "text", text: "Captured screenshot (640x480)." },
      { type: "image", data, mimeType: "image/png" },
    ],
    structuredContent: {
      ok: true,
      result: {
        command: "screenshot",
        browserId: "33333333-3333-4333-8333-333333333333",
        mimeType: "image/png",
        width: 640,
        height: 480,
      },
      image: { type: "image", data, mimeType: "image/png" },
      context: { workspaceId: "wks-local-1" },
    },
  });

  const split = splitPiToolResultImages(result);
  const detail = mapToolDetail(parseToolArgs("browser_screenshot", {}), split.result);

  expect(split.images).toEqual([{ data, mimeType: "image/png" }]);
  expect(split.result).toMatchObject({
    content: [
      { type: "text", text: "Captured screenshot (640x480)." },
      { type: "text", text: "[image]" },
    ],
    structuredContent: {
      ok: true,
      result: {
        command: "screenshot",
        browserId: "33333333-3333-4333-8333-333333333333",
        mimeType: "image/png",
        width: 640,
        height: 480,
      },
      image: { type: "image", data: "[image]", mimeType: "image/png" },
      context: { workspaceId: "wks-local-1" },
    },
  });
  expect(JSON.stringify(split.result)).not.toContain(data);
  expect(JSON.stringify(detail)).not.toContain(data);
});

describe("resolvePiToolMcpIdentity", () => {
  test("prefers extension MCP identity and identifies native Paseo tools before results arrive", () => {
    const paseoToolNames = new Set(["list_agents", "speak", "browser_snapshot"]);
    expect(
      resolvePiToolMcpIdentity({
        toolName: "list_agents",
        result: null,
        extensionMcp: { server: "custom", tool: "list_agents" },
        paseoToolNames,
      }),
    ).toEqual({ server: "custom", tool: "list_agents" });
    expect(
      resolvePiToolMcpIdentity({ toolName: "list_agents", result: null, paseoToolNames }),
    ).toEqual({
      server: "paseo",
      tool: "list_agents",
    });
    expect(resolvePiToolMcpIdentity({ toolName: "speak", result: null, paseoToolNames })).toEqual({
      server: "paseo",
      tool: "speak",
    });
    expect(
      resolvePiToolMcpIdentity({ toolName: "browser_snapshot", result: null, paseoToolNames }),
    ).toEqual({
      server: "paseo",
      tool: "browser_snapshot",
    });
    expect(
      resolvePiToolMcpIdentity({ toolName: "bash", result: null, paseoToolNames }),
    ).toBeUndefined();
  });

  test("preserves Paseo identity on error results with empty details, rejects foreign servers, and recovers identity on replay", () => {
    const paseoToolNames = new Set(["list_agents"]);
    const paseoResult = parseToolResult({
      content: [{ type: "text", text: "[]" }],
      details: { server: "paseo", tool: "list_agents" },
    });
    expect(resolvePiToolMcpIdentity({ toolName: "list_agents", result: paseoResult })).toEqual({
      server: "paseo",
      tool: "list_agents",
    });
    // Thrown/aborted Pi tool errors produce `{ content, details: {} }` without server metadata.
    expect(
      resolvePiToolMcpIdentity({
        toolName: "list_agents",
        result: parseToolResult({
          content: [{ type: "text", text: "Invalid tool input" }],
          details: {},
        }),
        paseoToolNames,
      }),
    ).toEqual({ server: "paseo", tool: "list_agents" });
    expect(
      resolvePiToolMcpIdentity({
        toolName: "list_agents",
        result: parseToolResult({
          content: [{ type: "text", text: "from shadowing extension" }],
          details: { server: "other", tool: "list_agents" },
        }),
        paseoToolNames,
      }),
    ).toBeUndefined();
    expect(
      resolvePiToolMcpIdentity({
        toolName: "other_tool",
        result: parseToolResult({ details: { server: "paseo", tool: "list_agents" } }),
      }),
    ).toBeUndefined();
  });
});

describe("Pi tool call mapper edge cases", () => {
  test("omits null optional args, strips unknown keys, and rejects non-finite numbers", () => {
    expect(
      parseToolArgs("read", { path: "a.ts", offset: null, limit: 50, extra: "ignored" }),
    ).toEqual({
      kind: "read",
      toolName: "read",
      args: { path: "a.ts", limit: 50 },
    });
    expect(parseToolArgs("bash", { command: "ls", timeout: Number.NaN })).toEqual({
      kind: "unknown",
      toolName: "bash",
      args: { command: "ls", timeout: Number.NaN },
    });
    expect(parseToolArgs("ls", { path: null, limit: Number.POSITIVE_INFINITY })).toEqual({
      kind: "unknown",
      toolName: "ls",
      args: { path: null, limit: Number.POSITIVE_INFINITY },
    });
    expect(
      parseToolArgs("edit", { path: "a.ts", old_string: "a", oldString: 123, new_string: "b" }),
    ).toEqual({
      kind: "unknown",
      toolName: "edit",
      args: { path: "a.ts", old_string: "a", oldString: 123, new_string: "b" },
    });
  });

  test("strips extra keys on text content blocks while preserving unknown blocks and rejects invalid results", () => {
    expect(
      parseToolResult({
        content: [
          { type: "text", text: "hello", extra: 1 },
          { type: "resource", uri: "file:///x" },
        ],
        exitCode: 0,
        custom: true,
      }),
    ).toEqual({
      content: [
        { type: "text", text: "hello" },
        { type: "resource", uri: "file:///x" },
      ],
      exitCode: 0,
      custom: true,
    });
    expect(parseToolResult({ exitCode: Number.NaN })).toBeNull();
    expect(parseToolResult({ content: "invalid" })).toBeNull();
    expect(parseToolResult({ details: { diff: 42 } })).toEqual({ details: { diff: 42 } });
  });

  test("ignores malformed image blocks when splitting Pi tool result images", () => {
    const parsed = parseToolResult({
      content: [
        { type: "image", data: "", mimeType: "image/png" },
        { type: "image", data: "abc", mimeType: 123 },
      ],
    });
    expect(splitPiToolResultImages(parsed)).toEqual({ images: [], result: parsed });
  });
});
