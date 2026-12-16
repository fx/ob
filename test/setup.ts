import { afterAll, beforeEach, expect } from "bun:test";
import { isolateTmpdir, removeTempDirs } from "./helpers/tmp.ts";

const isolated = isolateTmpdir();

beforeEach(() => {
  expect.hasAssertions();
});

afterAll(() => {
  removeTempDirs();
  isolated.release();
});
