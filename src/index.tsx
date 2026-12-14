/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

// Import polyfills for iOS compatibility
import "./polyfills/crypto.js";
import "./polyfills/ios.js";
import "./index.css";
import { parseReasoningEffort, setCanvasConfig } from "./config.js";

const env = import.meta.env;
setCanvasConfig({
	fluidClient: "local",
	azureClientId: env.VITE_AZURE_CLIENT_ID,
	azureRedirectUri: env.VITE_AZURE_REDIRECT_URI,
	authority: env.VITE_AUTHORITY,
	azureTenantId: env.VITE_AZURE_TENANT_ID,
	azureOrderer: env.VITE_AZURE_ORDERER,
	azureFunctionTokenProviderUrl: env.VITE_AZURE_FUNCTION_TOKEN_PROVIDER_URL,
	openAiApiKey: env.VITE_OPENAI_API_KEY,
	openAiApiBaseUrl: env.VITE_OPENAI_API_BASE_URL,
	openAiBaseUrl: env.VITE_OPENAI_BASE_URL,
	openAiModel: env.VITE_OPENAI_MODEL,
	openAiAvailableModels: env.VITE_OPENAI_AVAILABLE_MODELS,
	azureOpenAiInstanceName: env.VITE_AZURE_OPENAI_API_INSTANCE_NAME,
	azureOpenAiDeploymentName: env.VITE_AZURE_OPENAI_API_DEPLOYMENT_NAME,
	azureOpenAiApiVersion: env.VITE_AZURE_OPENAI_API_VERSION,
	azureOpenAiManualToken: env.VITE_AZURE_OPENAI_MANUAL_TOKEN,
	openAiUseResponsesApi: env.VITE_OPENAI_USE_RESPONSES_API === "true",
	openAiReasoningEffort: parseReasoningEffort(env.VITE_OPENAI_REASONING_EFFORT),
});

// Enable mobile debugging in development
if (import.meta.env.DEV) {
	import("eruda").then((eruda) => eruda.default.init());
}

async function start() {
	// This app always uses the local Fluid service (Tinylicious) and the local canvas server.
	const { localStart } = await import("./start/localStart.js");
	await localStart();
}

start();
