/** Injectable clock (tests replace it). Seconds since epoch. */
export const clock = { now: (): number => Math.floor(Date.now() / 1000), nowMs: (): number => Date.now() };
