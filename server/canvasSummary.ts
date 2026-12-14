/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

// Compact views of a canvas for Claude. tree-agent's own view of the tree stores text one character per node,
// with each character's formatting, and every ink point; on a busy canvas that runs to hundreds of thousands of
// characters, more than a tool result can carry. These views show text as plain strings, summarize ink strokes,
// and describe an edit by what it changed.

import { NodeKind, Tree, TreeNode } from "@fluidframework/tree";
import type { TreeViewAlpha } from "@fluidframework/tree/alpha";
import type { App } from "../src/schema/appSchema.js";

/** The most characters a canvas view returns before it falls back to an outline. */
const MAX_VIEW_CHARACTERS = 60_000;
/** The most items an edit summary lists in each of its sections. */
const MAX_LISTED_CHANGES = 25;

type Compact =
	null | boolean | number | string | readonly Compact[] | { readonly [key: string]: Compact };

/** A text node (plain or formatted) exposes its whole text through fullString(). */
function isTextNode(node: TreeNode): node is TreeNode & { fullString(): string } {
	return typeof (node as { fullString?: unknown }).fullString === "function";
}

/** "fc1db2e8-....App" becomes "App". */
function getTypeName(node: TreeNode): string {
	const identifier = Tree.schema(node).identifier;
	return identifier.slice(identifier.lastIndexOf(".") + 1);
}

/** Converts a tree value to plain JSON, with text as strings and ink point lists as counts. */
function toCompact(value: unknown): Compact {
	if (value === null || value === undefined) {
		return null;
	}
	if (typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
		return value;
	}
	if (!(value instanceof TreeNode)) {
		// Fluid handles and anything else that isn't data Claude can use.
		return "[not shown]";
	}
	if (isTextNode(value)) {
		return value.fullString();
	}
	const schema = Tree.schema(value);
	if (schema.kind === NodeKind.Array) {
		return [...(value as unknown as Iterable<unknown>)].map(toCompact);
	}
	if (schema.kind === NodeKind.Map) {
		const entries = (value as unknown as { entries(): Iterable<[string, unknown]> }).entries();
		return Object.fromEntries([...entries].map(([key, entry]) => [key, toCompact(entry)]));
	}
	const typeName = getTypeName(value);
	const fields: Record<string, Compact> = { _type: typeName };
	for (const [key, field] of Object.entries(value)) {
		// An ink stroke's points can number in the thousands; its bbox says where it is.
		if (typeName === "InkStroke" && (key === "points" || key === "simplified")) {
			const points = field as { length?: number } | undefined;
			fields[`${key}Count`] = points?.length ?? 0;
			continue;
		}
		fields[key] = toCompact(field);
	}
	return fields;
}

interface ItemOutline {
	readonly id: string;
	readonly type: string;
	readonly x: number;
	readonly y: number;
	readonly text?: string;
}

/** One line's worth about an item: its id, content type, position and the start of its text. */
function getItemOutline(item: App["items"][number]): ItemOutline {
	const content = toCompact(item.content);
	const type =
		typeof content === "object" && content !== null && "_type" in content
			? String(content._type)
			: "Unknown";
	const text =
		typeof content === "object" && content !== null && "textContent" in content
			? content.textContent
			: undefined;
	return {
		id: item.id,
		type,
		x: Math.round(item.x),
		y: Math.round(item.y),
		...(typeof text === "string" && text.length > 0
			? { text: text.length > 80 ? `${text.slice(0, 77)}...` : text }
			: {}),
	};
}

const VIEW_NOTE =
	"Compact view: Note and TextBlock text is shown as a plain string in textContent (change it with content.text = ... or content.setText(...)); ink strokes show point counts and a bbox instead of their points.";

/**
 * Returns the canvas as compact JSON. With item ids, returns only those items. If the whole canvas is too large,
 * returns an outline of every item instead and says how to get the details.
 */
export function readCompactCanvas(
	view: TreeViewAlpha<typeof App>,
	itemIds?: readonly string[]
): string {
	const root = view.root;
	if (itemIds !== undefined && itemIds.length > 0) {
		const wanted = new Set(itemIds);
		const items = [...root.items]
			.map((item, index) => ({ index, item }))
			.filter(({ item }) => wanted.has(item.id))
			.map(({ index, item }) => ({ index, ...(toCompact(item) as object) }));
		const missing = itemIds.filter(
			(id) => !items.some((item) => "id" in item && item.id === id)
		);
		return `${VIEW_NOTE}\nItems (index is the position in context.root.items):\n${JSON.stringify(items, undefined, 1)}${
			missing.length > 0 ? `\nNot found at the top level: ${missing.join(", ")}` : ""
		}`;
	}

	const full = JSON.stringify(toCompact(root), undefined, 1);
	if (full.length <= MAX_VIEW_CHARACTERS) {
		return `${VIEW_NOTE}\nThe current state of context.root:\n${full}`;
	}
	const outline = [...root.items].map((item, index) => ({ index, ...getItemOutline(item) }));
	return `${VIEW_NOTE}
The whole canvas is too large to show (${full.length.toLocaleString("en-US")} characters), so this is an outline of its ${outline.length} top-level items, with ${root.inks.length} ink strokes and ${root.comments.length} canvas comments not shown. Call read_canvas with itemIds to see items in full.
${JSON.stringify(outline, undefined, 1)}`;
}

/** What an edit is compared against: each top-level item's compact JSON, and the counts of the rest. */
export interface CanvasSnapshot {
	readonly items: ReadonlyMap<string, string>;
	readonly inkCount: number;
	readonly commentCount: number;
}

/** Records the canvas's state before an edit, for {@link describeEdit}. */
export function takeSnapshot(view: TreeViewAlpha<typeof App>): CanvasSnapshot {
	const root = view.root;
	return {
		items: new Map([...root.items].map((item) => [item.id, JSON.stringify(toCompact(item))])),
		inkCount: root.inks.length,
		commentCount: root.comments.length,
	};
}

/** Describes what changed since the snapshot: items added, removed and changed, and ink and comment counts. */
export function describeEdit(view: TreeViewAlpha<typeof App>, before: CanvasSnapshot): string {
	const root = view.root;
	const added: ItemOutline[] = [];
	const changed: ItemOutline[] = [];
	const present = new Set<string>();
	for (const item of root.items) {
		present.add(item.id);
		const previous = before.items.get(item.id);
		if (previous === undefined) {
			added.push(getItemOutline(item));
		} else if (previous !== JSON.stringify(toCompact(item))) {
			changed.push(getItemOutline(item));
		}
	}
	const removed = [...before.items.keys()].filter((id) => !present.has(id));

	const lines: string[] = [];
	const list = (label: string, entries: readonly unknown[]): void => {
		if (entries.length === 0) {
			return;
		}
		const shown = entries.slice(0, MAX_LISTED_CHANGES);
		const more = entries.length - shown.length;
		lines.push(
			`${label} (${entries.length}):${more > 0 ? ` first ${shown.length} shown` : ""}`
		);
		for (const entry of shown) {
			lines.push(`  ${JSON.stringify(entry)}`);
		}
	};
	list("Added items", added);
	list("Changed items", changed);
	list("Removed item ids", removed);
	if (root.inks.length !== before.inkCount) {
		lines.push(`Ink strokes: ${before.inkCount} -> ${root.inks.length}`);
	}
	if (root.comments.length !== before.commentCount) {
		lines.push(`Canvas comments: ${before.commentCount} -> ${root.comments.length}`);
	}
	if (lines.length === 0) {
		lines.push("Nothing on the canvas changed.");
	}
	lines.push(
		`The canvas now has ${root.items.length} top-level items and ${root.inks.length} ink strokes.`
	);
	return lines.join("\n");
}
