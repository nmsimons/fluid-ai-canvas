/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

// What Claude needs to edit a canvas: tree-agent's description of the schema, the canvas's current state,
// and a way to run Claude's code against the tree. The same functions back the MCP tools that this demo's
// chat pane and an outside Claude Code session use.

import type { Revertible } from "@fluidframework/tree";
import type { TreeViewAlpha } from "@fluidframework/tree/alpha";
import {
	createContext,
	createTreeAgent,
	type SharedTreeChatModel,
	type TreeAgentChatMessage,
} from "@fluidframework/tree-agent/alpha";
import { domainHints } from "../src/constants/domainHints.js";
import type { App } from "../src/schema/appSchema.js";
import { describeEdit, readCompactCanvas, takeSnapshot } from "./canvasSummary.js";

/** The edit tool's name, as tree-agent's prompt mentions it. It matches the MCP tool's name. */
export const EDIT_TOOL_NAME = "edit_canvas";

/** Where tree-agent's system prompt switches from the schema guide to the tree's current state. */
const STATE_MARKER = "The current state of `context.root`";

/** The most edits whose undo the server remembers per canvas. */
const MAX_REMEMBERED_EDITS = 50;

/** The two parts of tree-agent's system prompt for a canvas. */
interface CanvasPrompt {
	/** How to write edit code: the schema as TypeScript types, the editing API and the canvas's domain hints. */
	readonly guide: string;
	/** The tree's current state, as JSON, with the sentence that introduces it. */
	readonly state: string;
}

/**
 * Builds tree-agent's system prompt for the view, without calling a model: a stand-in model records the
 * system message the agent sends it and ends the turn.
 */
async function getCanvasPrompt(view: TreeViewAlpha<typeof App>): Promise<CanvasPrompt> {
	let systemPrompt: string | undefined;
	const recordingModel: SharedTreeChatModel = {
		name: "prompt-recorder",
		editToolName: EDIT_TOOL_NAME,
		invoke: async (history: readonly TreeAgentChatMessage[]) => {
			const first = history[0];
			if (first?.role === "system") {
				systemPrompt = first.content;
			}
			return { role: "assistant", content: "" };
		},
	};
	const agent = createTreeAgent(recordingModel, view, { domainHints });
	try {
		await agent.message("Describe the tree.");
	} finally {
		agent.dispose();
	}
	if (systemPrompt === undefined) {
		throw new Error("tree-agent did not produce a system prompt.");
	}
	const markerIndex = systemPrompt.lastIndexOf(STATE_MARKER);
	if (markerIndex === -1) {
		return { guide: systemPrompt, state: "" };
	}
	return {
		guide: systemPrompt.slice(0, markerIndex).trimEnd(),
		state: systemPrompt.slice(markerIndex),
	};
}

let cachedGuide: Promise<string> | undefined;

/** Returns the schema guide. It depends only on the schema, so it's built once. */
export function getCanvasGuide(view: TreeViewAlpha<typeof App>): Promise<string> {
	cachedGuide ??= getCanvasPrompt(view).then((prompt) => prompt.guide);
	cachedGuide.catch(() => {
		cachedGuide = undefined;
	});
	return cachedGuide;
}

/**
 * Returns the canvas's current state in a compact form (see canvasSummary.ts). tree-agent's own view of the
 * state can run to hundreds of thousands of characters, more than a tool result can carry.
 *
 * @param itemIds - Only these top-level items, in full.
 */
export function readCanvasState(
	view: TreeViewAlpha<typeof App>,
	itemIds?: readonly string[]
): string {
	return readCompactCanvas(view, itemIds);
}

/** The outcome of {@link editCanvas}. */
export type EditResult =
	| { readonly succeeded: true; readonly changes: string }
	| { readonly succeeded: false; readonly error: string };

type GeneratedFunction = (context: unknown) => unknown;

/**
 * Runs Claude's code against a fork of the canvas and merges the fork only if the code finishes without
 * throwing, as tree-agent does. Everyone with the canvas open sees the merged edit.
 *
 * The code runs in the server process with the server's permissions, like code the tree agent runs in a
 * browser runs with the page's. Only Claude, through this server's MCP endpoint, sends code here.
 *
 * @param code - The body of a function of `context`, as tree-agent's prompt asks for. It may be async.
 */
export async function editCanvas(
	view: TreeViewAlpha<typeof App>,
	code: string
): Promise<EditResult> {
	const fork = view.fork();
	try {
		// eslint-disable-next-line @typescript-eslint/no-implied-eval -- Running model-written edits is the tool's purpose.
		const run = new Function("context", code) as GeneratedFunction;
		await run(createContext(fork));
	} catch (error) {
		fork.dispose();
		return {
			succeeded: false,
			error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
		};
	}
	const before = takeSnapshot(view);
	view.merge(fork);
	return { succeeded: true, changes: describeEdit(view, before) };
}

/** The most characters a query result returns. */
const MAX_QUERY_RESULT_CHARACTERS = 20_000;

/**
 * Runs Claude's read-only code against a throwaway fork and returns what it returns, as JSON. Nothing it does
 * reaches the canvas. For details the compact view leaves out, such as per-character text formatting.
 *
 * @param code - The body of a function of `context` that returns the answer. It may be async.
 */
export async function queryCanvas(
	view: TreeViewAlpha<typeof App>,
	code: string
): Promise<EditResult> {
	const fork = view.fork();
	try {
		// eslint-disable-next-line @typescript-eslint/no-implied-eval -- Running model-written queries is the tool's purpose.
		const run = new Function("context", code) as GeneratedFunction;
		const answer = await run(createContext(fork));
		const json = JSON.stringify(answer, undefined, 1) ?? "undefined";
		return {
			succeeded: true,
			changes:
				json.length > MAX_QUERY_RESULT_CHARACTERS
					? `${json.slice(0, MAX_QUERY_RESULT_CHARACTERS)}\n[cut at ${MAX_QUERY_RESULT_CHARACTERS} of ${json.length} characters; return less]`
					: json,
		};
	} catch (error) {
		return {
			succeeded: false,
			error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
		};
	} finally {
		fork.dispose();
	}
}

/**
 * Remembers the server's own edits to each canvas, so Claude's changes can be undone. One edit is everything one
 * `edit_canvas` call merged, which can be several commits (each change the code makes outside a transaction).
 */
export class ClaudeEditHistory {
	readonly #edits = new WeakMap<TreeViewAlpha<typeof App>, Revertible[][]>();
	readonly #recording = new WeakMap<TreeViewAlpha<typeof App>, Revertible[]>();
	#reverting = false;

	/** Starts recording the server's edits to the view. Call once per view. */
	public track(view: TreeViewAlpha<typeof App>): void {
		const edits: Revertible[][] = [];
		this.#edits.set(view, edits);
		view.events.on("changed", (data, getRevertible) => {
			// Only the server's own edits are local here; other clients' edits arrive as remote changes. Commits made
			// while undoing aren't edits to remember.
			if (!data.isLocal || getRevertible === undefined || this.#reverting) {
				return;
			}
			const revertible = getRevertible();
			const recording = this.#recording.get(view);
			if (recording === undefined) {
				edits.push([revertible]);
			} else {
				recording.push(revertible);
			}
		});
	}

	/** Runs `body`, remembering every commit it makes to the view as a single edit. */
	public async record<T>(view: TreeViewAlpha<typeof App>, body: () => Promise<T>): Promise<T> {
		const recording: Revertible[] = [];
		this.#recording.set(view, recording);
		try {
			return await body();
		} finally {
			this.#recording.delete(view);
			const edits = this.#edits.get(view);
			if (edits !== undefined && recording.length > 0) {
				edits.push(recording);
				while (edits.length > MAX_REMEMBERED_EDITS) {
					for (const revertible of edits.shift() ?? []) {
						revertible.dispose();
					}
				}
			}
		}
	}

	/** How many of the server's edits to the view can be undone. */
	public count(view: TreeViewAlpha<typeof App>): number {
		return this.#edits.get(view)?.length ?? 0;
	}

	/**
	 * Undoes the server's most recent edits to the view, newest first.
	 *
	 * @returns How many edits were undone.
	 */
	public undo(view: TreeViewAlpha<typeof App>, editCount: number): number {
		const edits = this.#edits.get(view);
		let undone = 0;
		while (edits !== undefined && undone < editCount) {
			const edit = edits.pop();
			if (edit === undefined) {
				break;
			}
			this.#reverting = true;
			try {
				// Revert newest commit first; Revertible.revert() also disposes it.
				for (const revertible of [...edit].reverse()) {
					revertible.revert();
				}
			} finally {
				this.#reverting = false;
			}
			undone += 1;
		}
		return undone;
	}
}
