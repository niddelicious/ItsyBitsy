export function errorDetails(error: unknown): Error & { status?: number; code?: number | string } {
  if (error instanceof Error) return error;
  return new Error(String(error));
}
