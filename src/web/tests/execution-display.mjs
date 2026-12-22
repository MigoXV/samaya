// Preserve the existing suite entrypoint while exercising the full work lifecycle.
await import("./work-process.mjs");
await import("./conversation-time.mjs");
await import("./conversation-reconciliation.mjs");
