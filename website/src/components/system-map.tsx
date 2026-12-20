"use client";

import { useEffect, useRef, useState, type KeyboardEvent } from "react";

type NodeId = "pi" | "tools" | "scanner" | "lock" | "md" | "review" | "search" | "db" | "prompt" | "jsonl" | "indexer";
type EdgeId =
  | "pi-tools" | "tools-scanner" | "scanner-lock" | "lock-md" | "md-db" | "pi-review" | "review-tools"
  | "tools-search" | "search-db" | "prompt-pi" | "pi-jsonl" | "jsonl-indexer" | "indexer-db";

interface Step {
  title: string;
  body: string;
  nodes: NodeId[];
  edges?: EdgeId[];
}

interface Flow {
  id: string;
  label: string;
  steps: Step[];
}

const W = 140;
const H = 48;
const COL = [180, 340, 500, 660];
const ROW = [30, 150, 270];

const NODES: Record<NodeId, { x: number; y: number; w?: number; h?: number; label: string; sub: string }> = {
  pi: { x: 20, y: ROW[0], h: ROW[2] + H - ROW[0], label: "Pi agent", sub: "session" },
  tools: { x: COL[0], y: ROW[0], label: "Memory tools", sub: "memory_*" },
  scanner: { x: COL[1], y: ROW[0], label: "Scanner", sub: "first gate" },
  lock: { x: COL[2], y: ROW[0], label: "File lock", sub: "cross-process" },
  md: { x: COL[3], y: ROW[0], label: "Markdown", sub: "source of truth" },
  review: { x: COL[0], y: ROW[1], label: "Review", sub: "background" },
  search: { x: COL[1], y: ROW[1], label: "Search", sub: "FTS5 query" },
  db: { x: COL[3], y: ROW[1], label: "sessions.db", sub: "search mirror" },
  prompt: { x: COL[0], y: ROW[2], label: "Prompt", sub: "policy" },
  jsonl: { x: COL[1], y: ROW[2], label: "Session files", sub: "Pi JSONL" },
  indexer: { x: COL[2], y: ROW[2], label: "Indexer", sub: "incremental" },
};

const mid = (row: number) => row + H / 2;
const EDGES: Record<EdgeId, string> = {
  "pi-tools": `M140 ${mid(ROW[0])} H${COL[0]}`,
  "tools-scanner": `M${COL[0] + W} ${mid(ROW[0])} H${COL[1]}`,
  "scanner-lock": `M${COL[1] + W} ${mid(ROW[0])} H${COL[2]}`,
  "lock-md": `M${COL[2] + W} ${mid(ROW[0])} H${COL[3]}`,
  "md-db": `M${COL[3] + W / 2} ${ROW[0] + H} V${ROW[1]}`,
  "pi-review": `M140 ${mid(ROW[1])} H${COL[0]}`,
  "review-tools": `M${COL[0] + 40} ${ROW[1]} V${ROW[0] + H}`,
  "tools-search": `M${COL[0] + 110} ${ROW[0] + H} V${ROW[0] + H + 36} H${COL[1] + W / 2} V${ROW[1]}`,
  "search-db": `M${COL[1] + W} ${mid(ROW[1])} H${COL[3]}`,
  "prompt-pi": `M${COL[0]} ${mid(ROW[2])} H140`,
  "pi-jsonl": `M140 ${ROW[1] + H + 36} H${COL[1] + W / 2} V${ROW[2]}`,
  "jsonl-indexer": `M${COL[1] + W} ${mid(ROW[2])} H${COL[2]}`,
  "indexer-db": `M${COL[2] + W} ${mid(ROW[2])} H${COL[3] + W / 2} V${ROW[1] + H}`,
};

const WRITE_CHAIN: EdgeId[] = ["tools-scanner", "scanner-lock", "lock-md", "md-db"];

const FLOWS: Flow[] = [
  {
    id: "start",
    label: "Start",
    steps: [
      {
        title: "Pi loads the extension",
        body: "It registers tools, commands and event handlers. With lazy initialization nothing touches disk yet: no memory file is read and no database is opened.",
        nodes: ["pi"],
      },
      {
        title: "The prompt gets a policy",
        body: "Before the agent starts, the extension adds a memory policy and your standing instructions. In the default policy-only mode that is short guidance to search memory when it may help. In legacy-inject mode a snapshot of memory, profile, project memory and recent failures goes in once and stays frozen, so Pi's prompt cache stays valid.",
        nodes: ["prompt", "pi"],
        edges: ["prompt-pi"],
      },
      {
        title: "First memory use initializes storage",
        body: "The first memory operation migrates any legacy layout, reconciles Markdown into SQLite and loads the stores. Calls that arrive at the same time share that one attempt.",
        nodes: ["md", "db"],
        edges: ["md-db"],
      },
      {
        title: "Integrity check runs off the main thread",
        body: "A worker thread checks the database in the background, so a large sessions.db does not stall startup.",
        nodes: ["db"],
      },
    ],
  },
  {
    id: "save",
    label: "Save",
    steps: [
      {
        title: "The agent calls a memory tool",
        body: "memory_add, memory_replace or memory_remove arrives with the text and a target: memory, user, project or failure.",
        nodes: ["pi", "tools"],
        edges: ["pi-tools"],
      },
      {
        title: "The scanner checks the text",
        body: "It looks for invisible Unicode, prompt injection and secrets such as credential assignments and secret environment names. A blocked write returns an error and leaves the file unchanged.",
        nodes: ["scanner"],
        edges: ["tools-scanner"],
      },
      {
        title: "A cross-process lock is taken",
        body: "The lock is keyed by the file's canonical path and waits up to 5 s. Two Pi sessions writing the same file take turns; writes to different files run in parallel.",
        nodes: ["lock"],
        edges: ["scanner-lock"],
      },
      {
        title: "Markdown is published atomically",
        body: "The new content goes to a temporary file beside the target and is swapped into place. The old file is kept as a recovery snapshot. A crash leaves the old file or the new one, never half of each.",
        nodes: ["md"],
        edges: ["lock-md"],
      },
      {
        title: "The write is read back",
        body: "The tool reports success only if the change is on disk and unrelated edits made by someone else survived. On a conflict the store replans from what is there and retries at most twice.",
        nodes: ["md"],
      },
      {
        title: "SQLite mirrors the verified file",
        body: "Rows are rebuilt from that same read, so search matches the file. If the mirror fails you get a warning; the Markdown save stands and /memory-sync-markdown repairs the drift.",
        nodes: ["db"],
        edges: ["md-db"],
      },
    ],
  },
  {
    id: "search",
    label: "Search",
    steps: [
      {
        title: "The agent asks",
        body: "memory_search looks through saved memories; session_search looks through past conversations.",
        nodes: ["pi", "tools"],
        edges: ["pi-tools"],
      },
      {
        title: "An FTS5 query runs",
        body: "Memories use a trigram index, so partial words match. Session messages have their own table.",
        nodes: ["search"],
        edges: ["tools-search"],
      },
      {
        title: "Results come from the mirror",
        body: "Search reads SQLite, not the Markdown files, so it stays fast as memory grows.",
        nodes: ["db"],
        edges: ["search-db"],
      },
    ],
  },
  {
    id: "review",
    label: "Review",
    steps: [
      {
        title: "Counters decide when to look",
        body: "A review is due after 10 turns or 15 tool calls, once the session has at least 3 user turns. Only one review runs at a time and the counters reset when it starts.",
        nodes: ["pi", "review"],
        edges: ["pi-review"],
      },
      {
        title: "A snapshot becomes a prompt",
        body: "The recent conversation, with each message cut to 500 characters, and the current memory go to a model that answers with JSON operations: add, replace or remove.",
        nodes: ["review"],
      },
      {
        title: "The model runs off the reply path",
        body: "It runs in-process with a 120 s limit and tries your fallback models in order. If that fails, a restricted pi -p subprocess runs instead. It can call only the three memory write tools: no shell, files or MCP.",
        nodes: ["review"],
      },
      {
        title: "Operations take the normal write path",
        body: "Every operation passes the same scanner, lock, read-back and mirror as a call the agent makes. Unsafe or invalid operations are skipped and nothing is written for them.",
        nodes: ["review", "tools", "scanner", "lock", "md", "db"],
        edges: ["review-tools", ...WRITE_CHAIN],
      },
    ],
  },
  {
    id: "index",
    label: "History",
    steps: [
      {
        title: "Pi writes the session file",
        body: "Each finished message lands in Pi's JSONL session file.",
        nodes: ["pi", "jsonl"],
        edges: ["pi-jsonl"],
      },
      {
        title: "The indexer reads only new bytes",
        body: "A moment after each message it continues from its last checkpoint, writes in small batches and yields between them.",
        nodes: ["jsonl", "indexer"],
        edges: ["jsonl-indexer"],
      },
      {
        title: "Writes never freeze the interface",
        body: "If another Pi process holds the database, a write waits at most 25 ms and retries later.",
        nodes: ["indexer", "db"],
        edges: ["indexer-db"],
      },
    ],
  },
  {
    id: "shutdown",
    label: "Shutdown",
    steps: [
      {
        title: "Background review is cancelled",
        body: "New work stops and this session's review gets at most 1 s to finish.",
        nodes: ["review"],
      },
      {
        title: "An optional final flush",
        body: "If enabled and the session had at least 6 user turns, one last review runs with a 10 s budget. It is skipped on reload.",
        nodes: ["review", "tools", "scanner", "lock", "md", "db"],
        edges: ["review-tools", ...WRITE_CHAIN],
      },
      {
        title: "Last messages are indexed",
        body: "In-flight work is joined, indexing gets up to 5 s, and the active session is indexed if memory was used.",
        nodes: ["jsonl", "indexer", "db"],
        edges: ["jsonl-indexer", "indexer-db"],
      },
      {
        title: "The database closes once",
        body: "Other Pi sessions using the same database keep working. A lazy session that never used memory exits without creating sessions.db.",
        nodes: ["db"],
      },
    ],
  },
];

export function SystemMap() {
  const [flowIndex, setFlowIndex] = useState(1);
  const [stepIndex, setStepIndex] = useState(0);
  const flow = FLOWS[flowIndex];
  const step = flow.steps[stepIndex];
  const last = flow.steps.length - 1;
  const canvasRef = useRef<HTMLDivElement>(null);

  // On narrow screens the map scrolls sideways; keep the highlighted boxes in view.
  useEffect(() => {
    const canvas = canvasRef.current;
    const svg = canvas?.querySelector("svg");
    if (!canvas || !svg || canvas.scrollWidth <= canvas.clientWidth) return;
    const xs = step.nodes.flatMap((id) => [NODES[id].x, NODES[id].x + (NODES[id].w ?? W)]);
    const centre = ((Math.min(...xs) + Math.max(...xs)) / 2) * (svg.clientWidth / 820);
    canvas.scrollTo({ left: centre - canvas.clientWidth / 2, behavior: "smooth" });
  }, [step]);

  const visited = new Set<NodeId>();
  const visitedEdges = new Set<EdgeId>();
  for (const s of flow.steps.slice(0, stepIndex)) {
    s.nodes.forEach((n) => visited.add(n));
    s.edges?.forEach((e) => visitedEdges.add(e));
  }
  const active = new Set(step.nodes);
  const activeEdges = new Set(step.edges ?? []);

  const selectFlow = (i: number) => {
    setFlowIndex(i);
    setStepIndex(0);
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "ArrowRight") setStepIndex((i) => Math.min(i + 1, last));
    else if (event.key === "ArrowLeft") setStepIndex((i) => Math.max(i - 1, 0));
    else return;
    event.preventDefault();
  };

  return (
    <figure className="sysmap not-prose" aria-label="Interactive architecture map">
      <div className="sysmap-tabs" role="tablist" aria-label="Flow">
        {FLOWS.map((f, i) => (
          <button
            key={f.id}
            type="button"
            role="tab"
            aria-selected={i === flowIndex}
            className="sysmap-tab"
            onClick={() => selectFlow(i)}
          >
            {f.label}
          </button>
        ))}
      </div>

      <div className="sysmap-canvas" ref={canvasRef}>
        <svg viewBox="0 0 820 340" role="img" aria-label={`${flow.label}: ${step.title}`}>
          <defs>
            <marker id="sysmap-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
              <path d="M0 0 L8 4 L0 8 z" fill="context-stroke" />
            </marker>
          </defs>
          {(Object.keys(EDGES) as EdgeId[]).map((id) => (
            <path
              key={id}
              d={EDGES[id]}
              className="sysmap-edge"
              data-state={activeEdges.has(id) ? "on" : visitedEdges.has(id) ? "seen" : "off"}
              markerEnd="url(#sysmap-arrow)"
            />
          ))}
          {(Object.keys(NODES) as NodeId[]).map((id) => {
            const n = NODES[id];
            const w = n.w ?? W;
            const h = n.h ?? H;
            return (
              <g key={id} className="sysmap-node" data-state={active.has(id) ? "on" : visited.has(id) ? "seen" : "off"}>
                <rect x={n.x} y={n.y} width={w} height={h} rx={4} />
                <text x={n.x + 12} y={n.y + 21} className="sysmap-label">{n.label}</text>
                <text x={n.x + 12} y={n.y + 37} className="sysmap-sub">{n.sub}</text>
              </g>
            );
          })}
        </svg>
      </div>

      <div className="sysmap-steps" tabIndex={0} onKeyDown={onKey} aria-live="polite">
        <ol className="sysmap-progress">
          {flow.steps.map((s, i) => (
            <li key={s.title} data-state={i === stepIndex ? "on" : i < stepIndex ? "seen" : "off"}>
              <button
                type="button"
                onClick={() => setStepIndex(i)}
                aria-current={i === stepIndex ? "step" : undefined}
                aria-label={`Step ${i + 1}: ${s.title}`}
                title={s.title}
              >
                {i === stepIndex ? "[-]" : i < stepIndex ? "[x]" : "[ ]"}
              </button>
            </li>
          ))}
        </ol>
        <h3 className="sysmap-title">{step.title}</h3>
        <p className="sysmap-body">{step.body}</p>
        <div className="sysmap-nav">
          <span className="sysmap-count">
            {String(stepIndex + 1).padStart(2, "0")} / {String(flow.steps.length).padStart(2, "0")}
          </span>
          <button type="button" onClick={() => setStepIndex(stepIndex - 1)} disabled={stepIndex === 0}>
            ← Prev
          </button>
          <button type="button" onClick={() => setStepIndex(stepIndex + 1)} disabled={stepIndex === last}>
            Next →
          </button>
        </div>
      </div>
    </figure>
  );
}
