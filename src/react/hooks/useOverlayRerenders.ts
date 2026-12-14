import { useEffect, useState } from "react";
import type { PresenceContext } from "../contexts/PresenceContext.js";

/**
 * Re-renders the canvas overlays when selection or motion presence (drag, resize, connection drag, ink) changes,
 * local or remote. Presence can update many times per frame while several people drag things, so updates are
 * coalesced into at most one re-render per animation frame.
 */
export function useOverlayRerenders(presence: React.ContextType<typeof PresenceContext>) {
	const [keys, setKeys] = useState({ selKey: 0, motionKey: 0 });

	useEffect(() => {
		let frame: number | undefined;
		let selectionChanged = false;
		let motionChanged = false;
		const flush = () => {
			frame = undefined;
			const bumpSelection = selectionChanged;
			const bumpMotion = motionChanged;
			selectionChanged = false;
			motionChanged = false;
			setKeys((current) => ({
				selKey: bumpSelection ? (current.selKey + 1) % 1000 : current.selKey,
				motionKey: bumpMotion ? (current.motionKey + 1) % 1000 : current.motionKey,
			}));
		};
		const schedule = () => {
			frame ??= requestAnimationFrame(flush);
		};
		const onSelection = () => {
			selectionChanged = true;
			schedule();
		};
		const onMotion = () => {
			motionChanged = true;
			schedule();
		};

		const unsubscribes = [
			presence.itemSelection.events.on("localUpdated", onSelection),
			presence.itemSelection.events.on("remoteUpdated", onSelection),
			presence.drag.events.on("localUpdated", onMotion),
			presence.drag.events.on("remoteUpdated", onMotion),
			presence.connectionDrag.events.on("localUpdated", onMotion),
			presence.connectionDrag.events.on("remoteUpdated", onMotion),
			presence.resize.events.on("localUpdated", onMotion),
			presence.resize.events.on("remoteUpdated", onMotion),
			// Ephemeral ink updates (local + remote) also move things on screen.
			presence.ink?.events.on("localUpdated", onMotion),
			presence.ink?.events.on("remoteUpdated", onMotion),
		];
		return () => {
			for (const unsubscribe of unsubscribes) {
				unsubscribe?.();
			}
			if (frame !== undefined) {
				cancelAnimationFrame(frame);
			}
		};
	}, [
		presence.itemSelection,
		presence.drag,
		presence.connectionDrag,
		presence.resize,
		presence.ink,
	]);

	return keys;
}
