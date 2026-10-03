# Sketchpad MCP

**Draw your mental model, send it to your AI, get feedback drawn back onto your sketch.**

When you're learning something like system design, typing out "the client calls the API, which writes to a queue, which a worker reads from…" is slow and lossy. Sketchpad gives you a whiteboard inside the conversation:

1. Ask Claude *"let me sketch it"*. A sketchpad opens in the chat.
2. Draw boxes and arrows (or use the system-design palette: Client, Service, Database, Queue, Cache, External, Boundary), then press **Send sketch**.
3. Claude gets **your drawing as structure, not only as pixels**: every component, boundary, and connection, plus a Mermaid version and the image.
4. Claude replies, and can **draw its feedback onto your sketch**: sticky notes pinned to parts of it, and suggested components/connections (dashed purple) that you keep or delete before sending a revised version.

![Feedback drawn on the user's sketch, inside the chat](docs/in-chat-review.png)

## Why structure, not only an image

Vision models misread messy sketches: an arrow that ends near a box, a label that floats beside a line. Sketchpad works out what you meant (arrows glued to *or just ending near* shapes, labels typed inside *or placed on top of* shapes, boxes drawn around other boxes as boundaries) and sends an exact description:

```text
## Components (3)
- n1: "Client" [client]
- n2: "Service" [service]
- n3: "Database" [database]

## Connections (2)
- n1 "Client" -> n2 "Service" : "GET /abc123"
- n2 "Service" -> n3 "Database"

## Mermaid
flowchart LR
  n1(["Client"]) -->|"GET /abc123"| n2["Service"]
  n2 --> n3[("Database")]
```

## Works with any MCP client

Sketchpad is a standard [MCP](https://modelcontextprotocol.io) server. The same server adapts to the client:

| Client | What happens |
| --- | --- |
| **Claude Desktop**, claude.ai, ChatGPT, VS Code, Goose (clients with [MCP Apps](https://modelcontextprotocol.io/docs/extensions/apps) support) | The sketchpad renders **inside the chat**. Send posts your sketch to the conversation. |
| **Claude Code**, Codex CLI, Copilot CLI, Gemini CLI, Cursor (terminal or no MCP Apps) | The sketchpad opens **in your browser** (localhost). The AI picks the sketch up with `get_sketch` when you press Send. |
| Any other AI chat | Open the page on its own, press Send, then **Copy summary** / **Download PNG** and paste into the chat. |

## Install

### Claude Desktop (one click)

1. Download `sketchpad.mcpb` from the [latest release](https://github.com/vikas-automates/sketchpad-mcp/releases/latest).
2. Double-click it (or Claude Desktop → Settings → Extensions → install), then confirm.
3. In a new chat: *"Let me sketch how a URL shortener works."*

Requires Node.js 18+ only if your Claude Desktop does not ship its own runtime.

### Claude Code

```bash
git clone https://github.com/vikas-automates/sketchpad-mcp.git
cd sketchpad-mcp && pnpm install && pnpm build        # or: npm install && npm run build
claude mcp add sketchpad -- node "$PWD/dist/index.js"
```

Then say *"let me sketch this"*, or run the `/mcp__sketchpad__sketch` prompt. The sketchpad opens in your browser.

### Other clients (Codex, Copilot, Cursor, VS Code, …)

Build as above, then register a **stdio** server with command `node` and argument `/absolute/path/to/sketchpad-mcp/dist/index.js`. For example, Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.sketchpad]
command = "node"
args = ["/absolute/path/to/sketchpad-mcp/dist/index.js"]
```

### claude.ai on the web

claude.ai connects only to servers reachable over HTTPS. Run `node dist/index.js --http` (port `PORT`, default 3001, path `/mcp`) on any host and add the URL as a custom connector. A shared hosted instance is on the roadmap.

## Tools

| Tool | Who calls it | Purpose |
| --- | --- | --- |
| `open_sketchpad` | model | Opens a sketchpad (optional `title`, one-line `prompt`). |
| `get_sketch` | model | Returns the image + structured summary. Waits up to `waitSeconds` for the user to press Send (used by CLI clients). |
| `annotate_sketch` | model | Draws feedback on the sketch: `notes` (pinned to `n1`/`g1`/`e1` or a label), `addNodes`, `addEdges`, `summary`. |
| `sketch` (prompt) | user | "Open a sketchpad so I can draw X and review it." |

Two more tools (`sketchpad_load`, `sketchpad_submit`) are used only by the sketchpad UI and are hidden from the model.

## Privacy

- Everything runs on your machine. Your sketches go to your own chat and to your OS temp folder (`sketchpad-mcp/`), nowhere else.
- The browser fallback listens on `127.0.0.1` only, on a random port, and requires a random per-session token.
- The drawing library (Excalidraw) and its fonts load from the `esm.sh` CDN. Your drawing is never sent there.
- No accounts, API keys, analytics, or tracking.

## Limitations (v0.1)

- Tested against a reference MCP Apps host and real browsers. Each chat app implements MCP Apps slightly differently, so please [open an issue](https://github.com/vikas-automates/sketchpad-mcp/issues) if it misbehaves in yours.
- Whether the **image** reaches the model in-chat depends on the client (the structured summary always does). If the model can't see the image, it can call `get_sketch`.
- The hosted HTTP mode keeps sketches in memory, so annotating a sketch can fail after a server restart or on serverless hosts with many instances.
- Freehand pencil strokes are only in the image; the structure covers shapes, arrows, lines, text, and frames.

## Development

```bash
pnpm install
pnpm test        # unit tests (drawing -> structure, feedback layout)
pnpm build       # dist/app.html (UI, single file) + dist/index.js (server, single file)
pnpm e2e         # end-to-end: real MCP client + headless Chromium, both browser and in-chat flows
pnpm run mcpb    # build sketchpad.mcpb for Claude Desktop
pnpm dev:ui      # UI only, standalone mode
```

Code map:

```text
src/serializer/   drawing -> graph -> summary + Mermaid (pure, no dependencies)
src/server.ts     MCP tools, UI resource, prompt; picks in-chat vs browser per client
src/browser-fallback.ts   localhost page for clients without MCP Apps
src/store.ts      sketch storage + "wait for Send"
src/ui/           React + Excalidraw sketchpad; bridge.ts adapts it to each host
scripts/          build, end-to-end tests, test MCP Apps host
```

Releases: push a tag like `v0.1.0`. GitHub Actions builds `sketchpad.mcpb` and attaches it to the release (no secrets needed).

## Credits

Built on [Excalidraw](https://github.com/excalidraw/excalidraw) (MIT) and the [MCP Apps SDK](https://github.com/modelcontextprotocol/ext-apps). Setup patterns adapted from the official [Excalidraw MCP App](https://github.com/excalidraw/excalidraw-mcp) (MIT).

## License

MIT
