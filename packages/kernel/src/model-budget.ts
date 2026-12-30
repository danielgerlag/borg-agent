export interface ModelBudget {
  readonly bytes: number;
  readonly parts: number;
}

export function modelBudget(bytes: number, parts: number): ModelBudget {
  if (![bytes, parts].every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new RangeError("Model budgets must be positive safe integers");
  }
  return { bytes, parts };
}

// Count the UTF-8 bytes of compact JSON without building the sorted tree or
// serializing the whole payload. Ordering object keys does not change its size.
// Each array item is a part, including nested tool arguments and option arrays.
export function fitsModelBudget(value: unknown, budget: ModelBudget): boolean {
  let { bytes, parts } = budget;

  function stringFits(text: string): boolean {
    if (text.length > bytes) return false;
    bytes -= 2 + Buffer.byteLength(text);
    if (bytes < 0) return false;
    // In Unicode mode the surrogate range only matches unpaired code units.
    for (const [escaped] of text.matchAll(/["\\\p{Cc}\p{Cs}]/gu)) {
      if (escaped === undefined) continue;
      const code = escaped.charCodeAt(0);
      if (code >= 0xd800) bytes -= 3; // U+FFFD (3 bytes) becomes a six-byte escape.
      else if (code < 0x20) bytes -= "\b\t\n\f\r".includes(escaped) ? 1 : 5;
      else if (escaped === '"' || escaped === "\\") bytes -= 1;
      if (bytes < 0) return false;
    }
    return true;
  }

  function fits(entry: unknown, depth: number): boolean {
    if (depth > 128) return false;
    if (typeof entry === "string") return stringFits(entry);
    if (entry === null || typeof entry !== "object") {
      bytes -= String(entry).length;
      return bytes >= 0;
    }
    bytes -= 2;
    if (Array.isArray(entry)) {
      parts -= entry.length;
      bytes -= Math.max(0, entry.length - 1);
      if (parts < 0 || bytes < 0) return false;
      for (const child of entry) {
        if (!fits(child, depth + 1)) return false;
      }
    } else {
      let first = true;
      for (const key in entry) {
        if (!Object.hasOwn(entry, key)) continue;
        const child = Reflect.get(entry, key);
        if (child === undefined) continue;
        bytes -= first ? 1 : 2; // colon, and comma after the first member
        first = false;
        if (!stringFits(key) || !fits(child, depth + 1)) return false;
      }
    }
    return bytes >= 0;
  }

  return fits(value, 0);
}
