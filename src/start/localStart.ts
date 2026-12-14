/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { AzureClient } from "@fluidframework/azure-client";
import type { PublicClientApplication } from "@azure/msal-browser";
import { loadApp, showCanvasPicker } from "../AppLoad.js";
import { getClientProps } from "../infra/azure/azureClientProps.js";
import { getCanvas } from "../claude/canvasApi.js";
import { showErrorMessage } from "./ErrorMessage.js";

const ADJECTIVES = [
	"Amber",
	"Brisk",
	"Coral",
	"Dusky",
	"Eager",
	"Fern",
	"Golden",
	"Hazel",
	"Indigo",
	"Jade",
];
const ANIMALS = [
	"Otter",
	"Heron",
	"Lynx",
	"Panda",
	"Finch",
	"Gecko",
	"Koala",
	"Marten",
	"Newt",
	"Quail",
];

function pickRandom(words: readonly string[]): string {
	return words[Math.floor(Math.random() * words.length)] ?? words[0] ?? "";
}

/**
 * This tab's collaborator identity. Each tab is its own person, so two windows side by side show each
 * other's cursors and selections; the identity lasts until the tab closes.
 */
function getTabUser(): { readonly id: string; readonly name: string; readonly image: undefined } {
	const stored = sessionStorage.getItem("canvas-user");
	if (stored !== null) {
		const parsed = JSON.parse(stored) as { id: string; name: string };
		return { ...parsed, image: undefined };
	}
	const user = {
		id: crypto.randomUUID(),
		name: `${pickRandom(ADJECTIVES)} ${pickRandom(ANIMALS)}`,
	};
	sessionStorage.setItem("canvas-user", JSON.stringify(user));
	return { ...user, image: undefined };
}

/** Starts the app against the local Fluid service: the start page, or the canvas in `?canvas=<key>`. */
export async function localStart(): Promise<void> {
	const canvasKey = new URLSearchParams(window.location.search).get("canvas");
	if (canvasKey === null || canvasKey.length === 0) {
		showCanvasPicker();
		return;
	}

	const user = getTabUser();
	// The app doesn't sign in; these stand in for the MSAL objects the shared components expect.
	const account = {
		homeAccountId: user.id,
		environment: "local",
		tenantId: "local",
		username: user.name,
		name: user.name,
		localAccountId: user.id,
	};
	const msalInstance = {
		loginRedirect: () => {},
		logout: () => {},
		getAllAccounts: () => [account],
		getActiveAccount: () => account,
	};

	try {
		// The server makes sure the Fluid service has the canvas, restoring it from its saved copy if needed.
		const entry = await getCanvas(canvasKey);
		const client = new AzureClient(getClientProps(user));
		await loadApp({
			client,
			containerId: entry.containerId,
			account,
			user,
			msalInstance: msalInstance as unknown as PublicClientApplication,
			canvas: { key: entry.key, name: entry.name },
		});
	} catch (error) {
		console.error("Couldn't open the canvas:", error);
		showErrorMessage(
			"Couldn't open this canvas",
			`Error details: ${error instanceof Error ? error.message : String(error)}`,
			"Make sure `pnpm dev` is running, or go back to the start page to pick another canvas."
		);
	}
}
