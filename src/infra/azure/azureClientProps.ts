/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type {
	AzureRemoteConnectionConfig,
	AzureClientProps,
	AzureLocalConnectionConfig,
	ITelemetryBaseLogger,
} from "@fluidframework/azure-client";
import { InsecureTokenProvider, type IInsecureUser } from "./azureTokenProvider.js";
import {
	AzureFunctionTokenProvider,
	azureUser,
	user as generatedUser,
} from "./azureTokenProvider.js";
import { getCanvasConfig, isLocalFluidClient } from "../../config.js";

/**
 * Builds the AzureClient props from the active {@link getCanvasConfig | canvas configuration}.
 *
 * @param user - The user for Azure Fluid Relay tokens. Defaults to {@link azureUser}.
 * @param logger - Optional telemetry logger.
 * @param localTokenUser - The user in local-service tokens. Defaults to a generated user.
 */
export function getClientProps(
	user?: typeof azureUser,
	logger?: ITelemetryBaseLogger,
	localTokenUser: IInsecureUser = generatedUser
): AzureClientProps {
	const config = getCanvasConfig();

	if (isLocalFluidClient()) {
		console.warn(`Configured to use local tinylicious.`);
		const localConnectionConfig: AzureLocalConnectionConfig = {
			type: "local",
			tokenProvider: new InsecureTokenProvider("VALUE_NOT_USED", localTokenUser),
			endpoint: config.localFluidEndpoint ?? "http://localhost:7070",
		};
		return { connection: localConnectionConfig, logger };
	}

	const remoteConnectionConfig: AzureRemoteConnectionConfig = {
		type: "remote",
		tenantId: config.azureTenantId!,
		tokenProvider: new AzureFunctionTokenProvider(
			config.azureFunctionTokenProviderUrl!,
			user ?? azureUser
		),
		endpoint: config.azureOrderer!,
	};
	return { connection: remoteConnectionConfig, logger };
}
