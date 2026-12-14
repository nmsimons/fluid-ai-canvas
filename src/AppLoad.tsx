import { AzureClient } from "@fluidframework/azure-client";
import React, { Suspense, lazy } from "react";
import { createRoot, type Root } from "react-dom/client";
import { containerSchema } from "./schema/containerSchema.js";
import { loadFluidData } from "./infra/fluid.js";
import { IFluidContainer } from "fluid-framework";
import { FluentProvider } from "@fluentui/react-components";
import { webLightTheme } from "@fluentui/react-components";
import { AuthContext } from "./react/contexts/AuthContext.js";
import { showErrorMessage } from "./start/ErrorMessage.js";
import { UserInfo } from "./presence/Interfaces/UsersManager.js";
import { AccountInfo, PublicClientApplication } from "@azure/msal-browser";
import { createCanvasSession } from "./session.js";
import type { HeaderCanvas } from "./react/components/app/Header.js";

// Lazy load the main React app to reduce initial bundle size
const ReactApp = lazy(() =>
	import("./react/components/app/App.js").then((module) => ({
		default: module.ReactApp,
	}))
);

const CanvasPicker = lazy(() =>
	import("./react/components/app/CanvasPicker.js").then((module) => ({
		default: module.CanvasPicker,
	}))
);

/** Shows the start page, which lists the canvases. */
export function showCanvasPicker(): void {
	getReactRoot().render(
		<FluentProvider theme={webLightTheme}>
			<Suspense fallback={<AppLoadingSpinner />}>
				<CanvasPicker />
			</Suspense>
		</FluentProvider>
	);
}

// Loading component - blank initially, then shows message after 5 seconds
const AppLoadingSpinner = () => {
	const [showMessage, setShowMessage] = React.useState(false);

	React.useEffect(() => {
		const timer = setTimeout(() => {
			setShowMessage(true);
		}, 5000); // Show message after 5 seconds

		return () => clearTimeout(timer);
	}, []);

	return (
		<div className="h-screen bg-white">
			{showMessage && (
				<div className="flex items-center justify-center h-full">
					<p className="text-lg text-gray-600">Working on it...</p>
				</div>
			)}
		</div>
	);
};

let reactRoot: Root | null = null;

function getReactRoot(): Root {
	const host = document.getElementById("root");
	if (!host) {
		throw new Error("Root element '#root' not found");
	}
	if (!reactRoot) {
		reactRoot = createRoot(host);
	}
	return reactRoot;
}

export async function loadApp(props: {
	client: AzureClient;
	containerId: string;
	account: AccountInfo;
	user?: UserInfo;
	msalInstance: PublicClientApplication;
	canvas?: HeaderCanvas;
}): Promise<IFluidContainer> {
	const { client, containerId, account, user, msalInstance, canvas } = props;

	try {
		// Initialize Fluid Container
		const { container } = await loadFluidData(containerId, containerSchema, client);

		// Create the current UserInfo object
		const userInfo: UserInfo = user || {
			name: account.name ?? account.username, // Use the name or username from the account
			id: account.homeAccountId, // Use the homeAccountId as the unique user ID
		};

		const session = createCanvasSession(container, userInfo);

		// Render the app - note we attach new containers after render so
		// the app renders instantly on create new flow. The app will be
		// interactive immediately.
		getReactRoot().render(
			<FluentProvider theme={webLightTheme}>
				<AuthContext.Provider value={{ msalInstance }}>
					<Suspense fallback={<AppLoadingSpinner />}>
						<ReactApp {...session} canvas={canvas} />
					</Suspense>
				</AuthContext.Provider>
			</FluentProvider>
		);

		return container;
	} catch (error) {
		console.error("Error loading Fluid Framework application:", error);
		const errorMessage = error instanceof Error ? error.message : "Unknown error occurred";
		showErrorMessage(
			"Failed to load Fluid Framework application",
			"Error details: " + errorMessage,
			"This could be due to network connectivity issues or service unavailability."
		);
		throw error; // Re-throw to allow calling code to handle appropriately
	}
}
