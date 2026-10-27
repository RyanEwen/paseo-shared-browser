import { homedir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { browserTabCloseScopeSchema, browserTabIdSchema } from "../shared/browser";
import { DEVICE_PRESET_IDS } from "../shared/device-presets";
import { MAX_VIEWPORT, MIN_VIEWPORT } from "../shared/viewport-limits";
import { registerDomTools } from "./agent-dom-tools";
import type { JsonValue } from "./runtime-protocol";
import { resolveSupervisorPaths } from "./supervisor";
import { AgentSupervisorClient } from "./supervisor-client";

const TICKET_ENV = "PASEO_SHARED_BROWSER_TICKET";

const pointSchema = z.object({
  x: z.number().finite().nonnegative(),
  y: z.number().finite().nonnegative(),
  width: z.number().finite().positive().max(16_384),
  height: z.number().finite().positive().max(16_384),
});

const inputEventSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("click"),
    point: pointSchema,
    button: z.enum(["left", "right", "middle"]).default("left"),
    clickCount: z.union([z.literal(1), z.literal(2)]).default(1),
  }),
  z.object({ kind: z.literal("move"), point: pointSchema }),
  z.object({
    kind: z.literal("drag"),
    start: pointSchema,
    end: pointSchema,
    button: z.enum(["left", "right", "middle"]).default("left"),
  }),
  z.object({
    kind: z.literal("scroll"),
    point: pointSchema,
    deltaX: z.number().finite().min(-4_000).max(4_000),
    deltaY: z.number().finite().min(-4_000).max(4_000),
  }),
  z.object({ kind: z.literal("type"), text: z.string().min(1).max(4_000) }),
  z.object({
    kind: z.literal("key"),
    key: z.enum([
      "Enter",
      "Tab",
      "Backspace",
      "Delete",
      "Escape",
      "ArrowUp",
      "ArrowDown",
      "ArrowLeft",
      "ArrowRight",
      "Home",
      "End",
      "PageUp",
      "PageDown",
      "Space",
    ]),
  }),
]);

function paseoHome(): string {
  return process.env.PASEO_HOME ?? join(homedir(), ".paseo");
}

function asObject(value: JsonValue): Record<string, JsonValue> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Shared Browser supervisor returned an invalid response");
  return value;
}

function textResult(value: JsonValue) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  };
}

async function main(): Promise<void> {
  const ticket = process.env[TICKET_ENV];
  if (!ticket) throw new Error(`${TICKET_ENV} is required`);
  const client = new AgentSupervisorClient({
    ticket,
    paths: resolveSupervisorPaths(paseoHome()),
  });
  // Keep recovery tools available even when the supervisor connection is stale.
  await client.open().catch(() => undefined);

  const server = new McpServer({
    name: "paseo-shared-browser",
    version: "0.2.2",
  });

  server.registerTool(
    "shared_browser_reconnect",
    {
      description:
        "Reconnect this agent to its existing workspace browser and selected tab. Preserves tabs and drafts, discards old frames and control, and never replays actions. Capture and acquire control again before input. Does not reopen a deliberately closed browser.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => textResult(await client.reconnect()),
  );

  server.registerTool(
    "shared_browser_open",
    {
      description:
        "Explicitly open or reopen this agent's workspace and reconnect. An empty workspace stays empty until navigate or tab_open creates a page. Reuses existing tabs without navigation or control takeover. Saved site data is retained; drafts from a stopped runtime cannot be recovered.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => textResult(await client.reconnect(true)),
  );

  server.registerTool(
    "shared_browser_status",
    {
      description:
        "Read workspace browser state without creating a page or launching Chromium. Empty workspaces report status empty; use navigate with a URL or tab_open for the first page. Agent screenshots last one minute; viewer/control idle budgets are five minutes, with immediate human takeover.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async () => textResult(await client.request("status", {})),
  );

  server.registerTool(
    "shared_browser_capture",
    {
      description:
        "Capture the current shared browser frame, effective policy and frameExpiresAt deadline. Agent screenshots remain eligible for one minute from observation, unless input, navigation, viewport, tab, runtime, attachment or control changes revoke them sooner. Capture before each independent input; a reasoning pause beyond five seconds is allowed within that deadline.",
      inputSchema: z.object({
        quality: z.enum(["low", "medium", "high"]).default("medium"),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ quality }) => {
      const result = await client.request("capture", { quality });
      const data = asObject(result);
      const frame = data.frame;
      const content: Array<
        { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
      > = [
        {
          type: "text",
          text: JSON.stringify(
            {
              ...asObject(data.state ?? null),
              agentPolicy: data.agentPolicy ?? null,
              frameExpiresAt: data.frameExpiresAt ?? null,
            },
            null,
            2,
          ),
        },
      ];
      if (frame && typeof frame === "object" && !Array.isArray(frame)) {
        const image = frame as Record<string, JsonValue>;
        if (typeof image.dataBase64 === "string" && typeof image.mimeType === "string")
          content.push({
            type: "image",
            data: image.dataBase64,
            mimeType: image.mimeType,
          });
      }
      return { content };
    },
  );

  server.registerTool(
    "shared_browser_tabs",
    {
      description:
        "List tabs in this agent's workspace and identify this agent's selected tab. In an opted-in private desktop session, real Chromium print previews appear as Print preview tabs at chrome://print/. Select a preview explicitly; no source-tab relationship is inferred.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async () => textResult(await client.request("tabs.list", {})),
  );

  server.registerTool(
    "shared_browser_print",
    {
      description:
        "Open real Chromium print once for this agent's selected and controlled source tab. Requires an owned private desktop (Graphics: Private desktop on Linux); activates only that source within the private display. Retain the original tab ID, inspect shared_browser_tabs, then select Print preview explicitly. Acknowledgement does not prove a preview opened. If the result is unknown, inspect tabs without repeating Print. After Cancel/Close explicitly reselect the original. OS print/save dialogs are unavailable.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async () => textResult(await client.request("print", {})),
  );

  server.registerTool(
    "shared_browser_tab_open",
    {
      description: "Open and select a new tab in the shared browser profile for this agent only.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async () => textResult(await client.request("tabs.create", {})),
  );

  server.registerTool(
    "shared_browser_tab_select",
    {
      description:
        "Select an existing tab or real Print preview for this agent only. Capture its current frame before sending input, or take a semantic snapshot and acquire control for element actions. After cancelling/closing a preview, explicitly select the original tab ID. OS print/save dialogs are unavailable.",
      inputSchema: z.object({ tabId: browserTabIdSchema }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ tabId }) => textResult(await client.request("tabs.select", { tabId })),
  );

  server.registerTool(
    "shared_browser_tab_close",
    {
      description:
        "Close this agent's selected tab for every viewer without acquiring control. Use scope 'tab' when other tabs remain. To close the final tab and stop this workspace's browser for every viewer and agent, acquire control and explicitly use scope 'last-tab'. Saved site data is retained; unsaved changes are lost. A changed tab list refuses the close, without replay. A stopped browser stays closed until explicitly reopened.",
      inputSchema: z.object({ scope: browserTabCloseScopeSchema.default("tab") }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    async ({ scope }) => textResult(await client.request("tabs.close", { scope })),
  );

  server.registerTool(
    "shared_browser_acquire_control",
    {
      description:
        "Acquire browser control if no human or other viewer currently holds it. The agent idle lease lasts five minutes; humans can take over immediately. Forced takeover by an agent is unavailable.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async () => textResult(await client.request("acquire-control", {})),
  );

  server.registerTool(
    "shared_browser_release_control",
    {
      description: "Release this agent's browser control lease.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async () => textResult(await client.request("release-control", {})),
  );
  server.registerTool(
    "shared_browser_navigate",
    {
      description: "Navigate the shared browser using the agent's current observed state.",
      inputSchema: z.object({
        action: z.discriminatedUnion("kind", [
          z.object({
            kind: z.literal("goto"),
            url: z.string().trim().min(1).max(8_192),
          }),
          z.object({ kind: z.literal("back") }),
          z.object({ kind: z.literal("forward") }),
          z.object({ kind: z.literal("reload") }),
        ]),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ action }) =>
      textResult(
        await client.request("navigate", {
          action: action as unknown as JsonValue,
        }),
      ),
  );

  server.registerTool(
    "shared_browser_input",
    {
      description:
        "Send one input event using the exact frame returned by the latest capture, before its frameExpiresAt deadline (one minute for agents). A reasoning pause beyond five seconds alone does not expire an agent screenshot. Input, navigation, viewport, tab, runtime, native attachment or control changes still revoke it immediately. Never replay an uncertain action.",
      inputSchema: z.object({ event: inputEventSchema }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ event }) =>
      textResult(await client.request("input", { event: event as unknown as JsonValue })),
  );

  server.registerTool(
    "shared_browser_viewport",
    {
      description: "Resize the shared browser viewport using the agent's current observed state.",
      inputSchema: z.object({
        width: z.number().int().min(MIN_VIEWPORT.width).max(MAX_VIEWPORT.width),
        height: z.number().int().min(MIN_VIEWPORT.height).max(MAX_VIEWPORT.height),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async (viewport) =>
      textResult(
        await client.request("viewport", {
          viewport: viewport as unknown as JsonValue,
        }),
      ),
  );

  server.registerTool(
    "shared_browser_device",
    {
      description:
        "Apply the same device or display preset as the human picker, including sharper Pixel capture. Requires control and reloads the current page.",
      inputSchema: z.object({ presetId: z.enum(DEVICE_PRESET_IDS) }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ presetId }) => textResult(await client.request("device", { presetId })),
  );

  registerDomTools(server, client);

  const transport = new StdioServerTransport();
  process.once("exit", () => client.disconnect());
  await server.connect(transport);
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
