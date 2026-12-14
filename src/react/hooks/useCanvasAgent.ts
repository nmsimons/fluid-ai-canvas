/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { TreeViewAlpha } from "@fluidframework/tree/alpha";
import type { SharedTreeChatModel, TreeAgent } from "@fluidframework/tree-agent/alpha";
import { App } from "../../schema/appSchema.js";
import { createChatModel, getDefaultModel } from "../../ai/chatModel.js";
import { createCanvasTreeAgent } from "../../ai/canvasTreeAgent.js";
import { AuthContext } from "../contexts/AuthContext.js";

/**
 * The canvas's AI agent, for a host that provides its own chat UI.
 *
 * The agent edits a private copy of the canvas. Once the copy has changes, the canvas shows it instead of
 * the shared canvas, and other people see the changes only after {@link CanvasAgent.keep} is called.
 * Edits the user makes on the canvas meanwhile also go to the copy.
 */
export interface CanvasAgent {
	/** True while the agent is working on a prompt. */
	readonly busy: boolean;
	/** True when the canvas is showing changes from the agent that have not been kept or discarded. */
	readonly hasPreview: boolean;
	/**
	 * Sends a prompt and resolves to the agent's reply. The agent remembers the conversation until the
	 * changes are kept or discarded.
	 * Rejects if the agent is busy, no model is available, or the model fails.
	 */
	send(prompt: string): Promise<string>;
	/** Applies the previewed changes to the shared canvas and starts a new conversation. */
	keep(): void;
	/** Throws the previewed changes away and starts a new conversation. */
	discard(): void;
}

interface AgentSession {
	readonly branch: TreeViewAlpha<typeof App>;
	readonly agent: TreeAgent;
	readonly stopRebasing: () => void;
	/** Whether the current prompt's last edit succeeded, or undefined if the prompt has made no edits. */
	readonly edits: { lastSucceeded: boolean | undefined };
}

function disposeSession(session: AgentSession): void {
	session.agent.dispose();
	session.branch.dispose();
}

/**
 * Runs the canvas's AI agent for a host-provided chat UI. See {@link CanvasAgent}.
 *
 * @param main - The shared canvas tree.
 * @param setRenderView - Switches the tree the canvas renders, between `main` and the agent's preview.
 */
export function useCanvasAgent(
	main: TreeViewAlpha<typeof App>,
	setRenderView: (view: TreeViewAlpha<typeof App>) => void
): CanvasAgent {
	const { msalInstance } = useContext(AuthContext);
	const [busy, setBusy] = useState(false);
	const [hasPreview, setHasPreview] = useState(false);
	const busyRef = useRef(false);
	const sessionRef = useRef<AgentSession | undefined>(undefined);
	const modelRef = useRef<Promise<SharedTreeChatModel> | undefined>(undefined);
	const setRenderViewRef = useRef(setRenderView);
	setRenderViewRef.current = setRenderView;

	// Sessions that have ended but whose preview the canvas may still be rendering.
	const endedSessionsRef = useRef<AgentSession[]>([]);

	const endSession = useCallback((): void => {
		const session = sessionRef.current;
		if (session === undefined) {
			return;
		}
		sessionRef.current = undefined;
		session.stopRebasing();
		// Switch the canvas back to the shared tree, and dispose the preview once it has re-rendered
		// (in the effect below): disposing it now would delete nodes the canvas is still showing.
		endedSessionsRef.current.push(session);
		setHasPreview(false);
		setRenderViewRef.current(main);
	}, [main]);

	// Runs after every render, so after the render that stopped showing an ended session's preview.
	useEffect(() => {
		const endedSessions = endedSessionsRef.current;
		endedSessionsRef.current = [];
		for (const session of endedSessions) {
			disposeSession(session);
		}
	});

	// When the canvas unmounts or its tree changes, dispose everything right away.
	useEffect(
		() => () => {
			const session = sessionRef.current;
			sessionRef.current = undefined;
			session?.stopRebasing();
			for (const ended of [...endedSessionsRef.current, ...(session ? [session] : [])]) {
				disposeSession(ended);
			}
			endedSessionsRef.current = [];
		},
		[main]
	);

	// A different signed-in user may reach a different model.
	useEffect(() => {
		modelRef.current = undefined;
	}, [msalInstance]);

	const startSession = useCallback(async (): Promise<AgentSession> => {
		modelRef.current ??= createChatModel(getDefaultModel(), msalInstance);
		let model: SharedTreeChatModel;
		try {
			model = await modelRef.current;
		} catch (error) {
			// Try again on the next prompt, in case the settings or sign-in were fixed.
			modelRef.current = undefined;
			throw error;
		}
		const branch = main.fork();
		const edits: AgentSession["edits"] = { lastSucceeded: undefined };
		// Keep the preview up to date with other people's changes. SharedTree forbids branch operations
		// inside a change event callback, so rebase right after the event instead.
		let rebasing = true;
		let rebaseQueued = false;
		const stopListening = main.events.on("changed", () => {
			if (rebaseQueued) {
				return;
			}
			rebaseQueued = true;
			queueMicrotask(() => {
				rebaseQueued = false;
				if (rebasing) {
					branch.rebaseOnto(main);
				}
			});
		});
		const session: AgentSession = {
			branch,
			edits,
			agent: createCanvasTreeAgent(model, branch, {
				onEditAttempted: (succeeded) => {
					edits.lastSucceeded = succeeded;
				},
			}),
			stopRebasing: () => {
				rebasing = false;
				stopListening();
			},
		};
		sessionRef.current = session;
		return session;
	}, [main, msalInstance]);

	const send = useCallback(
		async (prompt: string): Promise<string> => {
			if (busyRef.current) {
				throw new Error("The agent is still working on the previous prompt.");
			}
			busyRef.current = true;
			setBusy(true);
			try {
				const session = sessionRef.current ?? (await startSession());
				session.edits.lastSucceeded = undefined;
				const reply = await session.agent.message(prompt);
				// The agent applies a prompt's edits only when its last edit succeeded.
				if (session.edits.lastSucceeded === true && sessionRef.current === session) {
					setHasPreview(true);
					setRenderViewRef.current(session.branch);
				}
				return reply;
			} finally {
				busyRef.current = false;
				setBusy(false);
			}
		},
		[startSession]
	);

	const keep = useCallback((): void => {
		const session = sessionRef.current;
		if (session === undefined || busyRef.current) {
			return;
		}
		// Stop first: the merge fires main's change event, and the preview is disposed right after.
		session.stopRebasing();
		main.merge(session.branch, false);
		endSession();
	}, [main, endSession]);

	const discard = useCallback((): void => {
		if (!busyRef.current) {
			endSession();
		}
	}, [endSession]);

	return useMemo(
		() => ({ busy, hasPreview, send, keep, discard }),
		[busy, hasPreview, send, keep, discard]
	);
}
