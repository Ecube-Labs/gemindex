import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const COOKIE_NAME = '_oauth2_proxy';

/** oauth2-proxy did not accept the cookie (it answered with its sign-in page or a 401/403). */
export class AuthRejectedError extends Error {}

/**
 * Whether an upstream response means oauth2-proxy rejected the cookie. It serves its sign-in
 * page as `200 text/html` (or redirects / 401 / 403); the MCP endpoint itself only answers
 * with JSON or an event stream.
 */
export function isAuthRejection(response: Response): boolean {
  if (response.status === 401 || response.status === 403) return true;
  if (response.status >= 300 && response.status < 400) return true;
  // A 5xx HTML page is a gateway error, not a sign-in page: report it as is.
  if (!response.ok) return false;
  return (response.headers.get('content-type') ?? '').includes('text/html');
}

export async function startProxy(host: string, cookie?: string): Promise<void> {
  const mcpUrl = `${host}/mcp`;
  console.error(`Connecting to ${mcpUrl}`);

  // Create upstream HTTP client with cookie
  const upstreamClient = new Client({
    name: 'gemindex-proxy-client',
    version: '1.0.0',
  });

  // Custom fetch with optional cookie header
  let rejected = false;
  const customFetch: typeof fetch = async (url, init) => {
    const headers = new Headers(init?.headers);
    if (cookie) {
      headers.set('Cookie', `${COOKIE_NAME}=${cookie}`);
    }

    const response = await fetch(url, {
      ...init,
      headers,
      // Never follow a redirect to the SSO sign-in page with the cookie attached.
      redirect: cookie ? 'manual' : init?.redirect,
    });
    if (cookie && isAuthRejection(response)) {
      rejected = true;
      throw new AuthRejectedError(`Upstream rejected the OAuth cookie (HTTP ${response.status})`);
    }
    return response;
  };

  const httpTransport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    fetch: customFetch,
  });

  try {
    await upstreamClient.connect(httpTransport);
  } catch (error) {
    // The SDK may wrap the fetch error; the flag tells us the cause either way.
    if (rejected) throw new AuthRejectedError('Upstream rejected the OAuth cookie');
    throw error;
  }
  console.error('Connected to upstream MCP server');

  // Create local stdio server using low-level Server for pass-through
  const server = new Server(
    {
      name: 'gemindex-mcp-proxy',
      version: '1.0.0',
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  // Proxy: List Tools
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const result = await upstreamClient.listTools();
    console.error(`Discovered ${result.tools.length} tools from upstream`);
    return result;
  });

  // Proxy: Call Tool
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      const result = await upstreamClient.callTool({
        name: request.params.name,
        arguments: request.params.arguments,
      });
      return result;
    } catch (error) {
      return {
        content: [
          {
            type: 'text' as const,
            text: `Error: ${error instanceof Error ? error.message : 'Unknown error'}`,
          },
        ],
        isError: true,
      };
    }
  });

  // Connect to stdio
  const stdioTransport = new StdioServerTransport();
  await server.connect(stdioTransport);
  console.error('MCP proxy server started (stdio)');
}
