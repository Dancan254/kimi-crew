export class CrewError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly category: "transport" | "authentication" | "model" | "tool" | "verification" | "policy" | "timeout" | "worker_crash" | "conflict" | "validation" = "validation",
  ) {
    super(message);
    this.name = "CrewError";
  }
}

export class ConflictError extends CrewError {
  constructor(message: string) {
    super(message, "CONFLICT", "conflict");
    this.name = "ConflictError";
  }
}

export class PolicyError extends CrewError {
  constructor(message: string) {
    super(message, "POLICY_DENIED", "policy");
    this.name = "PolicyError";
  }
}

export class ValidationError extends CrewError {
  constructor(message: string) {
    super(message, "VALIDATION_FAILED", "validation");
    this.name = "ValidationError";
  }
}
