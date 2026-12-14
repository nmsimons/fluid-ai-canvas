/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { PublicClientApplication } from "@azure/msal-browser";
import type { SharedTreeChatModel } from "@fluidframework/tree-agent/alpha";
import { createLangchainChatModel } from "@fluidframework/tree-agent-langchain/alpha";
import { AzureChatOpenAI, ChatOpenAI } from "@langchain/openai";
import { getCanvasConfig, type CanvasConfig, type ReasoningEffort } from "../config.js";
import { getZumoAuthToken } from "../utils/zumoAuth.js";

/** The model used when the configuration names none. */
const FALLBACK_MODEL = "gpt-4o";

/** The model names the configuration offers, in order. */
export function getAvailableModels(): string[] {
	return (getCanvasConfig().openAiAvailableModels ?? "")
		.split(",")
		.map((model) => model.trim())
		.filter((model) => model.length > 0);
}

/** The model to use when the user has not picked one. */
export function getDefaultModel(): string {
	return getCanvasConfig().openAiModel ?? getAvailableModels()[0] ?? FALLBACK_MODEL;
}

/** Whether the configuration has settings for at least one way of reaching a model. */
export function isChatModelConfigured(): boolean {
	const config = getCanvasConfig();
	return (
		config.openAiApiKey !== undefined ||
		config.openAiBaseUrl !== undefined ||
		(config.azureOpenAiInstanceName !== undefined &&
			config.azureOpenAiDeploymentName !== undefined &&
			config.azureOpenAiApiVersion !== undefined)
	);
}

/**
 * Creates the chat model that drives the canvas agent, from the active {@link getCanvasConfig | configuration}.
 *
 * It tries, in order:
 * 1. An OpenAI-compatible endpoint with an API key (`openAiApiKey`, optional `openAiApiBaseUrl`).
 * 2. The middle-tier service at `openAiBaseUrl`, authenticated with a ZUMO token from the signed-in user.
 * 3. Azure OpenAI, authenticated with `azureOpenAiManualToken` or else a ZUMO token from the signed-in user.
 *
 * @param modelName - The model (or deployment) to use.
 * @param msalInstance - The signed-in user's MSAL instance, or null when nobody is signed in with MSAL.
 * @throws If no route is configured, or every configured route fails.
 */
export async function createChatModel(
	modelName: string,
	msalInstance: PublicClientApplication | null
): Promise<SharedTreeChatModel> {
	const config = getCanvasConfig();
	const failures: string[] = [];

	if (config.openAiApiKey !== undefined) {
		console.log(`Using an OpenAI-compatible endpoint with an API key (${modelName})`);
		return createLangchainChatModel(
			new ChatOpenAI({
				...getReasoningOptions(config),
				apiKey: config.openAiApiKey,
				model: modelName,
				useResponsesApi: config.openAiUseResponsesApi,
				configuration:
					config.openAiApiBaseUrl === undefined
						? undefined
						: { baseURL: config.openAiApiBaseUrl },
			})
		);
	}

	if (config.openAiBaseUrl !== undefined) {
		try {
			return await createMiddleTierChatModel(config.openAiBaseUrl, modelName, msalInstance);
		} catch (error) {
			console.error("Failed to set up OpenAI agent with middle-tier endpoint:", error);
			failures.push(`middle tier: ${getErrorMessage(error)}`);
		}
	}

	const {
		azureOpenAiInstanceName: instanceName,
		azureOpenAiDeploymentName: deploymentName,
		azureOpenAiApiVersion: apiVersion,
	} = config;
	if (instanceName === undefined || deploymentName === undefined || apiVersion === undefined) {
		failures.push(
			"Azure OpenAI: set azureOpenAiInstanceName, azureOpenAiDeploymentName and azureOpenAiApiVersion"
		);
		throw new Error(`No AI model is available (${failures.join("; ")}).`);
	}

	if (config.azureOpenAiManualToken !== undefined) {
		console.log("Using manual token for Azure OpenAI authentication");
		const manualToken = config.azureOpenAiManualToken;
		if (config.openAiUseResponsesApi === true) {
			// AzureChatOpenAI sends Responses API calls to a per-deployment path that Azure doesn't serve.
			// Azure's v1 API serves the Responses API, takes the Entra token as a bearer token, and names
			// the deployment as the model.
			return createLangchainChatModel(
				new ChatOpenAI({
					...getReasoningOptions(config),
					apiKey: manualToken,
					model: deploymentName,
					useResponsesApi: true,
					configuration: {
						baseURL: `https://${instanceName}.openai.azure.com/openai/v1`,
					},
				})
			);
		}
		return createLangchainChatModel(
			new AzureChatOpenAI({
				...getReasoningOptions(config),
				azureADTokenProvider: async () => manualToken,
				model: modelName,
				azureOpenAIApiInstanceName: instanceName,
				azureOpenAIApiDeploymentName: deploymentName,
				azureOpenAIApiVersion: apiVersion,
			})
		);
	}

	if (msalInstance === null) {
		failures.push("Azure OpenAI: no azureOpenAiManualToken, and nobody is signed in");
		throw new Error(`No AI model is available (${failures.join("; ")}).`);
	}
	console.log("Attempting standard Azure authentication...");
	const zumoToken = await getZumoAuthToken(msalInstance);
	return createLangchainChatModel(
		new AzureChatOpenAI({
			...getReasoningOptions(config),
			azureADTokenProvider: async () => zumoToken,
			model: modelName,
			azureOpenAIApiInstanceName: instanceName,
			azureOpenAIApiDeploymentName: deploymentName,
			azureOpenAIApiVersion: apiVersion,
			azureOpenAIBasePath:
				config.openAiBaseUrl === undefined ? undefined : `${config.openAiBaseUrl}/api/v1`,
		})
	);
}

/**
 * Creates a model that calls the middle-tier service's OpenAI-compatible API, adding a ZUMO token
 * to each request and refreshing it once when the service rejects it.
 */
async function createMiddleTierChatModel(
	baseUrl: string,
	modelName: string,
	msalInstance: PublicClientApplication | null
): Promise<SharedTreeChatModel> {
	if (msalInstance === null) {
		throw new Error("The middle tier needs a user signed in with MSAL");
	}
	const config = getCanvasConfig();
	const endpoint = `${baseUrl}/api/v1`;
	console.log(`Using OpenAI at ${endpoint}`);

	// Cache the ZUMO token so the agent can run long-lived, and refresh it when it expires.
	let cachedZumoToken = await getZumoAuthToken(msalInstance);
	let refreshInProgress: Promise<string> | undefined;
	const refreshZumoToken = async (): Promise<string> => {
		refreshInProgress ??= getZumoAuthToken(msalInstance).finally(() => {
			refreshInProgress = undefined;
		});
		cachedZumoToken = await refreshInProgress;
		return cachedZumoToken;
	};

	const fetchWithZumoToken = async (
		input: RequestInfo | URL,
		init?: RequestInit
	): Promise<Response> => {
		const url =
			typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		if (!url.startsWith(endpoint)) {
			return fetch(input, init);
		}
		const send = (token: string): Promise<Response> => {
			const headers = new Headers(init?.headers);
			headers.set("X-ZUMO-AUTH", token);
			return fetch(input, { ...init, headers });
		};
		const response = await send(cachedZumoToken);
		if (response.status !== 401 && response.status !== 403) {
			return response;
		}
		try {
			return await send(await refreshZumoToken());
		} catch (error) {
			console.error("Failed to refresh ZUMO token:", error);
			return response;
		}
	};

	const model = createLangchainChatModel(
		new ChatOpenAI({
			...getReasoningOptions(config),
			configuration: { baseURL: endpoint, fetch: fetchWithZumoToken },
			apiKey: "not-used-due-to-custom-fetch-providing-auth",
			model: modelName,
		})
	);
	console.log("AI agent successfully created with middle-tier OpenAI endpoint");
	return model;
}

/**
 * The model option for the configured reasoning effort, or nothing to leave the model's default.
 */
function getReasoningOptions(config: CanvasConfig): { reasoning?: { effort: ReasoningEffort } } {
	const effort = config.openAiReasoningEffort;
	return effort === undefined ? {} : { reasoning: { effort } };
}

function getErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
