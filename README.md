# GemIndex

A file search and management platform powered by the Gemini File Search API.

## Tech Stack

- **Monorepo**: Yarn Berry (v4) workspaces
- **Frontend**: React, Vite, TypeScript, TailwindCSS, shadcn/ui, React Query
- **Backend**: Node.js, Koa.js, TypeScript, Axios
- **Linting**: ESLint, Prettier
- **Git Hooks**: Husky, lint-staged, commitlint

## Getting Started

### Prerequisites

- Node.js 18+
- Yarn Berry (included in the project)
- Google AI API Key (obtain from [Google AI Studio](https://aistudio.google.com/apikey))

### Installation

```bash
# Clone the repository
git clone https://github.com/Ecube-Labs/gemindex.git
cd gemindex

# Install dependencies
yarn install
```

### Environment Variables

```bash
# Copy the example environment file
cp apps/api/.env.example apps/api/.env
```

Edit `apps/api/.env` to set your API key:

```env
PORT=4000
GEMINI_API_KEY=your_gemini_api_key_here
```

### Running the Development Server

```bash
# Run all development servers (dashboard + api)
yarn dev

# Or run individually
yarn workspace @gemindex/api dev      # API: http://localhost:4000
yarn workspace @gemindex/dashboard dev # Dashboard: http://localhost:3000
```

## Project Structure

```
gemindex/
├── apps/
│   ├── dashboard/          # React frontend
│   │   ├── src/
│   │   │   ├── components/ # UI components
│   │   │   ├── hooks/      # React Query hooks
│   │   │   ├── lib/        # Utilities, API client
│   │   │   └── types/      # TypeScript types
│   │   └── ...
│   ├── api/                # Koa.js backend
│   │   ├── src/
│   │   │   ├── mcp/        # MCP Server implementation
│   │   │   └── index.ts    # Server entry point
│   │   └── ...
│   └── mcp/                # MCP stdio proxy CLI (@gemindex/mcp)
│       └── src/
│           ├── index.ts    # CLI entry point
│           ├── auth.ts     # OAuth cookie capture (Playwright)
│           └── proxy.ts    # MCP stdio-to-HTTP proxy
├── .husky/                 # Git hooks
├── package.json            # Root workspace configuration
└── tsconfig.json           # Shared TypeScript configuration
```

## Scripts

```bash
# Development
yarn dev                    # Run all development servers
yarn workspace @gemindex/dashboard dev  # Run dashboard only
yarn workspace @gemindex/api dev        # Run API only

# Build
yarn build                  # Build all packages

# Lint & Format
yarn lint                   # Run ESLint
yarn lint:fix               # Auto-fix ESLint issues
yarn format                 # Run Prettier formatting
yarn format:check           # Check Prettier formatting
```

## Docker

### Build Images

```bash
# Build from the root directory
docker build -f apps/api/Dockerfile -t gemindex-api .
docker build -f apps/dashboard/Dockerfile -t gemindex-dashboard .
```

### Run Containers

```bash
# API server
docker run -d \
  -p 4000:4000 \
  -e GEMINI_API_KEY=your_api_key \
  --name gemindex-api \
  gemindex-api

# Dashboard (default API URL: http://api:4000)
docker run -d \
  -p 80:80 \
  --name gemindex-dashboard \
  gemindex-dashboard

# Dashboard with custom API URL
docker run -d \
  -p 80:80 \
  -e API_URL=http://localhost:4000 \
  --name gemindex-dashboard \
  gemindex-dashboard
# or use `host.docker.internal` on Windows/Mac
docker run -d \
  -p 80:80 \
  -e API_URL=http://host.docker.internal:4000 \
  --name gemindex-dashboard \
  gemindex-dashboard
```

### Environment Variables

| App       | Variable            | Default           | Description             |
| --------- | ------------------- | ----------------- | ----------------------- |
| api       | `PORT`              | `4000`            | Server port             |
| api       | `GEMINI_API_KEY`    | -                 | Google AI API key       |
| api       | `MCP_AUTH_ENABLED`  | `false`           | Enable MCP Basic Auth   |
| api       | `MCP_AUTH_USERNAME` | -                 | MCP Basic Auth username |
| api       | `MCP_AUTH_PASSWORD` | -                 | MCP Basic Auth password |
| dashboard | `API_URL`           | `http://api:4000` | Backend API URL         |

## Features

### File Search Store Management

- Create new stores
- List all stores
- Delete stores

### File Management

- Upload files (PDF, TXT, MD, etc.)
- List files in a store
- Delete files

### Semantic Search

- Query documents using natural language
- Get answers with citation information

## API Endpoints

| Method | Endpoint                            | Description             |
| ------ | ----------------------------------- | ----------------------- |
| GET    | `/api/health`                       | Health check            |
| GET    | `/api/stores`                       | List all stores         |
| POST   | `/api/stores`                       | Create a new store      |
| DELETE | `/api/stores/:name`                 | Delete a store          |
| GET    | `/api/stores/:name/files`           | List files in a store   |
| POST   | `/api/stores/:name/files`           | Upload a file           |
| DELETE | `/api/stores/:name/files/:fileName` | Delete a file           |
| POST   | `/api/search`                       | Perform semantic search |
| POST   | `/mcp`                              | MCP Server endpoint     |

## MCP Server

GemIndex provides a Remote MCP (Model Context Protocol) Server that allows AI clients like Claude Desktop and Claude Code to access Gemini File Search functionality.

### MCP Tools (Read-Only)

| Tool            | Description                  | Parameters                                                                          |
| --------------- | ---------------------------- | ----------------------------------------------------------------------------------- |
| `list_stores`   | List all file search stores  | -                                                                                   |
| `get_store`     | Get store details            | `name`                                                                              |
| `list_files`    | List files in a store        | `storeName`                                                                         |
| `search`        | Semantic search with Gemini  | `storeName`, `query`, `systemPrompt?`, `model?`, `temperature?`, `maxOutputTokens?` |
| `get_operation` | Check async operation status | `operationName`                                                                     |

### Client Configuration

#### Option 1: Direct HTTP Connection (Local/No Auth)

**Claude Code (`.mcp.json`)**:

```json
{
  "mcpServers": {
    "knowledge_base": {
      "type": "url",
      "url": "http://localhost:4000/mcp"
    }
  }
}
```

**Claude Desktop (`claude_desktop_config.json`)**:

```json
{
  "mcpServers": {
    "knowledge_base": {
      "url": "http://localhost:4000/mcp",
      "transport": "streamable-http"
    }
  }
}
```

#### Option 2: @gemindex/mcp CLI (OAuth2 Proxy Support)

For environments behind OAuth2 Proxy (e.g., Google SSO), use the `@gemindex/mcp` CLI which automatically captures OAuth cookies via Playwright.

**Claude Code (`.mcp.json`)**:

```json
{
  "mcpServers": {
    "knowledge_base": {
      "type": "stdio",
      "command": "npx",
      "args": ["@gemindex/mcp", "--host=https://gemindex-stage.ecubelabs.xyz"]
    }
  }
}
```

**How it works**: the CLI needs the oauth2-proxy `_oauth2_proxy` cookie and tries these sources in order, stopping at the first valid (unexpired) one:

1. **Cache**: `~/.gemindex/cookies.json`.
2. **Your Chrome profile** (macOS only): reads the cookie from Chrome's cookie DB (`~/Library/Application Support/Google/Chrome/<profile>/Cookies`). If you have opened GemIndex in Chrome, no extra login is needed. Any failure (other OS, access denied, format change) falls through silently to the next step.
3. **Headless re-login**: a headless browser on the dedicated profile `~/.gemindex/browser-profile`. That profile keeps the Google SSO session from your last login, so the cookie usually refreshes without a window.
4. **Login window**: a visible browser on the same dedicated profile. Complete the Google SSO login there.

The cookie is then cached and sent with every proxied MCP request. If the server rejects an unexpired cookie (for example a revoked session), the CLI goes through the steps again on startup and never reuses the rejected value.

Every Claude/Codex session starts its own `gemindex-mcp`, so steps 2–4 are single-flight. They run only when the cache is missing or expired, and only in the process holding `~/.gemindex/login.lock`. The others wait and use the cookie as soon as it lands in the cache. A login window also closes on its own when the cookie shows up in the cache or in Chrome. On SIGINT/SIGTERM or when the MCP client exits, the browser is closed cleanly.

**Keychain prompt (step 2)**: to decrypt Chrome's cookie, macOS asks whether `security` may use "Chrome Safe Storage". Click **Allow**, not **Always Allow**. "Always Allow" adds the system `security` tool to that item's access list for good, so any program you run could then read the key to all your Chrome cookies and saved passwords without asking. With "Allow" you are asked only when the cache needs a new cookie (about once a week), and only by one process at a time. To undo an earlier "Always Allow": open Keychain Access, search "Chrome Safe Storage", open it, go to **Access Control**, and remove `security` from the list. Use `--no-chrome-cookies` to skip this step entirely.

`~/.gemindex/browser-profile` keeps a long-lived Google session. The automated browser does not encrypt it with your Keychain, so treat the folder like a password and remove it with `rm -rf ~/.gemindex/browser-profile` when you no longer need it. `~/.gemindex` is kept owner-only (0700, `cookies.json` 0600).

`--browser-path` only chooses the browser binary for steps 3–4. It does **not** share your Chrome session: Chrome cannot be driven on its default profile. Use `--chrome-profile` to read the cookie from your own Chrome instead.

**CLI Options**:

```bash
gemindex-mcp [options]

Options:
  --host=<url>             Target GemIndex server URL (default: http://localhost:4000)
  --chrome-profile=<dir>   Chrome profile to read the cookie from, e.g. "Profile 1"
                           (default: Default, env: GEMINDEX_CHROME_PROFILE)
  --no-chrome-cookies      Skip reading your Chrome profile (env: GEMINDEX_CHROME_COOKIES=0)
  --browser-path=<path>    Browser binary for the login window (does not share your session)
  --no-auth                Skip OAuth authentication (auto-enabled for localhost)
  --clear, -c              Clear the cached cookie and log in again in the browser
                           (skips the Chrome profile cookie for this run)
  --help, -h               Show help
```

### Authentication (Optional)

MCP Server supports optional Basic Auth via environment variables. Useful for K8s Secret injection.

| Variable            | Description         | Default |
| ------------------- | ------------------- | ------- |
| `MCP_AUTH_ENABLED`  | Enable Basic Auth   | `false` |
| `MCP_AUTH_USERNAME` | Basic Auth username | -       |
| `MCP_AUTH_PASSWORD` | Basic Auth password | -       |

**Example (with auth)**:

```bash
MCP_AUTH_ENABLED=true
MCP_AUTH_USERNAME=gemindex
MCP_AUTH_PASSWORD=your_secret_password
```

**Client with auth**:

```json
{
  "mcpServers": {
    "knowledge_base": {
      "type": "url",
      "url": "http://localhost:4000/mcp",
      "headers": {
        "Authorization": "Basic Z2VtaW5kZXg6eW91cl9zZWNyZXRfcGFzc3dvcmQ="
      }
    }
  }
}
```

### Testing MCP Server

```bash
# Initialize
curl -X POST http://localhost:4000/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","method":"initialize","params":{"protocolVersion":"2024-11-05","clientInfo":{"name":"test","version":"1.0.0"},"capabilities":{}},"id":1}'

# List Tools
curl -X POST http://localhost:4000/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","method":"tools/list","id":2}'

# Call list_stores
curl -X POST http://localhost:4000/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"list_stores","arguments":{}},"id":3}'
```

## Commit Convention

This project follows [Conventional Commits](https://www.conventionalcommits.org/):

```
feat: Add a new feature
fix: Fix a bug
docs: Update documentation
style: Code formatting (no functional changes)
refactor: Code refactoring
test: Add or update tests
chore: Build process or tooling changes
```

## License

MIT License
