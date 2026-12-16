import { describe, expect, test } from "bun:test";
import { describeJsonPosition, jsonSyntaxErrorAt } from "../../src/config/jsonSyntax.ts";

describe("jsonSyntaxErrorAt — valid documents", () => {
  const valid = [
    "[]",
    "{}",
    " [ ] ",
    '[{"name":"v","slug":"s","e2eePassword":"p"}]',
    '{"a":[1,-2,3.5,4e10,5E-3,0.25e+2],"b":{"c":null,"d":true,"e":false}}',
    '"esc \\" \\\\ \\/ \\b \\f \\n \\r \\t \\u00e9 \\uABCD"',
    "\t\n\r[ 1 , 2 ]\n",
    "0",
    '{ "k" : "v" , "l" : [ ] }',
  ];
  for (const text of valid) {
    test(`returns null for ${JSON.stringify(text)}`, () => {
      expect(() => JSON.parse(text)).not.toThrow();
      expect(jsonSyntaxErrorAt(text)).toBeNull();
    });
  }
});

describe("jsonSyntaxErrorAt — offset of the first error", () => {
  const cases: [string, number][] = [
    ["", 0],
    ["   ", 3],
    ["x", 0],
    ['[{"name":"v","e2eePassword":hunter2}]', 28],
    ['[{"name":"v","e2eePassword":"hunter2}]', 38],
    ['["a\\qb"]', 4],
    ['["\\u12G4"]', 6],
    ['["a\nb"]', 3],
    ["[1,]", 3],
    ["[1 2]", 3],
    ["[1", 2],
    ["[", 1],
    ['{"a":1,}', 7],
    ['{"a" 1}', 5],
    ["{a:1}", 1],
    ['{"a":1 "b":2}', 7],
    ['{"a":}', 5],
    ['{"a', 3],
    ["{", 1],
    ["tru", 3],
    ["nul!", 3],
    ["fals", 4],
    ["-", 0],
    ["01", 1],
    ["1.", 1],
    ["[] x", 3],
    ["﻿[]", 0],
  ];
  for (const [text, offset] of cases) {
    test(`${JSON.stringify(text)} fails at ${offset}`, () => {
      expect(() => JSON.parse(text)).toThrow();
      expect(jsonSyntaxErrorAt(text)).toBe(offset);
    });
  }
});

describe("jsonSyntaxErrorAt — deep nesting", () => {
  const depth = 200_000;

  test("unterminated deep arrays fail at the end without exhausting the stack", () => {
    const text = "[".repeat(depth);
    expect(jsonSyntaxErrorAt(text)).toBe(depth);
  });

  test("deep objects with a bad value fail at that value", () => {
    const text = `${'{"a":'.repeat(depth)}x`;
    expect(jsonSyntaxErrorAt(text)).toBe(depth * 5);
  });

  test("deeply nested valid input is accepted", () => {
    const text = `${"[".repeat(depth)}${"]".repeat(depth)}`;
    expect(jsonSyntaxErrorAt(text)).toBeNull();
  });

  test("a mismatched closer deep inside fails at the closer", () => {
    const text = `${"[".repeat(depth)}}`;
    expect(jsonSyntaxErrorAt(text)).toBe(depth);
  });
});

describe("describeJsonPosition", () => {
  test("single line counts columns from 1", () => {
    expect(describeJsonPosition("abc", 0)).toBe("line 1, column 1");
    expect(describeJsonPosition("abc", 2)).toBe("line 1, column 3");
  });
  test("counts lines and restarts columns after a newline", () => {
    expect(describeJsonPosition("[\n  {\n    x", 10)).toBe("line 3, column 5");
  });
  test("offset right after a newline is column 1", () => {
    expect(describeJsonPosition("[\nx", 2)).toBe("line 2, column 1");
  });
});
