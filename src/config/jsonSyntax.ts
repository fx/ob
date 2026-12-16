const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const HEX = /^[0-9a-fA-F]$/;
const SIMPLE_ESCAPE = /^["\\/bfnrt]$/;
const WHITESPACE = /^[ \t\n\r]$/;

export function jsonSyntaxErrorAt(text: string): number | null {
  let i = 0;

  const skipWhitespace = (): void => {
    while (WHITESPACE.test(text.charAt(i))) i++;
  };

  const literal = (word: string): boolean => {
    for (const ch of word) {
      if (text.charAt(i) !== ch) return false;
      i++;
    }
    return true;
  };

  const number = (): boolean => {
    NUMBER.lastIndex = i;
    if (NUMBER.exec(text) === null) return false;
    i = NUMBER.lastIndex;
    return true;
  };

  const string = (): boolean => {
    i++;
    while (i < text.length) {
      const code = text.charCodeAt(i);
      if (code === 0x22) {
        i++;
        return true;
      }
      if (code < 0x20) return false;
      if (code !== 0x5c) {
        i++;
        continue;
      }
      i++;
      const escaped = text.charAt(i);
      if (SIMPLE_ESCAPE.test(escaped)) {
        i++;
        continue;
      }
      if (escaped !== "u") return false;
      i++;
      for (let k = 0; k < 4; k++) {
        if (!HEX.test(text.charAt(i))) return false;
        i++;
      }
    }
    return false;
  };

  const scalar = (): boolean => {
    switch (text.charAt(i)) {
      case '"':
        return string();
      case "t":
        return literal("true");
      case "f":
        return literal("false");
      case "n":
        return literal("null");
      default:
        return number();
    }
  };

  const key = (): boolean => {
    skipWhitespace();
    if (text.charAt(i) !== '"' || !string()) return false;
    skipWhitespace();
    if (text.charAt(i) !== ":") return false;
    i++;
    return true;
  };

  const open: string[] = [];
  let expectValue = true;

  while (true) {
    skipWhitespace();
    if (expectValue) {
      const ch = text.charAt(i);
      if (ch === "[" || ch === "{") {
        i++;
        skipWhitespace();
        const close = ch === "[" ? "]" : "}";
        if (text.charAt(i) === close) {
          i++;
          expectValue = false;
          continue;
        }
        open.push(close);
        if (ch === "{" && !key()) return i;
        continue;
      }
      if (!scalar()) return i;
      expectValue = false;
      continue;
    }
    const close = open.at(-1);
    if (close === undefined) return i < text.length ? i : null;
    const ch = text.charAt(i);
    if (ch === close) {
      i++;
      open.pop();
      continue;
    }
    if (ch !== ",") return i;
    i++;
    if (close === "}" && !key()) return i;
    expectValue = true;
  }
}

export function describeJsonPosition(text: string, offset: number): string {
  const before = text.slice(0, offset);
  const line = before.split("\n").length;
  const column = offset - before.lastIndexOf("\n");
  return `line ${line}, column ${column}`;
}
