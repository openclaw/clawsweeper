/**
 * Canonical JSON for content digests and equality checks.
 *
 * Keys are ordered by UTF-16 code unit, never by locale collation.
 * `String.prototype.localeCompare` is unusable here for two reasons:
 *
 *   1. It is not a strict total order. Collation-ignorable characters (zero-width
 *      joiner, soft hyphen, most control characters) make distinct keys compare
 *      equal, and `Array.prototype.sort` is stable, so a tie leaves the keys in
 *      property-insertion order. Two objects with the same key/value set then
 *      serialize differently and hash differently.
 *   2. It is locale and ICU dependent. With no locale argument it follows the
 *      runtime default, and collation tables differ between locales and ICU
 *      releases - `cs-CZ`, for example, orders `ch` after `h`, which reorders
 *      keys such as `changedFiles` and `checksDigest`. A digest computed on one
 *      runner would then not match the same input on another.
 *
 * `stableJsonCodeUnit` is an explicit alias of `stableJson`.
 *
 * One caveat: array-index-like keys ("0", "2", "10") are not emitted in code-unit
 * order. Match the ascending numeric order the engine applies to those keys
 * when `sortStable` rebuilds an object with `Object.fromEntries`.
 * That ordering is specified by ECMAScript and is locale independent,
 * so the output stays canonical - it simply is not purely byte-ordered. Callers
 * needing byte order for numeric keys should serialize them directly, as
 * `actionLedgerJson` does.
 */

const useNativeSerialization = Symbol("useNativeSerialization");

export function stableJson(value: unknown): string {
  const result = serializeStableValue(value);
  // Serialize from the root so nested toJSON hooks receive the original key and sorted receiver.
  return typeof result === "string" ? result : JSON.stringify(sortStable(value));
}

function arrayIndex(key: string): number {
  const first = key.charCodeAt(0);
  if (first < 0x30 || first > 0x39 || key.length > 10) return 0xffffffff;
  const index = Number(key) >>> 0;
  return String(index) === key ? index : 0xffffffff;
}

function serializeStableValue(value: unknown): string | undefined | typeof useNativeSerialization {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "function" && "toJSON" in value) return useNativeSerialization;
  if (typeof value !== "object") return JSON.stringify(value);

  if (Array.isArray(value)) {
    const length = value.length;
    let out = "[";
    for (let index = 0; index < length; index += 1) {
      const item = serializeStableValue(value[index]);
      if (item === useNativeSerialization) return item;
      if (index > 0) out += ",";
      out += item ?? "null";
    }
    return `${out}]`;
  }

  const record = value as Record<string, unknown>;
  if (Object.hasOwn(record, "toJSON")) return useNativeSerialization;
  const keys = Object.keys(record);
  if (keys.length > 1) {
    // 2^32 - 1 is not an array index; all non-index keys tie there and sort by code unit.
    if (keys.some((key) => arrayIndex(key) !== 0xffffffff)) {
      keys.sort(
        (left, right) => arrayIndex(left) - arrayIndex(right) || compareCodeUnits(left, right),
      );
    } else {
      keys.sort();
    }
  }
  let out = "{";
  for (const key of keys) {
    const item = serializeStableValue(record[key]);
    if (item === useNativeSerialization) return item;
    if (item === undefined) continue;
    if (out.length > 1) out += ",";
    out += `${JSON.stringify(key)}:${item}`;
  }
  return `${out}}`;
}

export function sortStable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => sortStable(item));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => compareCodeUnits(left, right))
      .map(([key, item]) => [key, sortStable(item)]),
  );
}

export function stableJsonCodeUnit(value: unknown): string {
  return stableJson(value);
}

/** Total order over UTF-16 code units; never returns 0 for distinct strings. */
export function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
