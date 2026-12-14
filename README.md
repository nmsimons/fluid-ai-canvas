# Canvas + Claude

A local-only version of the Fluid Framework whiteboard demo, with Claude as a collaborator.

- **Collaboration:** the local Fluid service (Tinylicious). Open the same canvas in two windows to see live
  cursors, selections and edits.
- **Canvases:** a start page lists them; you can create, rename, open, import and export (`.canvas.json`).
  The canvas server saves each canvas to `data/` a second after it changes. Tinylicious keeps documents only
  in memory on this machine, so after a restart the server restores each canvas from its saved copy.
- **Claude:** the chat pane runs Claude Code headless (`claude -p`) with your own Claude login. Its only tools
  are the canvas tools, so it can read and edit canvases and nothing else (no files, shell or web).
- **Drive it from any Claude Code chat:** the same tools are an MCP server at `http://127.0.0.1:5181/mcp`.

The original demo's README is in [FLUID_DEMO_README.md](FLUID_DEMO_README.md).

## Run it

You need Node 22 or later, pnpm, and Claude Code signed in to your Claude account (once):

```powershell
claude auth login
```

Then:

```powershell
pnpm install
pnpm dev
```

Open <http://localhost:5180>. `pnpm dev` starts Tinylicious on port 7070 (or uses one that's already running),
the canvas server on 127.0.0.1:5181, and the app on 127.0.0.1:5180. Ctrl+C stops them all.

## Drive a canvas from Claude Code

Start Claude Code in this folder. It finds `.mcp.json` and asks once whether to use the `canvas` server. Then
just ask: "add a flowchart for our release process to the Smoke test canvas". To use it from any folder, add it
to your user settings:

```powershell
claude mcp add --transport http --scope user canvas http://127.0.0.1:5181/mcp
```

Tools: `list_canvases`, `create_canvas`, `get_canvas_guide`, `read_canvas`, `edit_canvas`, `undo_claude_edits`.

## How it fits together

| Piece | Where | What it does |
|---|---|---|
| App | `src/`, Vite on 5180 | The whiteboard. `?canvas=<key>` opens a canvas; no key shows the start page. |
| Canvas server | `server/`, Express on 5181 | Canvas list and files, `/api/chat`, and the `/mcp` endpoint. Joins each canvas as a Fluid client. |
| Chat | `server/chat.ts`, `src/react/components/panels/ClaudePane.tsx` | Each message runs one `claude -p` turn, streamed to the pane; `--resume` continues the conversation. |
| Edits | `server/canvasTools.ts` | Runs Claude's JavaScript against a fork of the canvas with `@fluidframework/tree-agent`'s context, and merges only if it doesn't throw. |

## Security

This is a demo for one machine:

- Both servers listen on 127.0.0.1 only. The canvas server refuses requests whose Host isn't local (DNS
  rebinding), API requests from any other web page's origin, and browser requests to `/mcp`.
- `edit_canvas` runs JavaScript that Claude writes inside the canvas server's Node process, with your user's
  permissions. Canvas content is shared, so text someone puts on a canvas could try to steer Claude
  (prompt injection) into writing harmful code. Use it with people and content you trust, and don't expose
  the ports.
- The chat runs Claude Code without built-in tools and with `--setting-sources ""`, so your hooks, plugins and
  other MCP servers aren't loaded for it.

## Performance changes from the original demo

- Overlays (selection, presence, comments) were keyed on presence counters, so every drag, resize or ink frame
  unmounted and rebuilt all of them. Now they just re-render, at most once per animation frame.
- `ItemView` is memoized, and reads the pan through a getter instead of a prop, so panning and unrelated
  canvas renders no longer re-render every item.
- `usePresenceManager` subscribed with inline callbacks in its effect dependencies, which removed and re-added
  three listeners per item on every render. It now subscribes once and calls the latest callbacks.
- The app's context values (presence, comment pane, panes) are memoized.
