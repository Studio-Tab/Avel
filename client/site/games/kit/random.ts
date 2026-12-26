// Randomness of the games, with the random source as a parameter so the tests can fix it.

export type Rng = () => number;

/**
 * The games' random source: the browser's cryptographic generator (uniform, unpredictable), with
 * Math.random only where it is missing. A number in [0, 1), like Math.random.
 */
export const secureRandom: Rng = () => {
	const c = globalThis.crypto;
	if (c?.getRandomValues) return c.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;
	return Math.random();
};

export const randomInt = (max: number, rng: Rng = secureRandom) => Math.floor(rng() * max);

/** A shuffled copy (Fisher–Yates). */
export function shuffle<T>(items: readonly T[], rng: Rng = secureRandom): T[] {
	const copy = [...items];
	for (let i = copy.length - 1; i > 0; i--) {
		const j = randomInt(i + 1, rng);
		[copy[i], copy[j]] = [copy[j], copy[i]];
	}
	return copy;
}

export const pickOne = <T>(items: readonly T[], rng: Rng = secureRandom): T => items[randomInt(items.length, rng)];
