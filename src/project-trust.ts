// Project config approval (plan PR 7, §4.3): the fork's ctx.isProjectTrusted()
// is synchronous (fork extensions/types.ts:338), so this collapses to a plain
// sync check — no more async ProjectTrustStore round-trip. No trust API on
// ctx (e.g. a bare/pre-session caller, or an older test double) ⇒ trusted
// (matches the pre-fork default); a throwing callback fails closed.
export function isKimiProjectConfigApproved(ctx: unknown): boolean {
  const check = (ctx as { isProjectTrusted?: () => boolean } | undefined)?.isProjectTrusted;
  if (typeof check !== "function") return true;

  try {
    return check.call(ctx);
  } catch {
    return false;
  }
}
