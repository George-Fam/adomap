// adomap-mcp: a read-only MCP server on stdio. Every answer comes from `adomap-cli snapshot`, and
// for the pace tools `adomap-cli history`.
// stdout carries the MCP protocol only; diagnostics go to stderr.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { HistoryRequest } from '../../src/api/generated/HistoryRequest';
import { findCli, runHistory, runSnapshot, systemLookup, ToolError } from './cli';
import { historyOf, rememberRefreshes } from './source';
import { runTool, sourceArgs, toolImages, TOOLS, type Tool } from './tools';

declare const __VERSION__: string;

const load = rememberRefreshes((req) => runSnapshot(findCli(systemLookup()), req));
const runHistoryOf = (project: string, req: HistoryRequest) => runHistory(findCli(systemLookup()), project, req);

const server = new McpServer(
  { name: 'adomap-mcp', version: __VERSION__ },
  {
    instructions:
      'Read-only views of an Azure DevOps project computed by adomap: summary, rollup, waves, blockers, attention, ' +
      'dependency chains, sprint review, pace (burndown, cumulative flow, velocity, forecast, cycle time, critical path), search. Data comes from the adomap desktop app (adomap-cli). ' +
      'Pass refresh: true to fetch fresh data, needed for a project the app has never refreshed. ' +
      "The pace tools return the app's chart as a PNG image with image: true.",
  },
);

const fail = (text: string): CallToolResult => ({ content: [{ type: 'text', text }], isError: true });

async function call(tool: Tool, args: Record<string, unknown>): Promise<CallToolResult> {
  try {
    const source = sourceArgs(args);
    tool.precheck?.(args);
    const doc = await load(source);
    // The history of the project the snapshot is of, whatever the app shows now.
    const env = { history: historyOf(runHistoryOf, doc.project) };
    const result = await runTool(tool, doc, args, env);
    const text = tool.text ? tool.text(result) : JSON.stringify(result);
    return { content: [{ type: 'text', text }, ...(await toolImages(tool, doc, args, env))] };
  } catch (e) {
    if (e instanceof ToolError) return fail(e.message);
    const message = e instanceof Error ? e.message : String(e);
    process.stderr.write(`adomap-mcp: ${tool.name} failed: ${message}\n`);
    return fail(`${tool.name} failed: ${message}`);
  }
}

for (const tool of TOOLS) {
  server.registerTool(
    tool.name,
    {
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args: Record<string, unknown>) => call(tool, args),
  );
}

server.connect(new StdioServerTransport()).catch((e: unknown) => {
  process.stderr.write(`adomap-mcp: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 1;
});
