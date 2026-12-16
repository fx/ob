import { afterAll, beforeEach, expect } from "bun:test";
import { removeTempDirs } from "./helpers/tmp.ts";

beforeEach(() => {
  expect.hasAssertions();
});

afterAll(removeTempDirs);
