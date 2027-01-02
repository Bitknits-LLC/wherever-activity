// POST /mcp: the read API as MCP tools, for interactive use from claude.ai. Stateless
// Streamable HTTP: a fresh server per request, JSON responses, no sessions. OAuth in front
// of it is index.ts's; this file sees only requests with a valid token.

import { insufficientScope, type OAuthResourceAuth } from '@cloudflare/workers-oauth-provider';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import { DEFAULT_EPISODES, MAX_EPISODES, readActivity, type ActivityEndpoint } from './activity';
import { json } from './http';
import type { Env } from './types';

export const READ_SCOPE = 'activity:read';

const days = z
  .number()
  .int()
  .min(1)
  .max(365)
  .optional()
  .describe('Window in days, newest first. Default 30, max 365.');

const PRIVACY =
  'Feeds the listener marked private appear as private:<hash>, stable across calls; titles are kept. Listen time is in minutes.';

interface ToolSpec {
  endpoint: ActivityEndpoint;
  title: string;
  description: string;
  windowed: boolean;
}

const TOOLS: ToolSpec[] = [
  {
    endpoint: 'summary',
    title: 'Listening summary',
    description:
      'Listening totals for the window, the local time-of-day and day-of-week shape, active days, top shows by listen time and by completion, and installs.',
    windowed: true,
  },
  {
    endpoint: 'shows',
    title: 'Per-show listening',
    description:
      'Per show: listen time in the window, episodes started and finished, completion rate, typical playback rate, episodes found, followed. Also follows with no plays. At most 200 rows.',
    windowed: true,
  },
  {
    endpoint: 'episodes',
    title: 'Recent episodes',
    description:
      'Episodes listened in the window with progress, finished, markedDone, and abandoned (unfinished, idle 7 days, short of 90%). Each episode’s stats cover its whole history. Newest first, 200 rows unless `limit` is set; when nextOffset is not null, pass it as `offset` for the next page.',
    windowed: true,
  },
  {
    endpoint: 'library',
    title: 'Followed shows',
    description:
      'The current follow list, unioned across installs. `since` is null with followedBeforeRecording for follows that predate recording.',
    windowed: false,
  },
  {
    endpoint: 'intents',
    title: 'Searches and queue',
    description: 'Searches performed, queue additions and removals, and episodes marked done, in the window. At most 200 rows.',
    windowed: true,
  },
  {
    endpoint: 'browsing',
    title: 'Browsing without playing',
    description:
      'Shows and episodes viewed with no play in the following day, one entry each with views and dwellSeconds. Skims under 10 s are counted; includeSkims lists them. At most 200 rows.',
    windowed: true,
  },
];

function buildServer(env: Env): McpServer {
  const server = new McpServer({ name: 'wherever-activity', version: '0.1.0' });
  for (const tool of TOOLS) {
    const inputSchema: Record<string, z.ZodType> = {};
    if (tool.windowed) inputSchema.days = days;
    if (tool.endpoint === 'browsing') {
      inputSchema.includeSkims = z.boolean().optional().describe('List skims (views under 10 s) too.');
    }
    if (tool.endpoint === 'episodes') {
      inputSchema.limit = z
        .number()
        .int()
        .min(1)
        .max(MAX_EPISODES)
        .optional()
        .describe(`Rows per page. Default ${DEFAULT_EPISODES}, max ${MAX_EPISODES}.`);
      inputSchema.offset = z.number().int().min(0).optional().describe('Rows to skip: nextOffset from the previous page.');
    }
    server.registerTool(
      `activity_${tool.endpoint}`,
      {
        title: tool.title,
        description: `${tool.description} ${PRIVACY}`,
        inputSchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async (args: { days?: number; limit?: number; offset?: number; includeSkims?: boolean }) => {
        const url = new URL('https://mcp.invalid/');
        if (args.days !== undefined) url.searchParams.set('days', String(args.days));
        if (args.limit !== undefined) url.searchParams.set('limit', String(args.limit));
        if (args.offset !== undefined) url.searchParams.set('offset', String(args.offset));
        if (args.includeSkims) url.searchParams.set('skims', '1');
        const result = await readActivity(env, tool.endpoint, url);
        return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
      },
    );
  }
  return server;
}

export async function handleMcp(request: Request, env: Env, auth: OAuthResourceAuth): Promise<Response> {
  if (!auth.scope.includes(READ_SCOPE)) return insufficientScope(auth, [READ_SCOPE]);
  if (!env.HASH_KEY) return json({ error: 'not configured' }, 503);

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  const server = buildServer(env);
  await server.connect(transport);
  return transport.handleRequest(request);
}
