/** The acceptance diagram: a hybrid-search RAG system (ingestion + retrieval/generation). Data lives in rag.json for the browser tests. */
import type { DrawInput } from "../../src/drawing/types.js";
import data from "./rag.json";

export const ragDiagram = data as DrawInput;
