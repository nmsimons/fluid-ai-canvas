/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

/** The reasoning effort values that OpenAI reasoning models accept. */
export const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh"] as const;

/** One of {@link REASONING_EFFORTS}. */
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/**
 * Reads a reasoning effort from a setting's text, such as an environment variable.
 *
 * @param value - The setting's text. Blank or missing means the model's default.
 * @returns The effort, or undefined for the model's default.
 * @throws If the text isn't one of {@link REASONING_EFFORTS}.
 */
export function parseReasoningEffort(value: string | undefined): ReasoningEffort | undefined {
	const trimmed = value?.trim() ?? "";
	if (trimmed === "") {
		return undefined;
	}
	const effort = REASONING_EFFORTS.find((candidate) => candidate === trimmed);
	if (effort === undefined) {
		throw new Error(
			`Unknown reasoning effort "${trimmed}". Use one of: ${REASONING_EFFORTS.join(", ")}.`
		);
	}
	return effort;
}

/**
 * Runtime settings for the canvas app.
 *
 * The standalone Vite app fills these from `import.meta.env` at startup (see `index.tsx`).
 * Hosts that embed the canvas pass them to `CanvasExperience` instead, so the canvas code
 * does not depend on Vite-specific environment variables.
 */
export interface CanvasConfig {
	/** "local" uses a local Fluid service (tinylicious) at http://localhost:7070; "azure" uses Azure Fluid Relay. */
	readonly fluidClient?: "local" | "azure";
	/** Local Fluid service endpoint. Defaults to http://localhost:7070. */
	readonly localFluidEndpoint?: string;

	// Azure Fluid Relay and sign-in (standalone "azure" mode only).
	readonly azureClientId?: string;
	readonly azureRedirectUri?: string;
	readonly authority?: string;
	readonly azureTenantId?: string;
	readonly azureOrderer?: string;
	readonly azureFunctionTokenProviderUrl?: string;

	// AI features (optional). See `createChatModel` in src/ai/chatModel.ts for the order they are tried in.
	/**
	 * API key for an OpenAI-compatible endpoint. Takes precedence over the other AI settings.
	 * The key is visible to anyone who can load the page, so use it only for local demos.
	 */
	readonly openAiApiKey?: string;
	/** Base URL for {@link CanvasConfig.openAiApiKey} requests, such as `https://api.openai.com/v1` (the default). */
	readonly openAiApiBaseUrl?: string;
	/** The middle-tier service. Requests go to `<openAiBaseUrl>/api/v1` with a ZUMO token from the signed-in user. */
	readonly openAiBaseUrl?: string;
	readonly openAiModel?: string;
	/** Comma-separated list of model names to offer in the AI pane. */
	readonly openAiAvailableModels?: string;
	readonly azureOpenAiInstanceName?: string;
	readonly azureOpenAiDeploymentName?: string;
	readonly azureOpenAiApiVersion?: string;
	readonly azureOpenAiManualToken?: string;
	/**
	 * Calls the model through the Responses API instead of Chat Completions, for the API key and
	 * Azure OpenAI token settings. Some reasoning models, such as gpt-6-astra, accept tools only there.
	 * With Azure OpenAI, requests go to the resource's v1 API, which ignores `azureOpenAiApiVersion`.
	 */
	readonly openAiUseResponsesApi?: boolean;
	/**
	 * How much the model reasons before it answers, for reasoning models. Leave it out to use the model's
	 * default, which is "none" for some models, such as gpt-5.4. Models that don't reason reject it.
	 */
	readonly openAiReasoningEffort?: ReasoningEffort;
	/**
	 * For hosts that enforce Trusted Types (`require-trusted-types-for 'script'`): the name of a policy the
	 * host's CSP allows. The AI agent compiles the model's code through this policy. Without it, the agent
	 * uses the Function constructor, which such hosts block.
	 */
	readonly trustedTypesPolicyName?: string;
}

let currentConfig: CanvasConfig = {};

/** Replaces the active configuration. Call this before the canvas loads. */
export function setCanvasConfig(config: CanvasConfig): void {
	currentConfig = { ...config };
}

/** Returns the active configuration. */
export function getCanvasConfig(): CanvasConfig {
	return currentConfig;
}

/** True when the canvas connects to a local Fluid service rather than Azure Fluid Relay. */
export function isLocalFluidClient(): boolean {
	return currentConfig.fluidClient === undefined || currentConfig.fluidClient === "local";
}
