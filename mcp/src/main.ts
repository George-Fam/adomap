// adomap-mcp: a read-only MCP server on stdio. Every answer comes from `adomap-cli snapshot`.
// stdout carries the MCP protocol only; diagnostics go to stderr.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { findCli, runSnapshot, systemLookup, ToolError } from './cli';
import { rememberRefreshes } from './source';
import { runTool, sourceArgs, TOOLS } from './tools';

declare const __VERSION__: string;

const load = rememberRefreshes((req) => runSnapshot(findCli(systemLookup()), req));

// `Server` (not `McpServer`): its tools take plain JSON Schema, so no schema library is needed.
const server = new Server(
  { name: 'adomap-mcp', version: __VERSION__ },
  {
    capabilities: { tools: {} },
    instructions:
      'Read-only views of an Azure DevOps project computed by adomap: summary, rollup, waves, blockers, attention, ' +
      'dependency chains, sprint review, search. Data comes from the adomap desktop app (adomap-cli). ' +
      'Pass refresh: true to fetch fresh data, needed for a project the app has never refreshed.',
  },
);

server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  })),
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const tool = TOOLS.find((t) => t.name === request.params.name);
  const fail = (text: string): { content: Array<{ type: 'text'; text: string }>; isError: true } => ({
    content: [{ type: 'text', text }],
    isError: true,
  });
  if (!tool) return fail(`Unknown tool: ${request.params.name}`);
  const args = request.params.arguments ?? {};
  try {
    const doc = await load(sourceArgs(args));
    return { content: [{ type: 'text', text: JSON.stringify(runTool(tool, doc, args)) }] };
  } catch (e) {
    if (e instanceof ToolError) return fail(e.message);
    process.stderr.write(`adomap-mcp: ${tool.name} failed: ${e instanceof Error ? e.message : String(e)}\n`);
    return fail(`${tool.name} failed: ${e instanceof Error ? e.message : String(e)}`);
  }
});

server.connect(new StdioServerTransport()).catch((e: unknown) => {
  process.stderr.write(`adomap-mcp: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 1;
});
