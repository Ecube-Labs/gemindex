#!/usr/bin/env node
import { AuthRejectedError, startProxy } from './proxy.js';
import { ensureAuthenticated, clearCookie } from './auth.js';
import { installShutdownHandlers, shutdown } from './shutdown.js';

const DEFAULT_HOST = 'http://localhost:4000';

interface ParsedArgs {
  host: string;
  clear: boolean;
  help: boolean;
  noAuth: boolean;
  browserPath?: string;
  chromeProfile?: string;
  useChromeCookies: boolean;
}

function parseArgs(): ParsedArgs {
  const args = process.argv.slice(2);
  let host = DEFAULT_HOST;
  let clear = false;
  let help = false;
  let noAuth = false;
  let browserPath: string | undefined;
  let chromeProfile = process.env.GEMINDEX_CHROME_PROFILE || undefined;
  let useChromeCookies = process.env.GEMINDEX_CHROME_COOKIES !== '0';

  for (const arg of args) {
    if (arg.startsWith('--host=')) {
      host = arg.split('=')[1] || DEFAULT_HOST;
    } else if (arg.startsWith('--browser-path=')) {
      browserPath = arg.split('=').slice(1).join('='); // Handle paths with '='
    } else if (arg.startsWith('--chrome-profile=')) {
      chromeProfile = arg.split('=').slice(1).join('=') || undefined;
    } else if (arg === '--no-chrome-cookies') {
      useChromeCookies = false;
    } else if (arg === '--clear' || arg === '-c') {
      clear = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--no-auth') {
      noAuth = true;
    }
  }

  // Auto-detect localhost - skip auth
  if (host.includes('localhost') || host.includes('127.0.0.1')) {
    noAuth = true;
  }

  return { host, clear, help, noAuth, browserPath, chromeProfile, useChromeCookies };
}

function printHelp(): void {
  console.log(`
@gemindex/mcp - MCP stdio proxy for GemIndex

Usage:
  gemindex-mcp [options]

Options:
  --host=<url>          Target GemIndex server URL
                        Default: ${DEFAULT_HOST}
  --chrome-profile=<dir> Chrome profile to read the login cookie from (macOS)
                        Default: Default (env: GEMINDEX_CHROME_PROFILE)
                        Examples: "Default", "Profile 1"
  --no-chrome-cookies   Do not read cookies from your Chrome profile
                        (env: GEMINDEX_CHROME_COOKIES=0)
  --browser-path=<path> Browser executable used for the login window
                        Example: /Applications/Google Chrome.app/Contents/MacOS/Google Chrome
                        This only picks the binary; it does NOT share your Chrome session.
  --no-auth             Skip OAuth authentication (auto-enabled for localhost)
  --clear, -c           Clear the cached cookie and log in again in the browser
                        (skips your Chrome profile's cookie for this run)
  --help, -h            Show this help message

Configuration (.mcp.json):
  {
    "mcpServers": {
      "gemindex": {
        "type": "stdio",
        "command": "npx",
        "args": ["@gemindex/mcp", "--host=https://gemindex-stage.ecubelabs.xyz"]
      }
    }
  }

How the OAuth cookie is found (first hit wins):
  1. Cache: ~/.gemindex/cookies.json
  2. Your Chrome profile's cookie DB (macOS). macOS asks for Keychain access to
     "Chrome Safe Storage": click "Allow", NOT "Always Allow" (that lets any local
     program read the key to all your Chrome cookies and passwords without asking).
  3. Headless browser on the dedicated profile ~/.gemindex/browser-profile
  4. A login window on that same profile
  Steps 2-4 run in one gemindex-mcp process at a time (~/.gemindex/login.lock), only
  when the cache is missing or expired; the others wait and reuse the cookie it saves.
`);
}

async function main(): Promise<void> {
  const { host, clear, help, noAuth, browserPath, chromeProfile, useChromeCookies } = parseArgs();

  if (help) {
    printHelp();
    process.exit(0);
  }

  installShutdownHandlers();

  // Values the server is known to refuse: never accepted again from any source this run.
  const rejectedValues: string[] = [];
  if (clear) {
    const cleared = clearCookie(host);
    if (cleared) rejectedValues.push(cleared);
  }
  const authOptions = {
    browserPath,
    chromeProfile,
    useChromeCookies,
    forceLogin: clear,
    rejectedValues,
  };

  try {
    let cookie: string | undefined;

    if (!noAuth) {
      // Ensure we have valid OAuth cookie
      cookie = await ensureAuthenticated(host, authOptions);
    } else {
      console.error('Skipping OAuth authentication');
    }

    // Start MCP proxy server (stdio)
    try {
      await startProxy(host, cookie);
    } catch (error) {
      if (!(error instanceof AuthRejectedError) || !cookie) throw error;
      // The cookie is unexpired but the server refused it (revoked session, rotated secret).
      // Resolve again with the same options (so `--clear` still skips Chrome), refusing every
      // value rejected so far from any source, the browser included. The cache is not cleared
      // here: another process may already have replaced it with a good cookie.
      console.error('[gemindex-mcp] upstream rejected the cookie; getting a new one');
      rejectedValues.push(cookie);
      cookie = await ensureAuthenticated(host, authOptions);
      await startProxy(host, cookie);
    }
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : 'Unknown error'}`);
    await shutdown(1);
  }
}

main();
