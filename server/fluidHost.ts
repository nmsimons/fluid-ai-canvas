/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

// The server's Fluid client. It joins canvases on the local Tinylicious service as the "Claude" user,
// so the edits Claude makes reach every open browser through the normal Fluid ops.

import { AzureClient } from "@fluidframework/azure-client";
import { AttachState, type IFluidContainer } from "fluid-framework";
import { TreeAlpha, type TreeViewAlpha } from "@fluidframework/tree/alpha";
import { App, appTreeConfiguration, Items } from "../src/schema/appSchema.js";
import { containerSchema } from "../src/schema/containerSchema.js";
import { InsecureTokenProvider } from "../src/infra/azure/azureTokenProvider.js";
import { OLDEST_SUPPORTED_CLIENT } from "../src/infra/fluidVersion.js";

/** The oldest Fluid client that may join; the browser app uses the same setting. */
const COMPATIBILITY_MODE = OLDEST_SUPPORTED_CLIENT;

/** The identity the server's edits and presence carry. */
export const CLAUDE_USER = { id: "claude", name: "Claude" } as const;

/** A canvas the server has open. */
export interface OpenCanvas {
	readonly id: string;
	readonly container: IFluidContainer<typeof containerSchema>;
	readonly view: TreeViewAlpha<typeof App>;
}

/** Creates, opens, imports and exports canvases on the local Fluid service. */
export class FluidHost {
	readonly #client: AzureClient;
	readonly #open = new Map<string, Promise<OpenCanvas>>();

	public constructor(endpoint: string) {
		this.#client = new AzureClient({
			connection: {
				type: "local",
				endpoint,
				tokenProvider: new InsecureTokenProvider("VALUE_NOT_USED", { ...CLAUDE_USER }),
			},
		});
	}

	/** Opens a canvas, or returns the copy the server already has open. */
	public async openCanvas(id: string): Promise<OpenCanvas> {
		let opening = this.#open.get(id);
		if (opening === undefined) {
			opening = this.#loadCanvas(id);
			this.#open.set(id, opening);
			// Forget a failed load so a later call can try again.
			opening.catch(() => this.#open.delete(id));
		}
		return opening;
	}

	/**
	 * Creates a canvas, empty or with the content of an export.
	 *
	 * @param content - The `App` content from {@link FluidHost.exportCanvas}, or undefined for an empty canvas.
	 * @returns The new canvas's container id.
	 */
	public async createCanvas(content?: unknown): Promise<string> {
		const { container } = await this.#client.createContainer(
			containerSchema,
			COMPATIBILITY_MODE
		);
		const view = getAppView(container);
		view.initialize(
			content === undefined
				? new App({ items: new Items([]), comments: [], inks: [] })
				: TreeAlpha.importVerbose(
						App,
						content as Parameters<typeof TreeAlpha.importVerbose>[1]
					)
		);
		const id = await container.attach();
		this.#open.set(id, Promise.resolve({ id, container, view }));
		return id;
	}

	/** Returns the canvas's content in Fluid's verbose JSON form, which {@link FluidHost.createCanvas} reads back. */
	public async exportCanvas(id: string): Promise<unknown> {
		const { view } = await this.openCanvas(id);
		return TreeAlpha.exportVerbose(view.root);
	}

	/** Closes every open canvas. */
	public async dispose(): Promise<void> {
		const canvases = await Promise.allSettled(this.#open.values());
		for (const result of canvases) {
			if (result.status === "fulfilled") {
				result.value.view.dispose();
				result.value.container.dispose();
			}
		}
		this.#open.clear();
	}

	async #loadCanvas(id: string): Promise<OpenCanvas> {
		const { container } = await this.#client.getContainer(
			id,
			containerSchema,
			COMPATIBILITY_MODE
		);
		if (container.attachState !== AttachState.Attached) {
			throw new Error(`Canvas ${id} is not attached.`);
		}
		const view = getAppView(container);
		if (!view.compatibility.canView) {
			view.dispose();
			container.dispose();
			throw new Error(`Canvas ${id} uses a schema this server can't read.`);
		}
		return { id, container, view };
	}
}

function getAppView(container: IFluidContainer<typeof containerSchema>): TreeViewAlpha<typeof App> {
	// viewWith returns the narrower TreeView type; the alpha view adds fork and merge, which edits need.
	return container.initialObjects.appData.viewWith(
		appTreeConfiguration
	) as unknown as TreeViewAlpha<typeof App>;
}
