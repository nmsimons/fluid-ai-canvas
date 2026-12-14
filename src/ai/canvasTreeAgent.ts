/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

import type { TreeViewAlpha } from "@fluidframework/tree/alpha";
import {
	createContext,
	createTreeAgent,
	type AsynchronousEditor,
	type SharedTreeChatModel,
	type TreeAgent,
} from "@fluidframework/tree-agent/alpha";
import { getCanvasConfig } from "../config.js";
import { domainHints } from "../constants/domainHints.js";
import { App } from "../schema/appSchema.js";

/** If set to true, the browser will automatically debug generated LLM code (dev tools must be open). */
const debugLLMCode = false;

type GeneratedFunction = (context: unknown) => unknown;

/** The part of the Trusted Types API the agent uses. */
interface ScriptPolicyFactory {
	createPolicy(
		name: string,
		rules: { createScript: (input: string) => string }
	): { createScript(input: string): unknown };
}

// A Trusted Types policy name can be created once per document, so keep the policies this module creates.
const scriptPolicies = new Map<string, { createScript(input: string): unknown }>();

/**
 * Compiles the model's code into a function of `context`.
 * With a Trusted Types policy configured, it goes through the policy and an indirect eval: Trusted Types
 * accepts a TrustedScript in eval, but Chromium rejects the Function constructor even with TrustedScript
 * arguments.
 */
function compileGeneratedCode(code: string): GeneratedFunction {
	const policyName = getCanvasConfig().trustedTypesPolicyName;
	const factory = (globalThis as { trustedTypes?: ScriptPolicyFactory }).trustedTypes;
	if (policyName === undefined || factory === undefined) {
		return new Function("context", code) as GeneratedFunction;
	}
	let policy = scriptPolicies.get(policyName);
	if (policy === undefined) {
		policy = factory.createPolicy(policyName, { createScript: (input) => input });
		scriptPolicies.set(policyName, policy);
	}
	const indirectEval = globalThis.eval;
	const source = `(function (context) {\n${code}\n})`;
	return indirectEval(policy.createScript(source) as string) as GeneratedFunction;
}

const runGeneratedCode: AsynchronousEditor<typeof App> = async (tree, code) => {
	const source = debugLLMCode ? `//# sourceURL=debugLLMCode.ts\n\ndebugger;\n${code}` : code;
	const fn = compileGeneratedCode(source);
	await fn(createContext(tree));
};

/** Options for {@link createCanvasTreeAgent}. */
export interface CanvasTreeAgentOptions {
	/**
	 * Called after each edit the model's generated code makes, with whether the code ran without throwing.
	 * The agent keeps a prompt's edits only if the prompt's last edit succeeded.
	 */
	readonly onEditAttempted?: (succeeded: boolean) => void;
}

/**
 * Creates a tree agent for the canvas, with the canvas's domain hints.
 * Each prompt's edits land in `view` once the prompt finishes, if its last edit succeeded.
 */
export function createCanvasTreeAgent(
	model: SharedTreeChatModel,
	view: TreeViewAlpha<typeof App>,
	options: CanvasTreeAgentOptions = {}
): TreeAgent {
	const { onEditAttempted } = options;
	return createTreeAgent(model, view, {
		logger: { log: (message: unknown) => console.log(message) },
		domainHints,
		editor: async (tree, code) => {
			try {
				await runGeneratedCode(tree, code);
			} catch (error) {
				onEditAttempted?.(false);
				throw error;
			}
			onEditAttempted?.(true);
		},
	});
}
