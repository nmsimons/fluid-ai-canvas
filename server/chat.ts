/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

// The app's chat: each turn runs Claude Code headless (`claude -p`) with your own Claude login, the canvas MCP
// server as its only tools, and streams the reply to the browser as server-sent events.

import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Request, Response } from "express";
import { z } from "zod";
import { getCanvasGuide, EDIT_TOOL_NAME } from "./canvasTools.js";
import type { CanvasStore } from "./canvasStore.js";
import { MCP_SERVER_NAME } from "./mcp.js";

/** The models the chat offers. Claude Code resolves these aliases to the current model of each family. */
export const CHAT_MODELS = ["opus", "sonnet", "haiku"] as const;
/** The effort levels the chat offers. */
export const CHAT_EFFORTS = ["low", "medium", "high"] as const;

const chatRequestSchema = z.object({
	canvasKey: z.string().min(1),
	message: z.string().min(1).max(20_000),
	/** The Claude Code session to continue, from an earlier turn's `session` event. */
	sessionId: z.string().uuid().optional(),
	model: z.enum(CHAT_MODELS).default("opus"),
	effort: z.enum(CHAT_EFFORTS).default("medium"),
});

/** What the browser receives, one server-sent event per item. */
export type ChatEvent =
	| { readonly type: "session"; readonly sessionId: string; readonly model: string }
	| { readonly type: "text"; readonly text: string }
	| { readonly type: "tool"; readonly id: string; readonly name: string }
	| { readonly type: "toolResult"; readonly id: string; readonly isError: boolean }
	| { readonly type: "done"; readonly sessionId?: string; readonly durationMs?: number }
	| { readonly type: "error"; readonly message: string };

const AUTH_FAILURE = /Failed to authenticate|claude auth login|Invalid API key|not logged in/i;

/** Runs Claude Code turns for the app's chat pane. */
export class ClaudeChat {
	readonly #store: CanvasStore;
	readonly #workFolder: string;
	readonly #mcpConfigPath: string;
	readonly #mcpUrl: string;
	readonly #claudeExecutable: string;

	public constructor(options: {
		readonly store: CanvasStore;
		readonly dataFolder: string;
		readonly mcpUrl: string;
		readonly claudeExecutable?: string;
	}) {
		this.#store = options.store;
		this.#workFolder = path.join(options.dataFolder, "claude");
		this.#mcpConfigPath = path.join(this.#workFolder, "mcp.json");
		this.#mcpUrl = options.mcpUrl;
		this.#claudeExecutable =
			options.claudeExecutable ?? (process.platform === "win32" ? "claude.exe" : "claude");
	}

	/** Handles POST /api/chat: validates the request, then streams one Claude turn. */
	public async handle(request: Request, response: Response): Promise<void> {
		const parsed = chatRequestSchema.safeParse(request.body);
		if (!parsed.success) {
			response
				.status(400)
				.json({ error: parsed.error.issues.map((issue) => issue.message).join("; ") });
			return;
		}
		const turn = parsed.data;

		let systemPromptPath: string;
		try {
			systemPromptPath = await this.#prepare(turn.canvasKey);
		} catch (error) {
			response.status(404).json({ error: (error as Error).message });
			return;
		}

		response.writeHead(200, {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache, no-transform",
			Connection: "keep-alive",
		});
		const send = (event: ChatEvent): void => {
			response.write(`data: ${JSON.stringify(event)}\n\n`);
		};

		const args = [
			"--print",
			"--output-format",
			"stream-json",
			"--verbose",
			"--include-partial-messages",
			"--model",
			turn.model,
			"--effort",
			turn.effort,
			// No built-in tools (files, shell, web): only the canvas tools from the MCP server.
			"--tools",
			"",
			"--mcp-config",
			this.#mcpConfigPath,
			"--strict-mcp-config",
			"--allowedTools",
			`mcp__${MCP_SERVER_NAME}`,
			"--permission-mode",
			"dontAsk",
			// Ignore user and project settings (hooks, plugins, other MCP servers) for a predictable, faster start.
			"--setting-sources",
			"",
			"--append-system-prompt-file",
			systemPromptPath,
			...(turn.sessionId === undefined ? [] : ["--resume", turn.sessionId]),
		];

		const child = spawn(this.#claudeExecutable, args, {
			cwd: path.join(this.#workFolder, "workdir"),
			env: getChildEnvironment(),
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});

		let finished = false;
		let stderrTail = "";
		const finish = (event: ChatEvent): void => {
			if (finished) {
				return;
			}
			finished = true;
			send(event);
			response.end();
		};

		// Stop Claude if the browser goes away (Stop button, closed tab) before the turn ends.
		response.on("close", () => {
			if (!finished) {
				finished = true;
				child.kill();
			}
		});

		child.on("error", (error) => {
			finish({
				type: "error",
				message:
					(error as NodeJS.ErrnoException).code === "ENOENT"
						? `Couldn't start Claude Code ("${this.#claudeExecutable}"). Install it, or set CLAUDE_EXECUTABLE to its path.`
						: `Couldn't start Claude Code: ${error.message}`,
			});
		});
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			stderrTail = (stderrTail + chunk).slice(-2000);
		});

		// Claude Code writes one JSON event per line.
		let pendingOutput = "";
		const handleLine = (line: string): void => {
			for (const event of parseClaudeEvent(line)) {
				if (event.type === "done" || event.type === "error") {
					finish(event);
				} else if (!finished) {
					send(event);
				}
			}
		};
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			pendingOutput += chunk;
			let newline = pendingOutput.indexOf("\n");
			while (newline !== -1) {
				handleLine(pendingOutput.slice(0, newline));
				pendingOutput = pendingOutput.slice(newline + 1);
				newline = pendingOutput.indexOf("\n");
			}
		});
		child.stdout.on("end", () => handleLine(pendingOutput));

		child.on("close", (exitCode) => {
			if (exitCode === 0) {
				finish({ type: "done" });
				return;
			}
			const detail = stderrTail.trim();
			finish({
				type: "error",
				message: AUTH_FAILURE.test(detail)
					? signInMessage()
					: `Claude Code stopped (exit code ${exitCode}). ${detail}`,
			});
		});

		child.stdin.end(turn.message);
	}

	/** Writes the files a turn needs: the MCP config and the canvas's system prompt. Returns the prompt's path. */
	async #prepare(canvasKey: string): Promise<string> {
		const { entry, view } = await this.#store.open(canvasKey);
		const guide = await getCanvasGuide(view);
		await mkdir(path.join(this.#workFolder, "workdir"), { recursive: true });
		await mkdir(path.join(this.#workFolder, "prompts"), { recursive: true });
		await writeFile(
			this.#mcpConfigPath,
			JSON.stringify(
				{ mcpServers: { [MCP_SERVER_NAME]: { type: "http", url: this.#mcpUrl } } },
				undefined,
				2
			)
		);
		const promptPath = path.join(this.#workFolder, "prompts", `${path.basename(entry.key)}.md`);
		await writeFile(promptPath, getSystemPrompt(entry.name, entry.key, guide));
		return promptPath;
	}
}

function getSystemPrompt(canvasName: string, canvasKey: string, guide: string): string {
	return `You are Claude, working inside a collaborative whiteboard app. The person chatting with you is looking at the canvas "${canvasName}" (key: ${canvasKey}), and others may have it open too. Everyone sees your edits live.

How to work:
- Call read_canvas first to see the current content, then ${EDIT_TOOL_NAME} with code written as the guide below describes. Use key "${canvasKey}" for both.
- Sign your work as Claude: wherever the guide creates a User (its examples use "AI"), use context.create.User({ id: "claude", name: "Claude" }), a fresh one for each create call.
- Prefer one ${EDIT_TOOL_NAME} call that makes the whole change. If the code throws, nothing changed: fix it and try again.
- When a request is vague, pick sensible details and act rather than asking. Place new items where they don't overlap existing ones.
- Reply briefly in plain prose (Markdown is fine) describing what you changed. Don't show code, JSON or tool names unless asked.
- Never throw an error on purpose from ${EDIT_TOOL_NAME}, to inspect, check counts or dry-run code: every failed edit shows in this chat and looks like a failure. To inspect or test, use query_canvas (a throwaway copy that returns what your code returns; you can run your planned edit there and return a summary), then make one clean ${EDIT_TOOL_NAME} call.
- If asked to undo your changes, use undo_claude_edits.

# Canvas editing guide

${guide}
`;
}

/**
 * Translates one line of Claude Code's stream-json output into chat events.
 * Text arrives as partial-message deltas; tool calls are reported when they start and when their results come back.
 */
function parseClaudeEvent(line: string): ChatEvent[] {
	let message: Record<string, any>;
	try {
		message = JSON.parse(line) as Record<string, any>;
	} catch {
		return [];
	}
	switch (message.type) {
		case "system":
			return message.subtype === "init" && typeof message.session_id === "string"
				? [
						{
							type: "session",
							sessionId: message.session_id,
							model: String(message.model ?? ""),
						},
					]
				: [];
		case "stream_event": {
			const event = message.event as Record<string, any> | undefined;
			if (event?.type === "content_block_delta" && event.delta?.type === "text_delta") {
				return [{ type: "text", text: String(event.delta.text) }];
			}
			if (event?.type === "content_block_start" && event.content_block?.type === "tool_use") {
				return [
					{
						type: "tool",
						id: String(event.content_block.id),
						name: getToolLabel(event.content_block.name),
					},
				];
			}
			return [];
		}
		case "user": {
			const content: unknown = message.message?.content;
			if (!Array.isArray(content)) {
				return [];
			}
			return content
				.filter((block: Record<string, any>) => block?.type === "tool_result")
				.map((block: Record<string, any>) => ({
					type: "toolResult" as const,
					id: String(block.tool_use_id),
					isError: block.is_error === true,
				}));
		}
		case "result": {
			if (message.is_error === true || message.subtype !== "success") {
				const detail = String(message.result ?? message.subtype ?? "unknown error");
				return [
					{
						type: "error",
						message: AUTH_FAILURE.test(detail) ? signInMessage() : detail,
					},
				];
			}
			return [
				{
					type: "done",
					sessionId:
						typeof message.session_id === "string" ? message.session_id : undefined,
					durationMs:
						typeof message.duration_ms === "number" ? message.duration_ms : undefined,
				},
			];
		}
		default:
			return [];
	}
}

/** Turns `mcp__canvas__edit_canvas` into `edit_canvas`. */
function getToolLabel(name: unknown): string {
	const text = String(name);
	const prefix = `mcp__${MCP_SERVER_NAME}__`;
	return text.startsWith(prefix) ? text.slice(prefix.length) : text;
}

function signInMessage(): string {
	return "Claude Code isn't signed in. In a terminal, run `claude auth login` and sign in with your Claude account, then try again.";
}

/**
 * The environment for the Claude Code child process. When this server is started from inside another Claude Code
 * session, that session's variables (its own session id, host connection and API routing) would make the child
 * act as part of it; dropping them makes the child use this machine's own Claude login.
 */
function getChildEnvironment(): NodeJS.ProcessEnv {
	const insideClaudeCode = process.env.CLAUDECODE !== undefined;
	const environment: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(process.env)) {
		const isHostVariable =
			name === "CLAUDECODE" ||
			name.startsWith("CLAUDE_CODE_") ||
			name.startsWith("CLAUDE_AGENT_SDK_") ||
			name === "CLAUDE_PID" ||
			name === "CLAUDE_EFFORT" ||
			(insideClaudeCode && name.startsWith("ANTHROPIC_"));
		if (!isHostVariable) {
			environment[name] = value;
		}
	}
	return environment;
}
