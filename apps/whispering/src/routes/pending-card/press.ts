/**
 * When a press on the pending card counts. Sending is paid for, so what was
 * under the pointer when it went down must still be there when it comes up,
 * and must have been there for a moment before.
 */

/** A button on the card: what it does, to which recording, on which list */
export type Target = {
	action: 'send' | 'decline' | 'close';
	recordingId: string | null;
	revision: number;
};

/** Where a button is, measured from the window's bottom left corner: that one
 * stays put on the screen as the card grows and shrinks */
export type Placed = Omit<Target, 'revision'> & {
	left: number;
	right: number;
	bottom: number;
	top: number;
};

/** How long after a button moved, or took another's place, a press on it is
 * taken as meant for what was there before */
export const SETTLE_MS = 400;

const nameOf = ({ action, recordingId }: Omit<Target, 'revision'>) =>
	`${action}:${recordingId ?? ''}`;

/** Less is rounding, not a move */
const MOVE_PX = 1;

const isMoved = (a: Placed, b: Placed) =>
	Math.abs(a.bottom - b.bottom) > MOVE_PX ||
	Math.abs(a.left - b.left) > MOVE_PX;

const overlap = (a: Placed, b: Placed) =>
	a.left < b.right && b.left < a.right && a.bottom < b.top && b.bottom < a.top;

export function createPressRules(now: () => number = () => performance.now()) {
	let placed: Placed[] = [];
	/** When a button last moved or took another's place, by name */
	const changedAt = new Map<string, number>();
	let pressed: Target | null = null;

	return {
		/** A list is drawn, with its buttons at these places. Buttons where
		 * there was none before, as when the card comes up, can be pressed at
		 * once. */
		drawn(next: Placed[]) {
			for (const button of next) {
				const name = nameOf(button);
				const isDisplaced = placed.some((before) =>
					nameOf(before) === name
						? isMoved(before, button)
						: overlap(before, button),
				);
				if (isDisplaced) changedAt.set(name, now());
			}
			placed = next;
		},
		/** The user scrolled: the buttons moved as intended */
		scrolled(next: Placed[]) {
			placed = next;
		},
		down(target: Target | null) {
			const changed = target && changedAt.get(nameOf(target));
			const isSettled = changed == null || now() - changed >= SETTLE_MS;
			pressed = target && isSettled ? target : null;
		},
		/** The pointer is off the card: coming back doesn't resume the press */
		away() {
			pressed = null;
		},
		/** Whether this release completes a press on the same button */
		up(target: Target | null): boolean {
			const isSame =
				pressed !== null &&
				target !== null &&
				nameOf(pressed) === nameOf(target) &&
				pressed.revision === target.revision;
			pressed = null;
			return isSame;
		},
	};
}
