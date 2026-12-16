import { describe, expect, test } from "bun:test";
import {
  AlreadyExistsError,
  DocNotFoundError,
  ERROR_CODES,
  EmbedderError,
  FolderNotEmptyError,
  InvalidBodyError,
  InvalidInputError,
  InvalidPathError,
  InvalidQueryError,
  OBError,
  PatchAmbiguousError,
  PatchNoMatchError,
  PayloadTooLargeError,
  PdfExtractionError,
  UnsupportedMediaTypeError,
  VaultNotFoundError,
} from "../../src/errors.ts";
import { HTTP_STATUS, mapErrorToHttp } from "../../src/http/errors.ts";

describe("mapErrorToHttp", () => {
  test("VaultNotFoundError → 404 vault_not_found", () => {
    const env = mapErrorToHttp(new VaultNotFoundError("v"));
    expect(env.status).toBe(404);
    expect(env.body.error.code).toBe("vault_not_found");
    expect(env.body.error.details).toEqual({ slug: "v" });
  });

  test("DocNotFoundError → 404 not_found", () => {
    const env = mapErrorToHttp(new DocNotFoundError("p"));
    expect(env.status).toBe(404);
    expect(env.body.error.code).toBe("not_found");
  });

  test("InvalidPathError → 400 invalid_path", () => {
    const env = mapErrorToHttp(new InvalidPathError("p", "r"));
    expect(env.status).toBe(400);
    expect(env.body.error.code).toBe("invalid_path");
  });

  test("InvalidInputError → 400 invalid_input", () => {
    const env = mapErrorToHttp(new InvalidInputError("m"));
    expect(env.status).toBe(400);
    expect(env.body.error.code).toBe("invalid_input");
  });

  test("InvalidBodyError → 400 invalid_body", () => {
    expect(mapErrorToHttp(new InvalidBodyError("m")).body.error.code).toBe("invalid_body");
  });

  test("InvalidQueryError → 400 invalid_query", () => {
    expect(mapErrorToHttp(new InvalidQueryError("m")).body.error.code).toBe("invalid_query");
  });

  test("UnsupportedMediaTypeError → 415", () => {
    const env = mapErrorToHttp(new UnsupportedMediaTypeError("m"));
    expect(env.status).toBe(415);
    expect(env.body.error.code).toBe("unsupported_media_type");
  });

  test("PatchNoMatchError → 409 patch_no_match with editIndex", () => {
    const env = mapErrorToHttp(new PatchNoMatchError(2));
    expect(env.status).toBe(409);
    expect(env.body.error.code).toBe("patch_no_match");
    expect(env.body.error.details).toEqual({ editIndex: 2 });
  });

  test("PatchAmbiguousError → 409 patch_ambiguous with editIndex + occurrences", () => {
    const env = mapErrorToHttp(new PatchAmbiguousError(1, 4));
    expect(env.status).toBe(409);
    expect(env.body.error.code).toBe("patch_ambiguous");
    expect(env.body.error.details).toEqual({ editIndex: 1, occurrences: 4 });
  });

  test("FolderNotEmptyError → 409 folder_not_empty with path", () => {
    const env = mapErrorToHttp(new FolderNotEmptyError("notes/full"));
    expect(env.status).toBe(409);
    expect(env.body.error.code).toBe("folder_not_empty");
    expect(env.body.error.details).toEqual({ path: "notes/full" });
  });

  test("AlreadyExistsError → 409 already_exists with path", () => {
    const env = mapErrorToHttp(new AlreadyExistsError("notes/b.md"));
    expect(env.status).toBe(409);
    expect(env.body.error.code).toBe("already_exists");
    expect(env.body.error.details).toEqual({ path: "notes/b.md" });
  });

  test("EmbedderError → 502 embedder_failed with requestId and a fixed message", () => {
    const logged: Record<string, unknown>[] = [];
    const logger = { error: (_m: string, f?: Record<string, unknown>) => logged.push(f ?? {}) };
    const env = mapErrorToHttp(new EmbedderError("provider down: SECRET"), "rid-1", logger);
    expect(env.status).toBe(502);
    expect(env.body.error).toEqual({
      code: "embedder_failed",
      message: "the embedding provider failed",
      details: { requestId: "rid-1" },
    });
    expect(logged).toEqual([
      { requestId: "rid-1", code: "embedder_failed", error: "provider down: SECRET" },
    ]);
  });

  test("PayloadTooLargeError → 413 payload_too_large with the limit", () => {
    const env = mapErrorToHttp(new PayloadTooLargeError(10));
    expect(env.status).toBe(413);
    expect(env.body.error).toEqual({
      code: "payload_too_large",
      message: "request body exceeds 10 bytes",
      details: { limit: 10 },
    });
  });

  test("PdfExtractionError → 422 extraction_failed", () => {
    const env = mapErrorToHttp(new PdfExtractionError("bad pdf"));
    expect(env.status).toBe(422);
    expect(env.body.error.code).toBe("extraction_failed");
  });

  test("any other Error → 500 internal with requestId", () => {
    const env = mapErrorToHttp(new Error("kaboom"), "abc-123");
    expect(env.status).toBe(500);
    expect(env.body.error.code).toBe("internal");
    expect(env.body.error.details).toEqual({ requestId: "abc-123" });
    expect(env.body.error.message).toBe("internal server error");
  });

  test("non-Error thrown value → 500 internal", () => {
    const env = mapErrorToHttp("string error");
    expect(env.status).toBe(500);
    expect(env.body.error.code).toBe("internal");
    expect(env.body.error.details).toBeUndefined();
  });
});

describe("HTTP_STATUS", () => {
  test("gives every code in the closed set exactly one status, as the spec's table does", () => {
    expect(Object.keys(HTTP_STATUS).sort()).toEqual([...ERROR_CODES].sort());
    expect(HTTP_STATUS).toEqual({
      invalid_input: 400,
      invalid_path: 400,
      invalid_body: 400,
      invalid_query: 400,
      vault_not_found: 404,
      not_found: 404,
      patch_no_match: 409,
      patch_ambiguous: 409,
      folder_not_empty: 409,
      already_exists: 409,
      payload_too_large: 413,
      unsupported_media_type: 415,
      extraction_failed: 422,
      internal: 500,
      embedder_failed: 502,
    });
  });

  test("an OBError with the internal code keeps its text out of the response", () => {
    const env = mapErrorToHttp(new OBError("/data/vaults/v/x.md"), "rid");
    expect(env).toEqual({
      status: 500,
      body: {
        error: {
          code: "internal",
          message: "internal server error",
          details: { requestId: "rid" },
        },
      },
    });
  });
});
