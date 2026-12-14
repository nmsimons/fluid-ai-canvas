/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

// The canvas server: the REST API the app uses to list, open, create, import and export canvases, the chat
// endpoint that runs Claude Code, and the canvas MCP endpoint. It listens on 127.0.0.1 only.

import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { type NextFunction, type Request, type Response } from "express";
import { localhostHostValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { CanvasStore, UnknownCanvasError } from "./canvasStore.js";
import { CHAT_EFFORTS, CHAT_MODELS, ClaudeChat } from "./chat.js";
import { createCanvasMcpServer } from "./mcp.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.CANVAS_SERVER_PORT ?? 5181);
const appUrl = process.env.CANVAS_APP_URL ?? "http://localhost:5180";
const fluidEndpoint = process.env.FLUID_ENDPOINT ?? "http://localhost:7070";
const dataFolder = path.resolve(projectRoot, process.env.CANVAS_DATA_FOLDER ?? "data");
const mcpUrl = `http://127.0.0.1:${port}/mcp`;

/** The browser origins allowed to call the REST API (the Vite dev server proxies to it). */
const allowedOrigins = new Set([appUrl, appUrl.replace("localhost", "127.0.0.1")]);

const store = new CanvasStore({ fluidEndpoint, dataFolder });
const chat = new ClaudeChat({
	store,
	dataFolder,
	mcpUrl,
	claudeExecutable: process.env.CLAUDE_EXECUTABLE,
});

const app = express();
app.disable("x-powered-by");
// Reject requests whose Host isn't localhost, so a web page can't reach this server through DNS rebinding.
app.use(localhostHostValidation());
app.use(express.json({ limit: "25mb" }));

/**
 * The REST API is for the app only: a request from any other web page (which browsers mark with its Origin)
 * is refused, so a page you visit can't spend your Claude usage or change your canvases.
 */
function requireAppOrigin(request: Request, response: Response, next: NextFunction): void {
	const origin = request.get("origin");
	if (origin !== undefined && !allowedOrigins.has(origin)) {
		response.status(403).json({ error: "This API only accepts requests from the canvas app." });
		return;
	}
	next();
}

/** MCP clients such as Claude Code aren't browsers and send no Origin, so a browser request is refused. */
function refuseBrowsers(request: Request, response: Response, next: NextFunction): void {
	if (request.get("origin") !== undefined) {
		response.status(403).json({ error: "The MCP endpoint doesn't accept browser requests." });
		return;
	}
	next();
}

const nameSchema = z.object({ name: z.string().max(120).default("") });
const importSchema = z.object({ name: z.string().max(120).default(""), content: z.unknown() });
const undoSchema = z.object({ count: z.number().int().min(1).max(50).default(1) });

const api = express.Router();
api.use(requireAppOrigin);

api.get("/canvases", async (_request, response) => {
	response.json(await store.list());
});

api.post("/canvases", async (request, response) => {
	const { name } = nameSchema.parse(request.body ?? {});
	const { entry } = await store.create(name);
	response.status(201).json(entry);
});

api.post("/canvases/import", async (request, response) => {
	const { name, content } = importSchema.parse(request.body ?? {});
	if (content === undefined || content === null) {
		response.status(400).json({ error: "The import has no canvas content." });
		return;
	}
	try {
		const { entry } = await store.create(name, content);
		response.status(201).json(entry);
	} catch (error) {
		response
			.status(400)
			.json({ error: `That file isn't a canvas export: ${(error as Error).message}` });
	}
});

api.get("/canvases/:key", async (request, response) => {
	// Opening it here makes sure Tinylicious has the container (restoring it if needed) before the browser loads it.
	const { entry } = await store.open(request.params.key);
	response.json(entry);
});

api.patch("/canvases/:key", async (request, response) => {
	const { name } = nameSchema.parse(request.body ?? {});
	response.json(await store.rename(request.params.key, name));
});

api.get("/canvases/:key/export", async (request, response) => {
	const entry = await store.getEntry(request.params.key);
	const content = await store.export(entry.key);
	const fileName = `${entry.name.replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "") || "canvas"}.canvas.json`;
	response.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
	response.json({ format: "fluid-canvas", version: 1, name: entry.name, content });
});

api.get("/canvases/:key/claude-edits", async (request, response) => {
	const { view } = await store.open(request.params.key);
	response.json({ count: store.edits.count(view) });
});

api.post("/canvases/:key/undo-claude", async (request, response) => {
	const { count } = undoSchema.parse(request.body ?? {});
	const { view } = await store.open(request.params.key);
	response.json({ undone: store.edits.undo(view, count), remaining: store.edits.count(view) });
});

api.get("/chat/options", (_request, response) => {
	response.json({
		models: CHAT_MODELS,
		efforts: CHAT_EFFORTS,
		defaultModel: "opus",
		defaultEffort: "medium",
	});
});

api.post("/chat", (request, response, next) => {
	chat.handle(request, response).catch(next);
});

app.use("/api", api);

// The MCP endpoint is stateless: each request gets its own server and transport over the shared canvases.
app.post("/mcp", refuseBrowsers, async (request, response, next) => {
	try {
		const server = createCanvasMcpServer(store, appUrl);
		const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
		response.on("close", () => {
			void transport.close();
			void server.close();
		});
		await server.connect(transport);
		await transport.handleRequest(request, response, request.body);
	} catch (error) {
		next(error);
	}
});
app.all("/mcp", (_request, response) => {
	response.status(405).set("Allow", "POST").json({ error: "Use POST." });
});

// Errors: unknown canvases are 404s, bad input 400s, and anything else a 500 with its message.
app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
	if (response.headersSent) {
		response.end();
		return;
	}
	if (error instanceof UnknownCanvasError) {
		response.status(404).json({ error: error.message });
	} else if (error instanceof z.ZodError) {
		response.status(400).json({ error: error.issues.map((issue) => issue.message).join("; ") });
	} else {
		console.error(error);
		response
			.status(500)
			.json({ error: error instanceof Error ? error.message : String(error) });
	}
});

const httpServer = app.listen(port, "127.0.0.1", () => {
	console.log(`Canvas server on http://127.0.0.1:${port} (data in ${dataFolder})`);
	console.log(`  MCP endpoint: ${mcpUrl}`);
	console.log(`  Fluid service: ${fluidEndpoint}   App: ${appUrl}`);
});

async function shutDown(): Promise<void> {
	httpServer.close();
	await store.dispose();
	process.exit(0);
}
process.on("SIGINT", () => void shutDown());
process.on("SIGTERM", () => void shutDown());
