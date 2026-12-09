/**
 * Best-effort AGY context-pressure hint; this does not disable native
 * compaction and does not change DSH's actual CompactionEngine.
 */
export const NATIVE_COMPACT_MAX_OVERRIDE = '100%';
const AUTO_COMPACT_OVERRIDE_RE = /^(?:[1-9]\d{0,8}|\d+(?:\.\d+)?[KkMm]|(?:100|[1-9]\d?)%)$/;
export function isValidAutoCompactOverride(value) {
  return value === '' || (typeof value === 'string' && AUTO_COMPACT_OVERRIDE_RE.test(value.trim()));
}
