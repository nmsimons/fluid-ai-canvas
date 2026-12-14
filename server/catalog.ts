/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

// The list of canvases, by name. Tinylicious can't list its documents and, on this machine, keeps them only in
// memory, so each canvas has a stable key here plus the Fluid container that currently holds it. The server
// saves each canvas's content next to this file and moves it to a new container if Tinylicious loses it.

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

/** A canvas in the catalog. */
export interface CanvasEntry {
	/** The canvas's stable key, used in URLs and by Claude's tools. */
	readonly key: string;
	readonly name: string;
	/** The Fluid container that holds the canvas now. */
	readonly containerId: string;
	readonly createdAt: string;
	readonly updatedAt: string;
}

const MAX_NAME_LENGTH = 120;

/** Reads and writes the catalog file. Writes are serialized so concurrent requests can't lose entries. */
export class CanvasCatalog {
	readonly #filePath: string;
	#entries: CanvasEntry[] | undefined;
	#pendingWrite: Promise<void> = Promise.resolve();

	public constructor(filePath: string) {
		this.#filePath = filePath;
	}

	/** Returns the canvases, most recently updated first. */
	public async list(): Promise<readonly CanvasEntry[]> {
		const entries = await this.#load();
		return [...entries].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
	}

	/** Returns the canvas with this key, if the catalog has it. */
	public async get(key: string): Promise<CanvasEntry | undefined> {
		return (await this.#load()).find((entry) => entry.key === key);
	}

	/** Adds a canvas under a new key. A blank name becomes "Untitled canvas". */
	public async add(name: string, containerId: string): Promise<CanvasEntry> {
		const now = new Date().toISOString();
		const entry: CanvasEntry = {
			key: randomUUID(),
			name: normalizeName(name),
			containerId,
			createdAt: now,
			updatedAt: now,
		};
		await this.#update((entries) => [...entries, entry]);
		return entry;
	}

	/** Changes a canvas's name or container. */
	public async update(
		key: string,
		changes: {
			readonly name?: string;
			readonly containerId?: string;
			readonly touched?: boolean;
		}
	): Promise<CanvasEntry | undefined> {
		let updated: CanvasEntry | undefined;
		await this.#update((entries) =>
			entries.map((entry) => {
				if (entry.key !== key) {
					return entry;
				}
				updated = {
					...entry,
					name: changes.name === undefined ? entry.name : normalizeName(changes.name),
					containerId: changes.containerId ?? entry.containerId,
					updatedAt:
						changes.touched === true || changes.name !== undefined
							? new Date().toISOString()
							: entry.updatedAt,
				};
				return updated;
			})
		);
		return updated;
	}

	async #load(): Promise<CanvasEntry[]> {
		if (this.#entries === undefined) {
			try {
				const parsed: unknown = JSON.parse(await readFile(this.#filePath, "utf8"));
				this.#entries = Array.isArray(parsed) ? parsed.filter(isCanvasEntry) : [];
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
					throw error;
				}
				this.#entries = [];
			}
		}
		return this.#entries;
	}

	async #update(change: (entries: CanvasEntry[]) => CanvasEntry[]): Promise<void> {
		const write = this.#pendingWrite.then(async () => {
			const next = change(await this.#load());
			this.#entries = next;
			await writeFileAtomically(this.#filePath, `${JSON.stringify(next, undefined, "\t")}\n`);
		});
		// Keep the chain alive after a failed write; the caller still sees the failure.
		this.#pendingWrite = write.catch(() => undefined);
		await write;
	}
}

/** Writes a temporary file and renames it over the target, so a crash mid-write can't leave a truncated file. */
export async function writeFileAtomically(filePath: string, content: string): Promise<void> {
	await mkdir(path.dirname(filePath), { recursive: true });
	const temporaryPath = `${filePath}.tmp`;
	await writeFile(temporaryPath, content, "utf8");
	await rename(temporaryPath, filePath);
}

function normalizeName(name: string): string {
	const trimmed = name.trim().slice(0, MAX_NAME_LENGTH);
	return trimmed.length > 0 ? trimmed : "Untitled canvas";
}

function isCanvasEntry(value: unknown): value is CanvasEntry {
	if (typeof value !== "object" || value === null) {
		return false;
	}
	const entry = value as Record<string, unknown>;
	return (
		typeof entry.key === "string" &&
		typeof entry.name === "string" &&
		typeof entry.containerId === "string" &&
		typeof entry.createdAt === "string" &&
		typeof entry.updatedAt === "string"
	);
}
