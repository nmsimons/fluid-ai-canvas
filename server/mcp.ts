/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

// The canvas MCP server. The app's chat pane runs Claude Code with these tools, and any other Claude Code
// session can add the same endpoint to work on canvases from its own chat.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
	queryCanvas,
	editCanvas,
	getCanvasGuide,
	readCanvasState,
	EDIT_TOOL_NAME,
} from "./canvasTools.js";
import type { CanvasStore } from "./canvasStore.js";

/** The MCP server's name. Claude Code names its tools `mcp__canvas__<tool>`. */
export const MCP_SERVER_NAME = "canvas";

const SERVER_INSTRUCTIONS = `Tools for collaborative whiteboard canvases (sticky notes, shapes, text, tables, connections, comments, ink).
Everyone with a canvas open in the browser sees your edits live.
Workflow: call list_canvases (or create_canvas) to get a canvas key, call get_canvas_guide once to learn the data model and how to write edits, call read_canvas to see the current content, then call ${EDIT_TOOL_NAME} with JavaScript that changes it. Each ${EDIT_TOOL_NAME} call returns what changed (items added, changed and removed); call read_canvas again only if you need more detail.
Sign your work as Claude: wherever the guide creates a User (its examples use "AI"), use context.create.User({ id: "claude", name: "Claude" }), a fresh one for each create call.
To check something the compact view leaves out (such as text formatting), call query_canvas with code that returns the answer; never throw from ${EDIT_TOOL_NAME} to inspect the canvas.
To take back your own changes, call undo_claude_edits.`;

const canvasKey = z.string().describe("The canvas's key, from list_canvases or create_canvas.");

/**
 * Creates the MCP server for one request. The HTTP endpoint is stateless, so each request gets its own
 * server object; the canvases they share live in the store.
 *
 * @param store - The canvases.
 * @param appUrl - The browser app's address, for canvas links.
 */
export function createCanvasMcpServer(store: CanvasStore, appUrl: string): McpServer {
	const server = new McpServer(
		{ name: MCP_SERVER_NAME, version: "1.0.0" },
		{ instructions: SERVER_INSTRUCTIONS }
	);
	const linkTo = (key: string): string => `${appUrl}/?canvas=${encodeURIComponent(key)}`;

	server.registerTool(
		"list_canvases",
		{
			title: "List canvases",
			description:
				"Lists the canvases, most recently changed first, with each one's key, name and link.",
			annotations: { readOnlyHint: true },
		},
		async () => {
			const entries = await store.list();
			const canvases = entries.map((entry) => ({
				key: entry.key,
				name: entry.name,
				updatedAt: entry.updatedAt,
				link: linkTo(entry.key),
			}));
			return textResult(JSON.stringify(canvases, undefined, 2));
		}
	);

	server.registerTool(
		"create_canvas",
		{
			title: "Create a canvas",
			description:
				"Creates an empty canvas and returns its key and the link to open it in the browser.",
			inputSchema: { name: z.string().max(120).describe("The canvas's name.") },
		},
		async ({ name }) => {
			const { entry } = await store.create(name);
			return textResult(
				JSON.stringify(
					{ key: entry.key, name: entry.name, link: linkTo(entry.key) },
					undefined,
					2
				)
			);
		}
	);

	server.registerTool(
		"get_canvas_guide",
		{
			title: "Get the canvas editing guide",
			description: `Explains the canvas data model (as TypeScript types) and how to write the JavaScript that ${EDIT_TOOL_NAME} runs. Call it once before your first edit.`,
			inputSchema: { key: canvasKey },
			annotations: { readOnlyHint: true },
		},
		async ({ key }) =>
			runTool(async () => textResult(await getCanvasGuide((await store.open(key)).view)))
	);

	server.registerTool(
		"read_canvas",
		{
			title: "Read a canvas",
			description:
				"Returns the canvas's current content as compact JSON, including other people's latest changes: text as plain strings, ink strokes summarized. A large canvas comes back as an outline of its items; pass itemIds to see those items in full.",
			inputSchema: {
				key: canvasKey,
				itemIds: z
					.array(z.string())
					.max(100)
					.optional()
					.describe(
						"Only these top-level items (ids from an outline or an edit's result), in full."
					),
			},
			annotations: { readOnlyHint: true },
		},
		async ({ key, itemIds }) =>
			runTool(async () => {
				const { entry, view } = await store.open(key);
				return textResult(`Canvas "${entry.name}".\n\n${readCanvasState(view, itemIds)}`);
			})
	);

	server.registerTool(
		EDIT_TOOL_NAME,
		{
			title: "Edit a canvas",
			description: `Runs JavaScript that edits the canvas, as get_canvas_guide describes: the body of a function with a \`context\` parameter (context.root, context.create, context.is, ...). It may use await. If it throws, nothing changes and you get the error. On success, everyone sees the change and you get a summary of what changed.`,
			inputSchema: {
				key: canvasKey,
				code: z.string().min(1).describe("The function body to run."),
			},
			annotations: { destructiveHint: true },
		},
		async ({ key, code }) =>
			runTool(async () => {
				const { view } = await store.open(key);
				const result = await store.edits.record(view, () => editCanvas(view, code));
				return result.succeeded
					? textResult(`The edit succeeded and everyone can see it.\n${result.changes}`)
					: textResult(
							`The code threw, so the canvas is unchanged. Fix the code and try again. ${result.error}`,
							true
						);
			})
	);

	server.registerTool(
		"query_canvas",
		{
			title: "Query a canvas",
			description: `Runs read-only JavaScript against a throwaway copy of the canvas and returns its return value as JSON: the body of a function with a \`context\` parameter, like ${EDIT_TOOL_NAME}'s, that returns the answer. Nothing it changes reaches the canvas. Use it for details read_canvas leaves out, such as per-character text formatting (textContent.content[i].format).`,
			inputSchema: {
				key: canvasKey,
				code: z
					.string()
					.min(1)
					.describe("The function body to run; it should return the answer."),
			},
			annotations: { readOnlyHint: true },
		},
		async ({ key, code }) =>
			runTool(async () => {
				const { view } = await store.open(key);
				const result = await queryCanvas(view, code);
				return result.succeeded
					? textResult(result.changes)
					: textResult(`The query threw: ${result.error}`, true);
			})
	);

	server.registerTool(
		"undo_claude_edits",
		{
			title: "Undo Claude's edits",
			description: `Undoes the most recent ${EDIT_TOOL_NAME} changes, newest first. Other people's changes are kept.`,
			inputSchema: {
				key: canvasKey,
				count: z
					.number()
					.int()
					.min(1)
					.max(50)
					.default(1)
					.describe("How many edits to undo."),
			},
			annotations: { destructiveHint: true },
		},
		async ({ key, count }) =>
			runTool(async () => {
				const { view } = await store.open(key);
				const undone = store.edits.undo(view, count);
				return textResult(
					undone === 0
						? "There were no edits of yours to undo."
						: `Undid ${undone} edit(s). The canvas now has ${view.root.items.length} top-level items and ${view.root.inks.length} ink strokes.`
				);
			})
	);

	return server;
}

function textResult(text: string, isError = false): CallToolResult {
	return { content: [{ type: "text", text }], isError };
}

/** Runs a tool body, turning an exception into an error result Claude can read and act on. */
async function runTool(body: () => Promise<CallToolResult>): Promise<CallToolResult> {
	try {
		return await body();
	} catch (error) {
		return textResult(error instanceof Error ? error.message : String(error), true);
	}
}
