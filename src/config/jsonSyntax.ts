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

  const closeOrComma = (close: string): "closed" | "next" | "error" => {
    skipWhitespace();
    const ch = text.charAt(i);
    if (ch === close) {
      i++;
      return "closed";
    }
    if (ch !== ",") return "error";
    i++;
    return "next";
  };

  const array = (): boolean => {
    i++;
    skipWhitespace();
    if (text.charAt(i) === "]") {
      i++;
      return true;
    }
    while (true) {
      if (!value()) return false;
      const step = closeOrComma("]");
      if (step !== "next") return step === "closed";
    }
  };

  const object = (): boolean => {
    i++;
    skipWhitespace();
    if (text.charAt(i) === "}") {
      i++;
      return true;
    }
    while (true) {
      skipWhitespace();
      if (text.charAt(i) !== '"' || !string()) return false;
      skipWhitespace();
      if (text.charAt(i) !== ":") return false;
      i++;
      if (!value()) return false;
      const step = closeOrComma("}");
      if (step !== "next") return step === "closed";
    }
  };

  const value = (): boolean => {
    skipWhitespace();
    switch (text.charAt(i)) {
      case "{":
        return object();
      case "[":
        return array();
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

  if (!value()) return i;
  skipWhitespace();
  return i < text.length ? i : null;
}

export function describeJsonPosition(text: string, offset: number): string {
  const before = text.slice(0, offset);
  const line = before.split("\n").length;
  const column = offset - before.lastIndexOf("\n");
  return `line ${line}, column ${column}`;
}
