/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

// `pnpm dev`: starts the local Fluid service (Tinylicious, unless one is already running on its port), the
// canvas server, and the Vite dev server, and stops them together on Ctrl+C.

import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bin = (name) => path.join(root, "node_modules", name);
const FLUID_PORT = 7070;

/** Whether something is listening on the port. */
function isPortInUse(port) {
	return new Promise((resolve) => {
		const socket = createConnection({ port, host: "127.0.0.1" });
		socket.once("connect", () => {
			socket.end();
			resolve(true);
		});
		socket.once("error", () => resolve(false));
	});
}

async function waitForPort(port, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await isPortInUse(port)) {
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	throw new Error(
		`Nothing started listening on port ${port} within ${timeoutMs / 1000} seconds.`
	);
}

const children = [];
function start(label, color, script, args = []) {
	const child = spawn(process.execPath, [script, ...args], { cwd: root, env: process.env });
	const prefix = `\u001b[${color}m[${label}]\u001b[0m `;
	for (const stream of [child.stdout, child.stderr]) {
		let pending = "";
		stream.setEncoding("utf8");
		stream.on("data", (chunk) => {
			pending += chunk;
			const lines = pending.split(/\r?\n/);
			pending = lines.pop() ?? "";
			for (const line of lines) {
				process.stdout.write(`${prefix}${line}\n`);
			}
		});
	}
	child.on("exit", (code) => {
		process.stdout.write(`${prefix}exited (${code ?? "signal"})\n`);
		stopAll(code ?? 1);
	});
	children.push(child);
	return child;
}

let stopping = false;
function stopAll(exitCode = 0) {
	if (stopping) {
		return;
	}
	stopping = true;
	for (const child of children) {
		child.kill();
	}
	setTimeout(() => process.exit(exitCode), 500);
}
process.on("SIGINT", () => stopAll(0));
process.on("SIGTERM", () => stopAll(0));

if (await isPortInUse(FLUID_PORT)) {
	console.log(`Using the Fluid service already running on port ${FLUID_PORT}.`);
} else {
	start("fluid", "35", bin("tinylicious/dist/index.js"));
	await waitForPort(FLUID_PORT, 60_000);
}
start("server", "36", bin("tsx/dist/cli.mjs"), [
	"watch",
	"--clear-screen=false",
	"server/index.ts",
]);
start("app", "32", bin("vite/bin/vite.js"));
