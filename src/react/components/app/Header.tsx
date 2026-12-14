/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import React, { JSX, useEffect, useState } from "react";
import {
	Button,
	Input,
	Menu,
	MenuDivider,
	MenuGroupHeader,
	MenuItem,
	MenuList,
	MenuPopover,
	MenuTrigger,
	Text,
	ToolbarDivider,
} from "@fluentui/react-components";
import {
	AddRegular,
	ArrowDownloadRegular,
	ArrowUploadRegular,
	ChevronDownRegular,
	DocumentRegular,
	GridRegular,
} from "@fluentui/react-icons";
import { UserCorner } from "./UserCorner.js";
import {
	createCanvas,
	downloadCanvas,
	listCanvases,
	renameCanvas,
	type CanvasEntry,
} from "../../../claude/canvasApi.js";
import { openCanvas, pickAndImportCanvas } from "./CanvasPicker.js";

/** The open canvas, as the header shows it. */
export interface HeaderCanvas {
	readonly key: string;
	readonly name: string;
}

/**
 * Header component displaying the canvas name and menu, save status, connection status, and user info.
 */
export function Header(props: {
	saved: boolean;
	connectionState: string;
	canvas?: HeaderCanvas;
}): JSX.Element {
	const { saved, connectionState, canvas } = props;

	return (
		<div className="h-[48px] flex shrink-0 flex-row items-center justify-between bg-black text-base text-white z-[9999] w-full text-nowrap">
			<div className="flex items-center gap-2 ml-2 min-w-0">
				<a href="/" className="text-white no-underline mr-2">
					<Text weight="bold">Canvas + Claude</Text>
				</a>
				{canvas !== undefined && (
					<>
						<HeaderDivider />
						<CanvasName canvas={canvas} />
						<CanvasMenu canvas={canvas} />
					</>
				)}
			</div>
			<div className="flex flex-row items-center m-2">
				<SaveStatus saved={saved} />
				<HeaderDivider />
				<ConnectionStatus connectionState={connectionState} />
				<HeaderDivider />
				<UserCorner />
			</div>
		</div>
	);
}

/** The canvas's name; click it to rename the canvas. */
function CanvasName(props: { readonly canvas: HeaderCanvas }): JSX.Element {
	const [name, setName] = useState(props.canvas.name);
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState(name);

	useEffect(() => {
		document.title = `${name} · Canvas + Claude`;
	}, [name]);

	const commit = async (): Promise<void> => {
		setEditing(false);
		if (draft.trim() !== name) {
			setName((await renameCanvas(props.canvas.key, draft)).name);
		}
	};

	if (editing) {
		return (
			<Input
				size="small"
				autoFocus
				value={draft}
				maxLength={120}
				onChange={(_event, data) => setDraft(data.value)}
				onBlur={() => void commit()}
				onKeyDown={(event) => {
					if (event.key === "Enter") {
						void commit();
					} else if (event.key === "Escape") {
						setDraft(name);
						setEditing(false);
					}
				}}
			/>
		);
	}
	return (
		<button
			type="button"
			title="Rename"
			className="truncate max-w-[24rem] px-1 rounded hover:bg-gray-800 text-white bg-transparent border-0 cursor-text"
			onClick={() => {
				setDraft(name);
				setEditing(true);
			}}
		>
			<Text>{name}</Text>
		</button>
	);
}

/** Switch, create, import and export canvases. */
function CanvasMenu(props: { readonly canvas: HeaderCanvas }): JSX.Element {
	const [canvases, setCanvases] = useState<readonly CanvasEntry[]>([]);
	const reportError = (message: string): void => window.alert(message);

	return (
		<Menu
			onOpenChange={(_event, data) => {
				if (data.open) {
					listCanvases().then(setCanvases, () => setCanvases([]));
				}
			}}
		>
			<MenuTrigger disableButtonEnhancement>
				<Button
					appearance="transparent"
					size="small"
					className="!text-white"
					icon={<ChevronDownRegular />}
					iconPosition="after"
				>
					Canvases
				</Button>
			</MenuTrigger>
			<MenuPopover>
				<MenuList>
					<MenuItem
						icon={<AddRegular />}
						onClick={() =>
							createCanvas("").then(
								(entry) => openCanvas(entry.key),
								(error: unknown) => reportError(String(error))
							)
						}
					>
						New canvas
					</MenuItem>
					<MenuItem
						icon={<ArrowUploadRegular />}
						onClick={() => pickAndImportCanvas(reportError)}
					>
						Import…
					</MenuItem>
					<MenuItem
						icon={<ArrowDownloadRegular />}
						onClick={() => downloadCanvas(props.canvas.key)}
					>
						Export this canvas
					</MenuItem>
					<MenuDivider />
					<MenuGroupHeader>Open</MenuGroupHeader>
					{canvases
						.filter((entry) => entry.key !== props.canvas.key)
						.slice(0, 12)
						.map((entry) => (
							<MenuItem
								key={entry.key}
								icon={<DocumentRegular />}
								onClick={() => openCanvas(entry.key)}
							>
								{entry.name}
							</MenuItem>
						))}
					<MenuItem icon={<GridRegular />} onClick={() => window.location.assign("/")}>
						All canvases…
					</MenuItem>
				</MenuList>
			</MenuPopover>
		</Menu>
	);
}

/**
 * Displays whether the document is saved or not.
 */
export function SaveStatus(props: { saved: boolean }): JSX.Element {
	const { saved } = props;
	return (
		<div className="flex items-center">
			<Text>{saved ? "" : "not"}&nbsp;saved</Text>
		</div>
	);
}

/**
 * Displays the current connection state.
 */
export function ConnectionStatus(props: { connectionState: string }): JSX.Element {
	const { connectionState } = props;
	return (
		<div className="flex items-center">
			<Text>{connectionState}</Text>
		</div>
	);
}

/**
 * A visual divider for the header toolbar.
 */
export const HeaderDivider = (): JSX.Element => {
	return <ToolbarDivider />;
};
