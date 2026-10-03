import type { SketchEdge, SketchGraph, SketchNode } from "./types.js";

function quote(s: string): string {
  return `"${s}"`;
}

function describeRef(graph: SketchGraph, ref: string | undefined): string {
  if (!ref) return "(nothing — arrow end not attached)";
  const node = graph.nodes.find((n) => n.id === ref);
  if (node) return `${node.id} ${node.label ? quote(node.label) : `(unlabeled ${node.shape})`}`;
  const group = graph.groups.find((g) => g.id === ref);
  if (group) return `${group.id} [boundary ${group.label ? quote(group.label) : "(unnamed)"}]`;
  return ref;
}

function arrowFor(edge: SketchEdge): string {
  if (edge.direction === "both") return "<->";
  if (edge.direction === "none") return "---";
  return "->";
}

/** Escape a label for use inside a Mermaid quoted string. */
function mermaidText(s: string): string {
  return s.replace(/"/g, "#quot;").replace(/[\r\n]+/g, " ");
}

function mermaidNode(node: SketchNode): string {
  const text = mermaidText(node.label || `(unlabeled ${node.shape})`);
  if (node.kind === "database") return `${node.id}[("${text}")]`;
  if (node.kind === "queue") return `${node.id}[["${text}"]]`;
  if (node.kind === "client") return `${node.id}(["${text}"])`;
  if (node.shape === "ellipse") return `${node.id}(("${text}"))`;
  if (node.shape === "diamond") return `${node.id}{"${text}"}`;
  return `${node.id}["${text}"]`;
}

function mermaidEdge(edge: SketchEdge): string | undefined {
  if (!edge.from || !edge.to) return undefined;
  const label = edge.label ? `|"${mermaidText(edge.label)}"|` : "";
  let link: string;
  if (edge.direction === "both") link = edge.dashed ? "<-.->" : "<-->";
  else if (edge.direction === "none") link = edge.dashed ? "-.-" : "---";
  else link = edge.dashed ? "-.->" : "-->";
  return `  ${edge.from} ${link}${label} ${edge.to}`;
}

/** Mermaid flowchart of the sketch. Boundaries become (nested) subgraphs. */
export function toMermaid(graph: SketchGraph): string {
  const lines = ["flowchart LR"];

  const renderGroup = (groupId: string | undefined, indent: string) => {
    for (const node of graph.nodes.filter((n) => n.groupId === groupId)) lines.push(`${indent}${mermaidNode(node)}`);
    for (const group of graph.groups.filter((g) => g.parentId === groupId)) {
      lines.push(`${indent}subgraph ${group.id}["${mermaidText(group.label || "(unnamed boundary)")}"]`);
      renderGroup(group.id, indent + "  ");
      lines.push(`${indent}end`);
    }
  };
  renderGroup(undefined, "  ");

  for (const edge of graph.edges) {
    const line = mermaidEdge(edge);
    if (line) lines.push(line);
  }
  return lines.join("\n");
}

export interface SummaryOptions {
  title?: string;
  /** What the user said they want feedback on. */
  userNote?: string;
}

/**
 * A compact, model-friendly description of the sketch: explicit lists of
 * components, boundaries and connections, plus a Mermaid version.
 */
export function toSummary(graph: SketchGraph, options: SummaryOptions = {}): string {
  const out: string[] = [];
  out.push(`# Sketch${options.title ? `: ${options.title}` : ""}`);
  if (options.userNote?.trim()) out.push("", `User's question: ${options.userNote.trim()}`);

  out.push("", `## Components (${graph.nodes.length})`);
  if (!graph.nodes.length) out.push("- (none)");
  for (const n of graph.nodes) {
    const parts = [`- ${n.id}: ${n.label ? quote(n.label) : `(unlabeled ${n.shape})`}`];
    if (n.kind) parts.push(`[${n.kind}]`);
    if (n.groupId) parts.push(`in ${describeRef(graph, n.groupId)}`);
    out.push(parts.join(" "));
  }

  if (graph.groups.length) {
    out.push("", `## Boundaries (${graph.groups.length})`);
    for (const g of graph.groups) {
      const members = [
        ...graph.nodes.filter((n) => n.groupId === g.id).map((n) => n.id),
        ...graph.groups.filter((c) => c.parentId === g.id).map((c) => c.id),
      ];
      out.push(
        `- ${g.id}: ${g.label ? quote(g.label) : "(unnamed)"}` +
          (g.parentId ? ` inside ${g.parentId}` : "") +
          ` — contains ${members.length ? members.join(", ") : "nothing"}`,
      );
    }
  }

  out.push("", `## Connections (${graph.edges.length})`);
  if (!graph.edges.length) out.push("- (none)");
  for (const e of graph.edges) {
    const style = e.dashed ? " (dashed)" : "";
    const label = e.label ? ` : ${quote(e.label)}` : "";
    out.push(`- ${describeRef(graph, e.from)} ${arrowFor(e)} ${describeRef(graph, e.to)}${label}${style}`);
  }

  if (graph.notes.length) {
    out.push("", "## Notes written on the canvas");
    for (const note of graph.notes) out.push(`- ${quote(note)}`);
  }

  const isolated = graph.nodes.filter((n) => !graph.edges.some((e) => e.from === n.id || e.to === n.id));
  const dangling = graph.edges.filter((e) => !e.from || !e.to);
  const caveats: string[] = [];
  if (graph.freehandStrokes) {
    caveats.push(`${graph.freehandStrokes} freehand stroke(s) are only visible in the image.`);
  }
  if (isolated.length && graph.edges.length) {
    caveats.push(`Not connected to anything: ${isolated.map((n) => n.id).join(", ")}.`);
  }
  if (dangling.length) caveats.push(`${dangling.length} arrow(s) have an end not attached to a component.`);
  if (caveats.length) {
    out.push("", "## Caveats");
    for (const c of caveats) out.push(`- ${c}`);
  }

  out.push("", "## Mermaid", "```mermaid", toMermaid(graph), "```");
  return out.join("\n");
}
