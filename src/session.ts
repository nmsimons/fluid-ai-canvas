/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { getPresence, IFluidContainer } from "fluid-framework";
import type { TreeViewAlpha } from "@fluidframework/tree/alpha";
import { App, appTreeConfiguration, Items } from "./schema/appSchema.js";
import { containerSchema } from "./schema/containerSchema.js";
import { createUndoRedoStacks, type undoRedo } from "./undo/undo.js";
import { createTypedSelectionManager } from "./presence/selection.js";
import { createUsersManager } from "./presence/users.js";
import type { UserInfo } from "./presence/Interfaces/UsersManager.js";
import { createDragManager } from "./presence/drag.js";
import { createResizeManager } from "./presence/resize.js";
import { createInkPresenceManager } from "./presence/ink.js";
import { createCursorManager } from "./presence/cursor.js";
import { createConnectionDragManager } from "./presence/connectionDrag.js";

/**
 * Everything the canvas UI needs for one loaded container: the app tree, the presence
 * managers, and the undo/redo stacks.
 */
export interface CanvasSession {
	readonly container: IFluidContainer<typeof containerSchema>;
	readonly tree: TreeViewAlpha<typeof App>;
	readonly itemSelection: ReturnType<typeof createTypedSelectionManager>;
	readonly tableSelection: ReturnType<typeof createTypedSelectionManager>;
	readonly users: ReturnType<typeof createUsersManager>;
	readonly drag: ReturnType<typeof createDragManager>;
	readonly resize: ReturnType<typeof createResizeManager>;
	readonly ink: ReturnType<typeof createInkPresenceManager>;
	readonly cursor: ReturnType<typeof createCursorManager>;
	readonly connectionDrag: ReturnType<typeof createConnectionDragManager>;
	readonly undoRedo: undoRedo;
}

/**
 * Initializes the app tree (for a new container) and creates the presence managers.
 *
 * @param container - A loaded or newly created container that uses {@link containerSchema}.
 * @param user - The current user, shared with other clients through presence.
 */
export function createCanvasSession(
	container: IFluidContainer<typeof containerSchema>,
	user: UserInfo
): CanvasSession {
	const appTree = container.initialObjects.appData.viewWith(appTreeConfiguration);
	if (appTree.compatibility.canInitialize) {
		// Recursive types do not support implicit construction, so construct the Items array explicitly.
		appTree.initialize(new App({ items: new Items([]), comments: [], inks: [] }));
	}

	const workspace = getPresence(container).states.getWorkspace("workspace:main", {});

	return {
		container,
		tree: appTree as unknown as TreeViewAlpha<typeof App>,
		itemSelection: createTypedSelectionManager({ name: "selection:item", workspace }),
		tableSelection: createTypedSelectionManager({ name: "selection:table", workspace }),
		users: createUsersManager({ name: "users:main", workspace, me: user }),
		drag: createDragManager({ name: "drag:main", workspace }),
		resize: createResizeManager({ name: "resize:main", workspace }),
		ink: createInkPresenceManager({ name: "ink:stroke", workspace }),
		cursor: createCursorManager({ name: "cursor:main", workspace }),
		connectionDrag: createConnectionDragManager({ name: "connection:drag", workspace }),
		undoRedo: createUndoRedoStacks(appTree.events),
	};
}
