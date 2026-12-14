/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

// The start page: open a saved canvas, create one, or import an exported file.

import React, { useEffect, useState, type JSX } from "react";
import { Button, Input, Spinner, Text } from "@fluentui/react-components";
import { AddRegular, ArrowUploadRegular, DocumentRegular } from "@fluentui/react-icons";
import {
	createCanvas,
	getCanvasUrl,
	importCanvas,
	listCanvases,
	type CanvasEntry,
	type CanvasExport,
} from "../../../claude/canvasApi.js";

type LoadState =
	| { readonly status: "loading" }
	| { readonly status: "loaded"; readonly canvases: readonly CanvasEntry[] }
	| { readonly status: "error"; readonly message: string };

/** Opens a canvas in this tab. */
export function openCanvas(key: string): void {
	window.location.assign(getCanvasUrl(key));
}

/** Asks for a .canvas.json file, imports it as a new canvas, and opens it. */
export function pickAndImportCanvas(onError: (message: string) => void): void {
	const input = document.createElement("input");
	input.type = "file";
	input.accept = ".json,application/json";
	input.onchange = async () => {
		const file = input.files?.[0];
		if (file === undefined) {
			return;
		}
		try {
			const parsed = JSON.parse(await file.text()) as Partial<CanvasExport>;
			const name = parsed.name ?? file.name.replace(/\.canvas\.json$|\.json$/i, "");
			const entry = await importCanvas(parsed, name);
			openCanvas(entry.key);
		} catch (error) {
			onError(error instanceof Error ? error.message : String(error));
		}
	};
	input.click();
}

const relativeTime = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

function formatUpdated(isoTime: string): string {
	const seconds = (Date.parse(isoTime) - Date.now()) / 1000;
	const steps: readonly [Intl.RelativeTimeFormatUnit, number][] = [
		["day", 86_400],
		["hour", 3_600],
		["minute", 60],
	];
	for (const [unit, size] of steps) {
		if (Math.abs(seconds) >= size) {
			return relativeTime.format(Math.round(seconds / size), unit);
		}
	}
	return "just now";
}

/** The start page. */
export function CanvasPicker(): JSX.Element {
	const [state, setState] = useState<LoadState>({ status: "loading" });
	const [name, setName] = useState("");
	const [error, setError] = useState<string | undefined>(undefined);
	const [creating, setCreating] = useState(false);

	useEffect(() => {
		listCanvases().then(
			(canvases) => setState({ status: "loaded", canvases }),
			(loadError: unknown) =>
				setState({
					status: "error",
					message: `Couldn't reach the canvas server (${String(loadError)}). Is \`pnpm dev\` running?`,
				})
		);
	}, []);

	const create = async (): Promise<void> => {
		setCreating(true);
		try {
			openCanvas((await createCanvas(name)).key);
		} catch (createError) {
			setError(createError instanceof Error ? createError.message : String(createError));
			setCreating(false);
		}
	};

	return (
		<div className="min-h-screen bg-gray-50">
			<div className="h-[48px] flex items-center bg-black text-white px-4">
				<Text weight="bold">Canvas + Claude</Text>
			</div>
			<div className="max-w-2xl mx-auto p-8 flex flex-col gap-6">
				<div className="flex flex-col gap-2">
					<Text size={600} weight="semibold">
						Canvases
					</Text>
					<Text className="text-gray-600">
						Collaborative whiteboards on your local Fluid service, with Claude as a
						collaborator.
					</Text>
				</div>

				<form
					className="flex flex-row gap-2"
					onSubmit={(event) => {
						event.preventDefault();
						void create();
					}}
				>
					<Input
						className="flex-1"
						value={name}
						onChange={(_event, data) => setName(data.value)}
						placeholder="Name a new canvas"
						maxLength={120}
					/>
					<Button
						appearance="primary"
						type="submit"
						icon={<AddRegular />}
						disabled={creating}
					>
						New canvas
					</Button>
					<Button
						icon={<ArrowUploadRegular />}
						onClick={() => pickAndImportCanvas(setError)}
					>
						Import
					</Button>
				</form>
				{error !== undefined && <Text className="text-red-700">{error}</Text>}

				{state.status === "loading" && <Spinner label="Loading canvases" />}
				{state.status === "error" && <Text className="text-red-700">{state.message}</Text>}
				{state.status === "loaded" &&
					(state.canvases.length === 0 ? (
						<Text className="text-gray-600">No canvases yet. Create one above.</Text>
					) : (
						<ul className="flex flex-col divide-y divide-gray-200 bg-white rounded-lg border border-gray-200">
							{state.canvases.map((canvas) => (
								<li key={canvas.key}>
									<a
										href={getCanvasUrl(canvas.key)}
										className="flex flex-row items-center gap-3 px-4 py-3 hover:bg-gray-50 no-underline text-inherit"
									>
										<DocumentRegular fontSize={20} className="text-gray-500" />
										<span className="flex-1 truncate">{canvas.name}</span>
										<span className="text-sm text-gray-500">
											{formatUpdated(canvas.updatedAt)}
										</span>
									</a>
								</li>
							))}
						</ul>
					))}
			</div>
		</div>
	);
}
