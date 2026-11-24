// Error text: the Rust modules reject with Chinese strings while the JS side may reject with an Error, so a readable reason is taken out of either.

/** Turns whatever was caught into one sentence for the user. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}
