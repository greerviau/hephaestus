import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

export interface ModelRequest {
  /** The names of the tools the agent offered the model. */
  tools: string[];
  messages: { role: string; content?: unknown; tool_call_id?: string }[];
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => (body += chunk));
    request.on("end", () => {
      resolve(body);
    });
    request.on("error", reject);
  });
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`);
    });
  });
}

function close(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) =>
    server.close(() => {
      resolve();
    }),
  );
}

// read_file is tried directly and through tool_call, because Hermes's tool search can reach tools
// that the session's own tool list leaves out.
export const MODEL_SCRIPT: [string, Record<string, unknown>][] = [
  ["read_file", { path: "/etc/hostname" }],
  ["tool_search", { queries: ["status", "read file"] }],
  ["tool_call", { calls: [{ name: "read_file", arguments: { path: "/etc/hostname" } }] }],
];

/**
 * Stands in for the model and records each request, so a test sees what Hermes offered and
 * answered. The model makes the script's tool calls in turn, one per reply, then says it is done.
 */
export async function startFakeModel(
  script: readonly [string, Record<string, unknown>][] = MODEL_SCRIPT,
): Promise<{
  url: string;
  requests: ModelRequest[];
  close: () => Promise<void>;
}> {
  const requests: ModelRequest[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    void readBody(request).then((text) => {
      if (!request.url?.endsWith("/chat/completions")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({ object: "list", data: [{ id: "fake-model", object: "model" }] }),
        );
        return;
      }
      const body = JSON.parse(text) as {
        stream?: boolean;
        tools?: { function: { name: string } }[];
        messages: ModelRequest["messages"];
      };
      requests.push({
        tools: (body.tools ?? []).map((tool) => tool.function.name),
        messages: body.messages,
      });
      const step = body.messages.filter((message) => message.role === "tool").length;
      const call = script[step];
      const answered = call === undefined;
      const toolCall = {
        index: 0,
        id: `call_${String(step)}`,
        type: "function",
        function: { name: call?.[0], arguments: JSON.stringify(call?.[1]) },
      };
      const message = answered
        ? { role: "assistant", content: "Done." }
        : { role: "assistant", content: null, tool_calls: [toolCall] };
      const finish = answered ? "stop" : "tool_calls";
      const base = { id: "fake", created: 0, model: "fake-model" };
      if (body.stream === true) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        const chunk = (delta: unknown, reason: string | null): string =>
          `data: ${JSON.stringify({
            ...base,
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta, finish_reason: reason }],
          })}\n\n`;
        response.write(chunk(message, null));
        response.write(chunk({}, finish));
        response.end("data: [DONE]\n\n");
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          ...base,
          object: "chat.completion",
          choices: [{ index: 0, message, finish_reason: finish }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
  const url = await listen(server);
  return { url: `${url}/v1`, requests, close: () => close(server) };
}

/** An MCP server with one tool, standing in for Hephaestus's, that answers only the given bearer token. */
export async function startFakeMcp(
  token: string,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((request, response) => {
    void readBody(request).then(async (text) => {
      if (request.headers.authorization !== `Bearer ${token}`) {
        response.writeHead(401).end();
        return;
      }
      const mcp = new McpServer({ name: "hephaestus", version: "1.0.0" });
      mcp.registerTool("get_status", { description: "The factory's status." }, () => ({
        content: [{ type: "text", text: "Idle." }],
      }));
      const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
      response.on("close", () => {
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport);
      await transport.handleRequest(request, response, text === "" ? undefined : JSON.parse(text));
    });
  });
  const url = await listen(server);
  return { url: `${url}/mcp`, close: () => close(server) };
}
