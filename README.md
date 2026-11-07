# Sketchpad MCP

**Draw your mental model, send it to your AI, get feedback drawn back onto your sketch.**

When you're learning something like system design, typing out "the client calls the API, which writes to a queue, which a worker reads from…" is slow and lossy. Sketchpad gives you a whiteboard inside the conversation:

1. Ask Claude *"let me sketch it"*. A sketchpad opens in the chat.
2. Draw boxes and arrows (or use the system-design palette: Client, Service, Database, Queue, Cache, External, Boundary), then press **Send sketch**.
3. Claude gets **your drawing as structure, not only as pixels**: every component, boundary, and connection, plus a Mermaid version and the image.
4. Claude replies, and can **draw its feedback onto your sketch**: sticky notes pinned to parts of it, and suggested components/connections (dashed purple) that you keep or delete before sending a revised version.

![Feedback drawn on the user's sketch, inside the chat](docs/in-chat-review.png)

## Why structure, not only an image

Vision models misread messy sketches: an arrow that ends near a box, a label that floats beside a line. Sketchpad works out what you meant and sends an exact description:

- arrows glued to shapes, or just ending near them
- labels typed inside shapes, or placed on top of them
- boxes drawn around other boxes, read as boundaries
- finger-drawn loops read as components, and strokes between them as connections

Example:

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
| **Claude Desktop**, claude.ai, **Claude iPhone/Android**, ChatGPT, VS Code, Goose (clients with [MCP Apps](https://modelcontextprotocol.io/docs/extensions/apps) support) | The sketchpad renders **inside the chat** (full screen on phones, so you can draw with your finger). Send posts your sketch to the conversation. |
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

### Claude on iPhone/Android and claude.ai on the web (hosted)

Phones and the web app connect only to servers on the internet, so this needs a hosted copy. It runs free on Cloudflare Workers, and sketches are stored in Durable Objects (no database to set up).

**One-time setup for the repo owner (about 10 minutes):**

1. In Cloudflare, open **Workers & Pages** and finish the onboarding, which asks you to pick your free `<name>.workers.dev` subdomain (e.g. `vikas`). The deploy fails with "You need to register a workers.dev subdomain" until you do.
2. Create an API token: Cloudflare → My Profile → **API Tokens** → Create Token → template **Edit Cloudflare Workers** → Create. Copy it.
3. Copy your **Account ID** (Workers & Pages overview page, right side).
4. In GitHub: repo → Settings → Secrets and variables → Actions → **New repository secret**: add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
5. GitHub → Actions → **Deploy to Cloudflare** → Run workflow (it also runs on every push to `main`). The run summary prints your connector URL, like `https://sketchpad-mcp.<your-subdomain>.workers.dev/mcp`.
6. On claude.ai (web or desktop): Settings → **Connectors** → **Add custom connector** → paste the URL (exactly, no trailing slash). It then appears in the Claude mobile apps too.

<img src="docs/phone-drawing.png" alt="Finger-drawn sketch on a phone, between Claude's header and message box" width="300">

**On your phone:** start a chat and say *"let me sketch my idea"*. Tap **Open sketchpad**. It opens full screen with the pen selected. Draw boxes and arrows with your finger, then tap **Send sketch**.

Tips for finger sketches:
- Closed loops are read as components, and a line from one box to another as a connection.
- Draw the arrowhead as a little hook at the end of the line, or as two short strokes.
- Handwriting reaches Claude only as part of the image. For exact labels, use the **A** (text) tool and type them.

Any other remote MCP client can use the same URL.

## Tools

| Tool | Who calls it | Purpose |
| --- | --- | --- |
| `open_sketchpad` | model | Opens a sketchpad (optional `title`, one-line `prompt`, and `initial`: a diagram in `draw_sketch` format to open pre-drawn). |
| `get_sketch` | model | Returns the image + structured summary (ids, who drew what, positions). With `afterVersion` it waits for a newer version and lists exactly what changed since. |
| `annotate_sketch` | model | Draws feedback on the user's sketch: up to 20 `notes` (pinned to an id or a label), 40 `addNodes` (any kind, optional `x`/`y`, labels up to 200 chars), 60 `addEdges` (dashed = "suggested"), `summary`. |
| `draw_sketch` | model | Draws or changes a whole diagram: auto layout, ids the model chooses, warnings + PNG back. See below. |
| `clear_sketch` | model | Removes what the AI drew (`scope: "llm_drawn"`, default) or everything (`"all"`). |
| `sketch` (prompt) | user | "Open a sketchpad so I can draw X and review it." |

Three more tools (`sketchpad_load`, `sketchpad_submit`, `sketchpad_snapshot`) are used only by the sketchpad UI and are hidden from the model.

### Drawing diagrams (`draw_sketch`)

The model describes a graph; the server lays it out, routes the edges, and draws real, editable shapes on the live canvas. No user action is needed between calls.

```json
{
  "title": "Checkout", "mode": "replace", "layout": "auto", "direction": "LR",
  "groups": [{ "id": "backend", "label": "Backend", "children": ["api", "db"] }],
  "nodes": [
    { "id": "web", "label": "Web app", "kind": "client" },
    { "id": "api", "label": "API", "sublabel": "Node.js, 3 replicas" },
    { "id": "db", "label": "Orders DB", "kind": "database" }
  ],
  "edges": [
    { "from": "web", "to": "api", "label": "HTTPS" },
    { "from": "api", "to": "db", "direction": "both" },
    { "from": "backend", "to": "web", "label": "events", "style": "dashed" }
  ]
}
```

- **Create or change:** omit `sketchId` to create a new sketch (it opens in the chat already drawn); pass it to change one. `mode: "replace"` redraws the AI's whole diagram; `mode: "patch"` (the default with a `sketchId`) adds or updates by id and deletes the ids in `remove`. Everything not mentioned stays exactly where it is, including the user's own moves and edits.
- **Layout:** `auto` (default) is a layered layout ([ELK](https://eclipse.dev/elk/)) with groups as containers, edge crossings minimized, at least 24 px between boxes, right-angle edges routed around boxes, and edges into the same box merged onto a shared trunk. `manual` takes `x`/`y` (and optional `w`/`h`) for every new node; edges are still routed around boxes. In a patch, new nodes go next to what they connect to, in free space.
- **Boxes fit their text:** labels wrap at about 28 characters (`\n` forces a break), boxes grow to fit and are never smaller than their text; a `sublabel` is drawn smaller underneath. Edge labels sit on the line with a pad behind them.
- **Nodes:** `id`, `label` (≤ 200), `sublabel`, `kind` (box, service, database, queue, cache, client, external, note, text = no border, process, document), `group`, `style` (solid/dashed), `tone` (neutral/accent), `x`/`y`/`w`/`h`. **Edges:** `id` (default `from->to`), `from`/`to` (node or group ids, or the user's own `n3`), `label` (≤ 60), `direction` (forward/both/none), `route` (orthogonal/straight/curved), `via` waypoints, `fromSide`/`toSide`, `style`. **Groups:** `id`, `label`, `children` (nodes or groups, 2 levels max), optional box, `style`. Limits per call: 150 nodes, 250 edges, 20 groups.
- **Strict:** the whole call is validated first. Any problem (unknown id, duplicate id, label too long, manual layout without `x`/`y`, too-deep nesting) rejects it with a message naming the id and the rule, and nothing is drawn.
- **Feedback for the model:** every call returns `sketchId`, `version`, `warnings[]` (overlapping boxes, edges through boxes, label clashes, boxes outside their group, far-away boxes, each with the ids involved), a compact index `[{id, kind, x, y, w, h}]`, and a PNG rendered on the server, so the model can check its work and patch.
- **Who drew what:** everything the AI draws is a normal, editable shape tagged `origin: "agent"`. `get_sketch` lists parts by the ids the model chose and marks them `[by AI]`; with `afterVersion` it returns only what changed since (for example `moved node rrf`, `relabeled node tool: "Tool plugin" -> "Retrieval tool"`).
- **Readability:** the editor zooms to fit, but never below 60% (labels stay about 10 px or larger). A wide diagram opens at its left edge; **Shift+1** shows all of it.

## Privacy

- **Local mode** (Claude Desktop, Claude Code, other local clients): everything runs on your machine. Sketches go to your own chat and to your OS temp folder (`sketchpad-mcp/`), nowhere else. The browser fallback listens on `127.0.0.1` only, on a random port, and requires a random per-session token.
- **Hosted mode** (phones, claude.ai): sketches are stored in the Cloudflare account of whoever deployed the Worker, and deleted 30 days after their last change. The connector has no login, so anyone who has a sketch's id and the URL could read that sketch. Ids are random and only shared with your chat, but don't draw secrets.
- The drawing library (Excalidraw) and its fonts load from the `esm.sh` CDN. Your drawing is never sent there.
- No accounts, API keys, analytics, or tracking in the code.

## Limitations

- Tested against a reference MCP Apps host, real browsers, and an emulated iPhone (touch input, safe areas). Each chat app implements MCP Apps slightly differently, so please [open an issue](https://github.com/vikas-automates/sketchpad-mcp/issues) if it misbehaves in yours.
- Whether the **image** reaches the model in-chat depends on the client (the structured summary always does). If the model can't see the image, it can call `get_sketch`.
- Handwriting is not converted to text. It is only in the image, and the summary points the model at it.
- Hand-drawn arrows without a visible head are listed as undirected.
- **CPU on the hosted Worker:** a `draw_sketch` call does real work (layout, routing, a PNG). In a local Workers runtime a 22-node diagram with its PNG takes about 100 ms of CPU and 150 nodes about 450 ms. The Cloudflare free plan allows 10 ms per request (enforced loosely), so big diagrams may fail there; the $5/month Workers Paid plan removes the problem. The deploy workflow tests every version on a staging Worker first and reports how large diagrams fare on your plan.
- The PNG the server returns is a faithful but plain rendering (one sans-serif font, no hand-drawn style; non-Latin text shows as boxes). The canvas renders a sharper one once the sketch is opened, and `get_sketch` returns that.
- Auto layout is layered: diagrams with feedback loops (A -> B -> ... -> A) get long edges around the outside. `direction: "TB"` often reads better for those.

## Development

```bash
pnpm install
pnpm test        # unit tests, incl. the 7 draw_sketch acceptance cases through a real MCP client
pnpm build       # dist/app.html (UI, single file) + dist/index.js (server, single file)
pnpm e2e         # end-to-end: real MCP client + headless Chromium: browser, in-chat and phone flows, on Node and on the Worker (wrangler dev)
pnpm run deploy:worker  # deploy the Worker yourself (needs `wrangler login`); CI does this on push when secrets are set
pnpm run mcpb    # build sketchpad.mcpb for Claude Desktop
pnpm dev:ui      # UI only, standalone mode
```

Code map:

```text
src/serializer/   drawing -> graph -> summary + Mermaid (pure, no dependencies)
src/serializer/recognizeInk.ts   finger strokes -> components and connections
src/drawing/      draw_sketch: schema + validation, text measuring, ELK layout, edge routing, warnings, Excalidraw elements
src/render/       server-side PNG: elements -> SVG -> PNG (resvg WebAssembly, embedded font)
src/server.ts     MCP tools, UI resource, prompt; picks in-chat vs browser per client
src/worker/       Cloudflare Worker entry + Durable Object storage (hosted mode)
src/browser-fallback.ts   localhost page for clients without MCP Apps
src/store.ts      sketch storage + "wait for Send"
src/ui/           React + Excalidraw sketchpad; bridge.ts adapts it to each host
scripts/          build, end-to-end tests, test MCP Apps host
```

Releases: push a tag like `v0.1.0`. GitHub Actions builds `sketchpad.mcpb` and attaches it to the release (no secrets needed).

## Credits

Built on [Excalidraw](https://github.com/excalidraw/excalidraw) (MIT) and the [MCP Apps SDK](https://github.com/modelcontextprotocol/ext-apps). Layout by [ELK / elkjs](https://github.com/kieler/elkjs) (EPL-2.0), PNG rendering by [resvg-js](https://github.com/yisibl/resvg-js) (MPL-2.0), with a subset of Liberation Sans (SIL OFL 1.1); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Setup patterns adapted from the official [Excalidraw MCP App](https://github.com/excalidraw/excalidraw-mcp) (MIT).

## License

MIT
