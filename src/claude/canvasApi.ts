/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

// The browser side of the canvas server's REST API (server/index.ts). Vite proxies /api to the server.

/** A canvas in the server's catalog. */
export interface CanvasEntry {
	readonly key: string;
	readonly name: string;
	readonly containerId: string;
	readonly createdAt: string;
	readonly updatedAt: string;
}

/** What a canvas export file holds. */
export interface CanvasExport {
	readonly format: "fluid-canvas";
	readonly version: 1;
	readonly name: string;
	readonly content: unknown;
}

/** A model the chat can use. */
export type ChatModel = "opus" | "sonnet" | "haiku";
/** How hard the model thinks. */
export type ChatEffort = "low" | "medium" | "high";

/** A server-sent event from POST /api/chat; see server/chat.ts. */
export type ChatEvent =
	| { readonly type: "session"; readonly sessionId: string; readonly model: string }
	| { readonly type: "text"; readonly text: string }
	| { readonly type: "tool"; readonly id: string; readonly name: string }
	| { readonly type: "toolResult"; readonly id: string; readonly isError: boolean }
	| { readonly type: "done"; readonly sessionId?: string; readonly durationMs?: number }
	| { readonly type: "error"; readonly message: string };

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
	const response = await fetch(`/api${path}`, {
		...init,
		headers: { "Content-Type": "application/json", ...init?.headers },
	});
	const body: unknown = await response.json().catch(() => undefined);
	if (!response.ok) {
		const message =
			typeof body === "object" && body !== null && "error" in body
				? String(body.error)
				: response.statusText;
		throw new Error(message);
	}
	return body as T;
}

/** Lists the canvases, most recently changed first. */
export function listCanvases(): Promise<readonly CanvasEntry[]> {
	return requestJson("/canvases");
}

/** Gets a canvas, making sure the Fluid service has it (the server restores it from its saved copy if not). */
export function getCanvas(key: string): Promise<CanvasEntry> {
	return requestJson(`/canvases/${encodeURIComponent(key)}`);
}

/** Creates an empty canvas. */
export function createCanvas(name: string): Promise<CanvasEntry> {
	return requestJson("/canvases", { method: "POST", body: JSON.stringify({ name }) });
}

/** Renames a canvas. */
export function renameCanvas(key: string, name: string): Promise<CanvasEntry> {
	return requestJson(`/canvases/${encodeURIComponent(key)}`, {
		method: "PATCH",
		body: JSON.stringify({ name }),
	});
}

/** Creates a canvas from an export file's contents. */
export function importCanvas(
	file: CanvasExport | { readonly content?: unknown },
	name: string
): Promise<CanvasEntry> {
	return requestJson("/canvases/import", {
		method: "POST",
		body: JSON.stringify({ name, content: file.content }),
	});
}

/** Downloads a canvas as a .canvas.json file. */
export function downloadCanvas(key: string): void {
	const link = document.createElement("a");
	link.href = `/api/canvases/${encodeURIComponent(key)}/export`;
	link.download = "";
	link.click();
}

/** How many of Claude's edits to the canvas can be undone. */
export async function getClaudeEditCount(key: string): Promise<number> {
	const { count } = await requestJson<{ count: number }>(
		`/canvases/${encodeURIComponent(key)}/claude-edits`
	);
	return count;
}

/** Undoes Claude's most recent edits to the canvas. Returns how many can still be undone. */
export async function undoClaudeEdits(key: string, count = 1): Promise<number> {
	const { remaining } = await requestJson<{ remaining: number }>(
		`/canvases/${encodeURIComponent(key)}/undo-claude`,
		{ method: "POST", body: JSON.stringify({ count }) }
	);
	return remaining;
}

/** Returns the address of a canvas in this app. */
export function getCanvasUrl(key: string): string {
	const url = new URL(window.location.href);
	url.search = "";
	url.searchParams.set("canvas", key);
	return url.toString();
}

/**
 * Sends a chat message and calls `onEvent` for each event of Claude's reply until the turn ends.
 * Abort the signal to stop Claude.
 */
export async function sendChatMessage(
	request: {
		readonly canvasKey: string;
		readonly message: string;
		readonly sessionId?: string;
		readonly model: ChatModel;
		readonly effort: ChatEffort;
	},
	onEvent: (event: ChatEvent) => void,
	signal: AbortSignal
): Promise<void> {
	const response = await fetch("/api/chat", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(request),
		signal,
	});
	if (!response.ok || response.body === null) {
		const body: unknown = await response.json().catch(() => undefined);
		const message =
			typeof body === "object" && body !== null && "error" in body
				? String(body.error)
				: response.statusText;
		onEvent({ type: "error", message });
		return;
	}

	const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
	let buffered = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) {
			return;
		}
		buffered += value;
		let boundary = buffered.indexOf("\n\n");
		while (boundary !== -1) {
			const block = buffered.slice(0, boundary);
			buffered = buffered.slice(boundary + 2);
			const data = block
				.split("\n")
				.filter((line) => line.startsWith("data: "))
				.map((line) => line.slice("data: ".length))
				.join("\n");
			if (data.length > 0) {
				onEvent(JSON.parse(data) as ChatEvent);
			}
			boundary = buffered.indexOf("\n\n");
		}
	}
}
