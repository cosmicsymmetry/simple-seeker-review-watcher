export function log(message: string, now: () => Date = () => new Date()): void {
  console.log(`${now().toISOString()} ${message}`);
}

export function errorDescription(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`.slice(0, 500);
  return String(error).slice(0, 500);
}

export const CODE_NEEDED_TITLE = "Seeker Review Watch: sign-in code needed";

export function codeNeededBody(email: string | undefined): string {
  return (
    `The publisher portal emailed a 6-digit sign-in code to ${email || "the portal account"}. ` +
    "Reply here with the code to resume review alerts. Send /login for a new code."
  );
}
