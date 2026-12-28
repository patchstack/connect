export function noteUnscreened(guarded: typeof fetch, beneath: typeof fetch): void;
export function unscreenedFetch(fetch: typeof globalThis.fetch): typeof globalThis.fetch;
export function serviceFetch(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): ReturnType<typeof fetch>;
