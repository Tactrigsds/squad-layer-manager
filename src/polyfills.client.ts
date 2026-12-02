// Safari has no requestIdleCallback. The fallback runs the callback on the next macrotask with a deadline that reports
// no time remaining, so a caller that splits work across deadlines yields after every chunk.
if (typeof globalThis.requestIdleCallback !== 'function') {
	const NO_TIME: IdleDeadline = { didTimeout: false, timeRemaining: () => 0 }
	globalThis.requestIdleCallback = (callback) => setTimeout(() => callback(NO_TIME), 1) as unknown as number
	globalThis.cancelIdleCallback = (handle) => clearTimeout(handle)
}
