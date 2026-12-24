/** Error carrying a stable machine-readable code. */
export class NexusError extends Error {
  code: string;
  detail: unknown;
  constructor(code: string, message: string, detail?: unknown) {
    super(message);
    this.name = "NexusError";
    this.code = code;
    this.detail = detail;
  }
}
