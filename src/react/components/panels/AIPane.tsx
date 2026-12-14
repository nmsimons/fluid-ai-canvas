// A pane for displaying and interacting with an LLM on the right side of the screen
import type { JSX } from "react";
import {
	Button,
	Textarea,
	Menu,
	MenuTrigger,
	MenuPopover,
	MenuList,
	MenuItemRadio,
} from "@fluentui/react-components";
import { ArrowLeftFilled, BotRegular, ChevronDown16Regular } from "@fluentui/react-icons";
import React, { ReactNode, useEffect, useState, useRef, useContext } from "react";
import { Pane } from "./Pane.js";
import { TreeViewAlpha } from "@fluidframework/tree/alpha";
import type { TreeAgent } from "@fluidframework/tree-agent/alpha";
import { App } from "../../../schema/appSchema.js";
import { AuthContext } from "../../contexts/AuthContext.js";
import { createChatModel, getAvailableModels, getDefaultModel } from "../../../ai/chatModel.js";
import { createCanvasTreeAgent } from "../../../ai/canvasTreeAgent.js";

export function AIPane(props: {
	hidden: boolean;
	setHidden: (hidden: boolean) => void;
	main: TreeViewAlpha<typeof App>;
	branch?: TreeViewAlpha<typeof App>;
	setRenderView: (view: TreeViewAlpha<typeof App>) => void;
}): JSX.Element {
	const { hidden, setHidden, main, branch, setRenderView } = props;
	const [localBranch, setLocalBranch] = useState<typeof main | undefined>(undefined);
	const [chats, setChats] = useState<string[]>([]);
	const [agent, setAgent] = useState<TreeAgent | undefined>();
	const { msalInstance } = useContext(AuthContext);

	// Model selection - parse available models from env and use localStorage for persistence
	const availableModels = getAvailableModels();
	const defaultModel = getDefaultModel();
	const [selectedModel, setSelectedModel] = useState<string>(() => {
		const stored = localStorage.getItem("ai-pane-selected-model");
		// Only use stored value if it's in the available models list
		if (stored && availableModels.includes(stored)) {
			return stored;
		}
		return defaultModel;
	});

	// Persist model selection to localStorage
	useEffect(() => {
		localStorage.setItem("ai-pane-selected-model", selectedModel);
	}, [selectedModel]);

	// Format model name for display (e.g., "gpt-4.1-2025-04-14" -> "GPT-4.1")
	const formatModelName = (modelId: string): string => {
		// Remove date suffix if present (e.g., -2025-04-14)
		let name = modelId.replace(/-\d{4}-\d{2}-\d{2}$/, "");
		// Capitalize GPT and O prefixes
		name = name.replace(/^gpt-/i, "GPT-").replace(/^o(\d)/i, "O$1");
		return name;
	};

	// Dirty tracking state - tracks nodes that have been modified by AI operations
	// Create operation tracker for dirty node tracking
	useEffect(() => {
		if (hidden) {
			setRenderView(main);
		} else {
			if (branch) {
				setRenderView(branch);
			} else {
				if (localBranch === undefined) {
					const b = main.fork();
					setLocalBranch(b);
					setRenderView(b);
				} else {
					setRenderView(localBranch);
				}
			}
		}
	}, [main, hidden, localBranch, setRenderView, branch]);

	// Dispose a local branch once it is replaced or the pane unmounts. This runs after the render that stopped
	// showing it: disposing it sooner would delete nodes the canvas is still rendering.
	useEffect(() => {
		if (localBranch === undefined) {
			return;
		}
		return () => localBranch.dispose();
	}, [localBranch]);

	// Watch for changes in the main branch and update the local branch if it changes.
	// SharedTree forbids branch operations inside a change event callback, so rebase right after the event.
	const stopRebasingRef = useRef<() => void>(() => {});
	useEffect(() => {
		if (localBranch === undefined) {
			return;
		}
		let rebasing = true;
		const stopListening = main.events.on("changed", () => {
			queueMicrotask(() => {
				if (rebasing) {
					localBranch.rebaseOnto(main);
				}
			});
		});
		const stopRebasing = () => {
			rebasing = false;
			stopListening();
		};
		stopRebasingRef.current = stopRebasing;
		return stopRebasing;
	}, [main, localBranch]);

	useEffect(() => {
		if (localBranch === undefined) {
			return;
		}
		let cancelled = false;
		createChatModel(selectedModel, msalInstance)
			.then((model) => {
				if (cancelled) {
					return;
				}
				const nextAgent = createCanvasTreeAgent(model, localBranch);
				setAgent((currentAgent) => {
					currentAgent?.dispose();
					return nextAgent;
				});
			})
			.catch((error: unknown) => {
				console.error("Failed to set up the AI agent:", error);
			});
		return () => {
			cancelled = true;
			setAgent((currentAgent) => {
				currentAgent?.dispose();
				return undefined;
			});
		};
	}, [localBranch, msalInstance, selectedModel]);

	const handlePromptSubmit = async (prompt: string) => {
		if (agent !== undefined) {
			setChats([...chats, `${prompt}`, `.`]);

			// Execute the AI query
			const response = await agent.message(prompt);

			setChats((prev) => [...prev.slice(0, -1), `${response ?? "LLM query failed!"}`]);
		}
	};

	useEffect(() => {
		let cancelDots: ReturnType<typeof setTimeout> | undefined = undefined;
		function updateDots() {
			const dots = chats[chats.length - 1];
			switch (dots) {
				case "...":
					cancelDots = setTimeout(() => {
						setChats((prev) => [...prev.slice(0, -1), "."]);
					}, 1000 / 3);
					break;
				case ".":
					cancelDots = setTimeout(() => {
						setChats((prev) => [...prev.slice(0, -1), ".."]);
					}, 1000 / 3);
					break;
				case "..":
					cancelDots = setTimeout(() => {
						setChats((prev) => [...prev.slice(0, -1), "..."]);
					}, 1000 / 3);
					break;
				default:
					clearTimeout(cancelDots);
			}
		}
		updateDots();
		return () => {
			clearTimeout(cancelDots);
		};
	}, [chats]);

	return (
		<Pane hidden={hidden} setHidden={setHidden} title="AI Chat">
			<ChatLog chats={chats} />
			<PromptCommitDiscardButtons
				cancelCallback={() => {
					if (localBranch !== undefined) {
						setLocalBranch(undefined);
					}
					setChats([]);
					setHidden(true);
					setRenderView(main);
				}}
				commitCallback={() => {
					if (localBranch !== undefined) {
						// The merge fires main's change event, so stop rebasing the branch onto main first.
						stopRebasingRef.current();
						main.merge(localBranch, false);
						setLocalBranch(undefined);
					}
					setChats([]);
					setHidden(true);
					setRenderView(main);
				}}
				disabled={chats.length === 0}
			/>
			<PromptInput
				callback={handlePromptSubmit}
				disabled={
					chats[chats.length - 1] === "." ||
					chats[chats.length - 1] === ".." ||
					chats[chats.length - 1] === "..."
				}
				selectedModel={selectedModel}
				availableModels={availableModels}
				onModelChange={setSelectedModel}
				formatModelName={formatModelName}
			/>
		</Pane>
	);
}

export function PromptCommitDiscardButtons(props: {
	cancelCallback: () => void;
	commitCallback: () => void;
	disabled?: boolean;
}): JSX.Element {
	const { cancelCallback, commitCallback } = props;
	return (
		<div className="flex flex-row gap-x-2 w-full shrink-0">
			<Button
				appearance="primary"
				className="flex-grow shrink-0 "
				onClick={() => {
					commitCallback();
				}}
				disabled={props.disabled}
			>
				Commit
			</Button>
			<Button
				className="flex-grow shrink-0 "
				onClick={() => {
					cancelCallback();
				}}
				disabled={props.disabled}
			>
				Discard
			</Button>
		</div>
	);
}

export function PromptInput(props: {
	callback: (prompt: string) => void;
	disabled: boolean;
	selectedModel?: string;
	availableModels?: string[];
	onModelChange?: (model: string) => void;
	formatModelName?: (model: string) => string;
}): JSX.Element {
	const { callback, selectedModel, availableModels, onModelChange, formatModelName } = props;
	const [prompt, setPrompt] = useState("");
	const showModelSelector = availableModels && availableModels.length > 1 && onModelChange;

	return (
		<div className="flex flex-col justify-self-end gap-y-2">
			<Textarea
				className="flex"
				rows={4}
				value={prompt}
				onChange={(e) => setPrompt(e.target.value)}
				onKeyDown={(e) => {
					if (e.key === "Enter" && !e.shiftKey) {
						e.preventDefault();
						callback(prompt);
						setPrompt("");
					}
				}}
				placeholder="Type your prompt here..."
			/>
			<div className="flex items-center gap-2">
				{showModelSelector && (
					<Menu
						checkedValues={{ model: [selectedModel ?? ""] }}
						onCheckedValueChange={(_e, { checkedItems }) => {
							if (checkedItems.length > 0) {
								onModelChange(checkedItems[0]);
							}
						}}
					>
						<MenuTrigger disableButtonEnhancement>
							<Button
								appearance="subtle"
								size="small"
								iconPosition="after"
								icon={<ChevronDown16Regular />}
								className="text-gray-500"
							>
								{formatModelName?.(selectedModel ?? "") ?? selectedModel}
							</Button>
						</MenuTrigger>
						<MenuPopover>
							<MenuList>
								{availableModels.map((modelId) => (
									<MenuItemRadio key={modelId} name="model" value={modelId}>
										{formatModelName?.(modelId) ?? modelId}
									</MenuItemRadio>
								))}
							</MenuList>
						</MenuPopover>
					</Menu>
				)}
				<Button
					appearance="primary"
					className="flex-grow"
					onClick={() => {
						callback(prompt);
						setPrompt("");
					}}
					disabled={props.disabled}
				>
					Submit
				</Button>
			</div>
		</div>
	);
}

export function ChatLog(props: { chats: string[] }): JSX.Element {
	const { chats } = props;
	const containerRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		const el = containerRef.current;
		if (el) {
			// scroll to bottom whenever chats changes
			el.scrollTop = el.scrollHeight;
		}
	}, [chats]);

	return (
		<div ref={containerRef} className="relative flex flex-col grow space-y-2 overflow-y-auto">
			<div
				className={`absolute top-0 left-0 h-full w-full ${chats.length > 0 ? "hidden" : ""}`}
			>
				<BotRegular className="h-full w-full opacity-10" />
			</div>
			{chats.map((message, idx) => {
				const isUser = idx % 2 === 0;
				return (
					<div key={idx} className={`z-100 flex ${isUser ? "ml-6" : "mr-6"}`}>
						<SpeechBubble isUser={isUser}>{message}</SpeechBubble>
					</div>
				);
			})}
		</div>
	);
}

export function SpeechBubble(props: { children: ReactNode; isUser: boolean }): JSX.Element {
	const { children, isUser } = props;
	return (
		<div
			className={`w-full px-4 py-2 rounded-xl ${
				isUser
					? "bg-indigo-100 text-black rounded-br-none"
					: "bg-white text-black rounded-bl-none"
			}`}
		>
			{children}
		</div>
	);
}

export function ResponseButtons(props: { cancelCallback: () => void }): JSX.Element {
	const { cancelCallback } = props;

	return (
		<div className="flex flex-row gap-x-2">
			<CancelResponseButton callback={cancelCallback} />
		</div>
	);
}

export function ApplyResponseButton(props: {
	response: string;
	callback: (response: string) => void;
}): JSX.Element {
	const { response, callback } = props;

	return (
		<Button
			appearance="primary"
			className="flex shrink-0 grow"
			onClick={() => {
				callback(response);
			}}
			icon={<ArrowLeftFilled />}
			disabled={response.trim() === ""}
		>
			Accept Response
		</Button>
	);
}

export function CancelResponseButton(props: { callback: () => void }): JSX.Element {
	const { callback } = props;

	return (
		<Button
			className="flex shrink-0 grow"
			onClick={() => {
				callback();
			}}
		>
			Clear
		</Button>
	);
}
