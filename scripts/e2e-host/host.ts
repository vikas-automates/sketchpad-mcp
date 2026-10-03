/**
 * A minimal MCP Apps host, standing in for Claude Desktop / claude.ai in the end-to-end test.
 * It connects to the sketchpad server over HTTP, renders the UI resource in an iframe,
 * and records what the sketchpad sends back to "the chat".
 */
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const log = {
  messages: [] as unknown[],
  contexts: [] as unknown[],
  displayModes: [] as string[],
  ready: false,
};
(window as any).__host = log;

const params = new URLSearchParams(location.search);
// ?insets=top,right,bottom,left simulates a phone: notch/header on top, chat composer at the bottom.
const [top, right, bottom, left] = (params.get("insets") ?? "0,0,0,0").split(",").map(Number);
const safeAreaInsets = { top, right, bottom, left };
// Draw the stand-in header/composer exactly as tall as the insets that tell the app to avoid them.
document.getElementById("header")!.style.height = `${top}px`;
document.getElementById("composer")!.style.height = `${bottom}px`;
if (top || bottom) document.body.classList.add("phone");
const client = new Client({ name: "TestHost", version: "0.0.0" });
await client.connect(new StreamableHTTPClientTransport(new URL(params.get("server")!)));

async function mountTool(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  const resource = await client.readResource({ uri: "ui://sketchpad/app.html" });
  const html = (resource.contents[0] as { text: string }).text;

  const iframe = document.createElement("iframe");
  iframe.className = "inline";
  iframe.setAttribute("sandbox", "allow-scripts allow-same-origin allow-downloads");
  document.getElementById("chat")!.appendChild(iframe);

  const bridge = new AppBridge(
    client,
    { name: "TestHost", version: "0.0.0" },
    {
      serverTools: {},
      openLinks: {},
      logging: {},
      message: { text: {}, image: {} },
      updateModelContext: { text: {}, image: {} },
    },
    { hostContext: { displayMode: "inline", availableDisplayModes: ["inline", "fullscreen"], theme: "light", safeAreaInsets } },
  );
  bridge.onmessage = async (p) => {
    log.messages.push(p);
    return {};
  };
  bridge.onupdatemodelcontext = async (p) => {
    log.contexts.push(p);
    return {};
  };
  bridge.onsizechange = ({ height }) => {
    if (height && iframe.className === "inline") iframe.style.height = `${height}px`;
  };
  bridge.onrequestdisplaymode = async ({ mode }) => {
    log.displayModes.push(mode);
    iframe.className = mode === "fullscreen" ? "fullscreen" : "inline";
    if (mode === "fullscreen") iframe.style.height = "";
    document.body.classList.toggle("fullscreen", mode === "fullscreen");
    await bridge.sendHostContextChange({
      displayMode: mode,
      safeAreaInsets,
      containerDimensions: mode === "fullscreen" ? { height: window.innerHeight, width: window.innerWidth } : { maxHeight: 6000 },
    });
    return { mode };
  };
  bridge.oninitialized = async () => {
    await bridge.sendToolInput({ arguments: args });
    await bridge.sendToolResult(result as never);
    log.ready = true;
  };

  iframe.srcdoc = html;
  await new Promise((r) => iframe.addEventListener("load", r, { once: true }));
  await bridge.connect(new PostMessageTransport(iframe.contentWindow!, iframe.contentWindow!));
  return result;
}

(window as any).__mount = mountTool;
(window as any).__callTool = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
