import type { ZodError } from "zod";
import { InvalidInputError } from "../../errors.ts";

export function zodIssuesToInvalidInput(err: ZodError): InvalidInputError {
  return new InvalidInputError("schema validation failed", {
    issues: err.issues,
  });
}
