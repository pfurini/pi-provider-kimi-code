// Stand-in for src/fork-capabilities.ts, swapped in by a module resolve hook so
// a test can observe what a capability-poor Pi build does to activation. The
// real gate cannot be exercised directly: the pinned fork always satisfies it.

export function assertKimiForkCapabilities(_caps: ReadonlySet<string> | undefined): never {
  throw new Error("stubbed fork-capability gate: missing piForkCapabilities");
}
