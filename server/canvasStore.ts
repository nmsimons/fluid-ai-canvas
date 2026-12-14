/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

// Canvases by key: opens each one's Fluid container, saves its content to data/canvases/<key>.json shortly
// after every change, and moves a canvas to a new container from that file when Tinylicious no longer has it
// (Tinylicious keeps documents in memory here, so a restart loses them).

import { readFile } from "node:fs/promises";
import path from "node:path";
import { CanvasCatalog, writeFileAtomically, type CanvasEntry } from "./catalog.js";
import { ClaudeEditHistory } from "./canvasTools.js";
import { FluidHost, type OpenCanvas } from "./fluidHost.js";

/** How long to wait after a change before saving, so a burst of edits is saved once. */
const SAVE_DELAY_MS = 1000;

/** How long to wait for Tinylicious to load a container before treating it as lost. */
const LOAD_TIMEOUT_MS = 15_000;

/** A canvas that is open on the server. */
export interface LoadedCanvas extends OpenCanvas {
	readonly entry: CanvasEntry;
}

/** Thrown for a canvas key the catalog doesn't have. */
export class UnknownCanvasError extends Error {
	public constructor(key: string) {
		super(`No canvas has the key ${key}. Call list_canvases to see the canvases.`);
		this.name = "UnknownCanvasError";
	}
}

/** Opens, creates, saves and recovers canvases. */
export class CanvasStore {
	public readonly edits = new ClaudeEditHistory();
	readonly #host: FluidHost;
	readonly #catalog: CanvasCatalog;
	readonly #canvasFolder: string;
	readonly #loading = new Map<string, Promise<LoadedCanvas>>();
	readonly #saveTimers = new Map<string, NodeJS.Timeout>();

	public constructor(options: { readonly fluidEndpoint: string; readonly dataFolder: string }) {
		this.#host = new FluidHost(options.fluidEndpoint);
		this.#catalog = new CanvasCatalog(path.join(options.dataFolder, "canvases.json"));
		this.#canvasFolder = path.join(options.dataFolder, "canvases");
	}

	/** Returns the canvases, most recently updated first. */
	public list(): Promise<readonly CanvasEntry[]> {
		return this.#catalog.list();
	}

	/** Returns a canvas's catalog entry. */
	public async getEntry(key: string): Promise<CanvasEntry> {
		const entry = await this.#catalog.get(key);
		if (entry === undefined) {
			throw new UnknownCanvasError(key);
		}
		return entry;
	}

	/**
	 * Opens a canvas, moving it to a new container from its saved file if Tinylicious has lost it.
	 * The returned entry has the container id that browsers should load.
	 */
	public async open(key: string): Promise<LoadedCanvas> {
		let loading = this.#loading.get(key);
		if (loading === undefined) {
			loading = this.#openOrRecover(key);
			this.#loading.set(key, loading);
			loading.catch(() => this.#loading.delete(key));
		}
		return loading;
	}

	/**
	 * Creates a canvas.
	 *
	 * @param name - The canvas's name.
	 * @param content - Exported canvas content to start from, or undefined for an empty canvas.
	 */
	public async create(name: string, content?: unknown): Promise<LoadedCanvas> {
		const containerId = await this.#host.createCanvas(content);
		const entry = await this.#catalog.add(name, containerId);
		const loading = this.#watch(entry, await this.#host.openCanvas(containerId));
		this.#loading.set(entry.key, loading);
		const canvas = await loading;
		await this.#save(entry.key);
		return canvas;
	}

	/** Renames a canvas. */
	public async rename(key: string, name: string): Promise<CanvasEntry> {
		const entry = await this.#catalog.update(key, { name });
		if (entry === undefined) {
			throw new UnknownCanvasError(key);
		}
		return entry;
	}

	/** Returns a canvas's content, in the form {@link CanvasStore.create} accepts. */
	public async export(key: string): Promise<unknown> {
		const { entry } = await this.open(key);
		return this.#host.exportCanvas(entry.containerId);
	}

	/** Saves every canvas with a pending change, then closes them. */
	public async dispose(): Promise<void> {
		const pending = [...this.#saveTimers.keys()];
		for (const timer of this.#saveTimers.values()) {
			clearTimeout(timer);
		}
		this.#saveTimers.clear();
		await Promise.allSettled(pending.map((key) => this.#save(key)));
		await this.#host.dispose();
	}

	async #openOrRecover(key: string): Promise<LoadedCanvas> {
		const entry = await this.getEntry(key);
		try {
			const canvas = await withTimeout(
				this.#host.openCanvas(entry.containerId),
				LOAD_TIMEOUT_MS
			);
			return await this.#watch(entry, canvas);
		} catch (error) {
			const saved = await this.#readSaved(key);
			if (saved === undefined) {
				throw new Error(
					`Couldn't load canvas "${entry.name}", and it has no saved copy: ${(error as Error).message}`
				);
			}
			console.warn(
				`Canvas "${entry.name}" wasn't in Tinylicious; restoring it from its saved copy.`
			);
			const containerId = await this.#host.createCanvas(saved);
			const moved = (await this.#catalog.update(key, { containerId })) ?? entry;
			return this.#watch(moved, await this.#host.openCanvas(containerId));
		}
	}

	async #watch(entry: CanvasEntry, canvas: OpenCanvas): Promise<LoadedCanvas> {
		this.edits.track(canvas.view);
		canvas.view.events.on("changed", () => this.#scheduleSave(entry.key));
		return { ...canvas, entry };
	}

	#scheduleSave(key: string): void {
		clearTimeout(this.#saveTimers.get(key));
		this.#saveTimers.set(
			key,
			setTimeout(() => {
				this.#saveTimers.delete(key);
				this.#save(key).catch((error: unknown) =>
					console.error(`Couldn't save canvas ${key}:`, error)
				);
			}, SAVE_DELAY_MS)
		);
	}

	async #save(key: string): Promise<void> {
		const content = await this.export(key);
		await writeFileAtomically(this.#savedPath(key), JSON.stringify(content));
		await this.#catalog.update(key, { touched: true });
	}

	async #readSaved(key: string): Promise<unknown> {
		try {
			return JSON.parse(await readFile(this.#savedPath(key), "utf8"));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return undefined;
			}
			throw error;
		}
	}

	#savedPath(key: string): string {
		// Keys are UUIDs from the catalog, never user text, but keep the path inside the folder regardless.
		return path.join(this.#canvasFolder, `${path.basename(key)}.json`);
	}
}

async function withTimeout<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new Error(`Timed out after ${milliseconds} ms`)),
			milliseconds
		);
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		clearTimeout(timer);
	}
}
