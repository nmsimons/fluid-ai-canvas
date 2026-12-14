/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

// Chat with Claude about the open canvas. Each message runs a Claude Code turn on the canvas server with your
// own Claude login; Claude edits the canvas through the server's MCP tools, so everyone sees the edits live.

import React, { memo, useCallback, useEffect, useRef, useState, type JSX } from "react";
import ReactMarkdown from "react-markdown";
import { Button, Select, Spinner, Text, Textarea, Tooltip } from "@fluentui/react-components";
import {
	AddRegular,
	ArrowUndoRegular,
	CheckmarkCircle16Regular,
	DismissFilled,
	ErrorCircle16Regular,
	SendRegular,
	StopRegular,
} from "@fluentui/react-icons";
import {
	getClaudeEditCount,
	sendChatMessage,
	undoClaudeEdits,
	type ChatEffort,
	type ChatModel,
} from "../../../claude/canvasApi.js";

type ToolStatus = "running" | "succeeded" | "failed";
type MessagePart =
	| { readonly kind: "text"; readonly text: string }
	| {
			readonly kind: "tool";
			readonly id: string;
			readonly name: string;
			readonly status: ToolStatus;
	  };

interface ChatMessage {
	readonly id: number;
	readonly role: "user" | "assistant";
	readonly parts: readonly MessagePart[];
	readonly error?: string;
}

interface Conversation {
	readonly messages: readonly ChatMessage[];
	readonly sessionId?: string;
}

type TurnStatus = "idle" | "running";

const MODEL_OPTIONS: readonly { readonly value: ChatModel; readonly label: string }[] = [
	{ value: "opus", label: "Opus" },
	{ value: "sonnet", label: "Sonnet" },
	{ value: "haiku", label: "Haiku" },
];
const EFFORT_OPTIONS: readonly { readonly value: ChatEffort; readonly label: string }[] = [
	{ value: "low", label: "Low effort" },
	{ value: "medium", label: "Medium effort" },
	{ value: "high", label: "High effort" },
];

const TOOL_LABELS: Readonly<Record<string, readonly [running: string, finished: string]>> = {
	read_canvas: ["Reading the canvas", "Read the canvas"],
	edit_canvas: ["Editing the canvas", "Edited the canvas"],
	get_canvas_guide: ["Reading the editing guide", "Read the editing guide"],
	query_canvas: ["Checking the canvas", "Checked the canvas"],
	undo_claude_edits: ["Undoing changes", "Undid changes"],
	list_canvases: ["Listing canvases", "Listed canvases"],
	create_canvas: ["Creating a canvas", "Created a canvas"],
};

const SUGGESTIONS = [
	"Brainstorm 6 ideas for a team offsite as sticky notes",
	"Draw a flowchart for signing up for an account",
	"Make a table comparing three laptops",
	"Group the notes on the canvas by theme",
];

/** Keeps the conversation for this canvas across page reloads, in this tab only. */
function getStorageKey(canvasKey: string): string {
	return `claude-chat:${canvasKey}`;
}

function loadConversation(canvasKey: string): Conversation {
	try {
		const stored = sessionStorage.getItem(getStorageKey(canvasKey));
		return stored === null ? { messages: [] } : (JSON.parse(stored) as Conversation);
	} catch {
		return { messages: [] };
	}
}

function loadSetting<T extends string>(
	name: string,
	allowed: readonly { readonly value: T }[],
	fallback: T
): T {
	const stored = localStorage.getItem(`claude-chat:${name}`);
	return allowed.find((option) => option.value === stored)?.value ?? fallback;
}

/** Applies one streamed event to the last (assistant) message. */
function updateLastMessage(
	messages: readonly ChatMessage[],
	update: (message: ChatMessage) => ChatMessage
): readonly ChatMessage[] {
	const last = messages.at(-1);
	return last === undefined ? messages : [...messages.slice(0, -1), update(last)];
}

function appendText(message: ChatMessage, text: string): ChatMessage {
	const lastPart = message.parts.at(-1);
	if (lastPart?.kind === "text") {
		return {
			...message,
			parts: [...message.parts.slice(0, -1), { kind: "text", text: lastPart.text + text }],
		};
	}
	return { ...message, parts: [...message.parts, { kind: "text", text }] };
}

function setToolStatus(message: ChatMessage, toolId: string, status: ToolStatus): ChatMessage {
	return {
		...message,
		parts: message.parts.map((part) =>
			part.kind === "tool" && part.id === toolId ? { ...part, status } : part
		),
	};
}

/** The Claude chat pane. */
export function ClaudePane(props: {
	readonly hidden: boolean;
	readonly setHidden: (hidden: boolean) => void;
	readonly canvasKey: string;
	/** Calls the listener whenever the canvas changes, from anyone; returns a function that stops it. */
	readonly onCanvasChanged: (listener: () => void) => () => void;
}): JSX.Element {
	const { hidden, setHidden, canvasKey, onCanvasChanged } = props;
	const [conversation, setConversation] = useState<Conversation>(() =>
		loadConversation(canvasKey)
	);
	const [status, setStatus] = useState<TurnStatus>("idle");
	const [draft, setDraft] = useState("");
	const [model, setModel] = useState<ChatModel>(() =>
		loadSetting("model", MODEL_OPTIONS, "opus")
	);
	const [effort, setEffort] = useState<ChatEffort>(() =>
		loadSetting("effort", EFFORT_OPTIONS, "medium")
	);
	const [undoableEdits, setUndoableEdits] = useState(0);
	const abortRef = useRef<AbortController | undefined>(undefined);
	const nextIdRef = useRef(conversation.messages.length + 1);
	const scrollRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		sessionStorage.setItem(getStorageKey(canvasKey), JSON.stringify(conversation));
	}, [canvasKey, conversation]);

	useEffect(() => {
		localStorage.setItem("claude-chat:model", model);
		localStorage.setItem("claude-chat:effort", effort);
	}, [model, effort]);

	const refreshUndoableEdits = useCallback(() => {
		getClaudeEditCount(canvasKey).then(setUndoableEdits, () => setUndoableEdits(0));
	}, [canvasKey]);
	useEffect(refreshUndoableEdits, [refreshUndoableEdits]);

	// Claude can also edit from another chat (any Claude Code session using the canvas MCP server), so recount
	// shortly after the canvas changes.
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const stop = onCanvasChanged(() => {
			clearTimeout(timer);
			timer = setTimeout(refreshUndoableEdits, 500);
		});
		return () => {
			clearTimeout(timer);
			stop();
		};
	}, [onCanvasChanged, refreshUndoableEdits]);

	// Keep the newest output in view while Claude writes.
	useEffect(() => {
		const scroller = scrollRef.current;
		if (scroller !== null) {
			scroller.scrollTop = scroller.scrollHeight;
		}
	}, [conversation.messages]);

	// Stop Claude if the pane goes away mid-turn.
	useEffect(() => () => abortRef.current?.abort(), []);

	const send = useCallback(
		async (text: string) => {
			const message = text.trim();
			if (message.length === 0 || abortRef.current !== undefined) {
				return;
			}
			const abort = new AbortController();
			abortRef.current = abort;
			setDraft("");
			setStatus("running");
			const userId = nextIdRef.current++;
			const assistantId = nextIdRef.current++;
			setConversation((current) => ({
				...current,
				messages: [
					...current.messages,
					{ id: userId, role: "user", parts: [{ kind: "text", text: message }] },
					{ id: assistantId, role: "assistant", parts: [] },
				],
			}));

			try {
				await sendChatMessage(
					{ canvasKey, message, sessionId: conversation.sessionId, model, effort },
					(event) => {
						setConversation((current) => {
							switch (event.type) {
								case "session":
									return { ...current, sessionId: event.sessionId };
								case "text":
									return {
										...current,
										messages: updateLastMessage(current.messages, (last) =>
											appendText(last, event.text)
										),
									};
								case "tool":
									return {
										...current,
										messages: updateLastMessage(current.messages, (last) => ({
											...last,
											parts: [
												...last.parts,
												{
													kind: "tool",
													id: event.id,
													name: event.name,
													status: "running",
												},
											],
										})),
									};
								case "toolResult":
									return {
										...current,
										messages: updateLastMessage(current.messages, (last) =>
											setToolStatus(
												last,
												event.id,
												event.isError ? "failed" : "succeeded"
											)
										),
									};
								case "done":
									return {
										...current,
										sessionId: event.sessionId ?? current.sessionId,
									};
								case "error":
									return {
										...current,
										messages: updateLastMessage(current.messages, (last) => ({
											...last,
											error: event.message,
										})),
									};
							}
						});
					},
					abort.signal
				);
			} catch (error) {
				if (!abort.signal.aborted) {
					setConversation((current) => ({
						...current,
						messages: updateLastMessage(current.messages, (last) => ({
							...last,
							error: error instanceof Error ? error.message : String(error),
						})),
					}));
				}
			} finally {
				if (abort.signal.aborted) {
					setConversation((current) => ({
						...current,
						messages: updateLastMessage(current.messages, (last) => ({
							...last,
							error: "Stopped.",
						})),
					}));
				}
				abortRef.current = undefined;
				setStatus("idle");
				refreshUndoableEdits();
			}
		},
		[canvasKey, conversation.sessionId, model, effort, refreshUndoableEdits]
	);

	const stop = useCallback(() => abortRef.current?.abort(), []);

	const startNewConversation = useCallback(() => {
		abortRef.current?.abort();
		setConversation({ messages: [] });
	}, []);

	const undoLastEdit = useCallback(async () => {
		setUndoableEdits(await undoClaudeEdits(canvasKey, 1));
	}, [canvasKey]);

	if (hidden) {
		return <></>;
	}

	const running = status === "running";
	return (
		<div className="flex flex-col h-full min-w-96 max-w-96 border-l border-gray-300 bg-gray-50">
			<div className="flex flex-row items-center justify-between px-3 pt-3 pb-2">
				<Text weight="semibold" size={400}>
					Claude
				</Text>
				<div className="flex flex-row items-center gap-1">
					<Tooltip content="Undo Claude's last change to the canvas" relationship="label">
						<Button
							appearance="subtle"
							icon={<ArrowUndoRegular />}
							disabled={undoableEdits === 0 || running}
							onClick={() => void undoLastEdit()}
						>
							{undoableEdits > 0 ? undoableEdits : undefined}
						</Button>
					</Tooltip>
					<Tooltip content="New conversation" relationship="label">
						<Button
							appearance="subtle"
							icon={<AddRegular />}
							disabled={conversation.messages.length === 0}
							onClick={startNewConversation}
						/>
					</Tooltip>
					<Tooltip content="Close" relationship="label">
						<Button
							appearance="subtle"
							icon={<DismissFilled />}
							onClick={() => setHidden(true)}
						/>
					</Tooltip>
				</div>
			</div>

			<div
				ref={scrollRef}
				className="flex-1 min-h-0 overflow-y-auto px-3 flex flex-col gap-3"
			>
				{conversation.messages.length === 0 ? (
					<EmptyState onPick={(suggestion) => void send(suggestion)} />
				) : (
					conversation.messages.map((message) => (
						<MessageView key={message.id} message={message} />
					))
				)}
				{running && conversation.messages.at(-1)?.parts.length === 0 && (
					<div className="flex flex-row items-center gap-2 text-gray-500">
						<Spinner size="extra-tiny" />
						<Text size={200}>Claude is thinking</Text>
					</div>
				)}
			</div>

			<div className="p-3 flex flex-col gap-2 border-t border-gray-200 bg-white">
				<Textarea
					value={draft}
					onChange={(_event, data) => setDraft(data.value)}
					onKeyDown={(event) => {
						if (event.key === "Enter" && !event.shiftKey) {
							event.preventDefault();
							void send(draft);
						}
					}}
					placeholder="Ask Claude to change the canvas"
					resize="vertical"
					rows={3}
				/>
				<div className="flex flex-row items-center gap-2">
					<Select
						size="small"
						value={model}
						onChange={(_event, data) => setModel(data.value as ChatModel)}
						aria-label="Model"
					>
						{MODEL_OPTIONS.map((option) => (
							<option key={option.value} value={option.value}>
								{option.label}
							</option>
						))}
					</Select>
					<Select
						size="small"
						value={effort}
						onChange={(_event, data) => setEffort(data.value as ChatEffort)}
						aria-label="Effort"
					>
						{EFFORT_OPTIONS.map((option) => (
							<option key={option.value} value={option.value}>
								{option.label}
							</option>
						))}
					</Select>
					<div className="flex-1" />
					{running ? (
						<Button icon={<StopRegular />} onClick={stop}>
							Stop
						</Button>
					) : (
						<Button
							appearance="primary"
							icon={<SendRegular />}
							disabled={draft.trim().length === 0}
							onClick={() => void send(draft)}
						>
							Send
						</Button>
					)}
				</div>
			</div>
		</div>
	);
}

function EmptyState(props: { readonly onPick: (suggestion: string) => void }): JSX.Element {
	return (
		<div className="flex flex-col gap-2 pt-2">
			<Text size={200} className="text-gray-600">
				Claude can add, change and arrange anything on this canvas. Everyone with it open
				sees the changes as they happen. Try:
			</Text>
			{SUGGESTIONS.map((suggestion) => (
				<Button
					key={suggestion}
					appearance="outline"
					size="small"
					onClick={() => props.onPick(suggestion)}
				>
					<span className="text-left w-full">{suggestion}</span>
				</Button>
			))}
		</div>
	);
}

/** One message. Memoized, so streaming into the newest message doesn't re-render the older ones. */
const MessageView = memo(function MessageView(props: {
	readonly message: ChatMessage;
}): JSX.Element {
	const { message } = props;
	if (message.role === "user") {
		return (
			<div className="self-end max-w-[85%] rounded-lg bg-blue-600 text-white px-3 py-2 whitespace-pre-wrap text-sm">
				{message.parts.map((part) => (part.kind === "text" ? part.text : "")).join("")}
			</div>
		);
	}
	return (
		<div className="flex flex-col gap-1 text-sm text-gray-900">
			{message.parts.map((part, index) =>
				part.kind === "text" ? (
					<div key={index} className="claude-markdown">
						<ReactMarkdown>{part.text}</ReactMarkdown>
					</div>
				) : (
					<ToolChip key={part.id} name={part.name} status={part.status} />
				)
			)}
			{message.error !== undefined && (
				<div className="text-red-700 whitespace-pre-wrap">{message.error}</div>
			)}
		</div>
	);
});

function ToolChip(props: { readonly name: string; readonly status: ToolStatus }): JSX.Element {
	const { name, status } = props;
	const [runningLabel, finishedLabel] = TOOL_LABELS[name] ?? [name, name];
	return (
		<div className="flex flex-row items-center gap-1 text-xs text-gray-500">
			{status === "running" && <Spinner size="extra-tiny" />}
			{status === "succeeded" && <CheckmarkCircle16Regular className="text-green-700" />}
			{status === "failed" && <ErrorCircle16Regular className="text-amber-700" />}
			<span>
				{status === "running"
					? `${runningLabel}…`
					: status === "failed"
						? `${runningLabel} didn't work`
						: finishedLabel}
			</span>
		</div>
	);
}
