import { PolicyError, ValidationError } from "./errors.js";

export const REDACTED = "[REDACTED]";

export interface RepositoryPolicy {
  allowedRepositories?: readonly string[];
}

export interface PathPolicy {
  writablePaths?: readonly string[];
}

const PRIVATE_KEY_NAMES = new Set([
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "private.key",
  "private.pem",
]);

const PRIVATE_KEY_EXTENSIONS = [
  ".key",
  ".pem",
  ".p12",
  ".pfx",
  ".ppk",
  ".jks",
  ".keystore",
];

function repositoryList(policy: RepositoryPolicy | readonly string[]): readonly string[] {
  return Array.isArray(policy) ? policy : (policy as RepositoryPolicy).allowedRepositories ?? [];
}

function pathList(policy: PathPolicy | readonly string[]): readonly string[] {
  return Array.isArray(policy) ? policy : (policy as PathPolicy).writablePaths ?? [];
}

export function isRepositoryAllowed(
  repository: string,
  policy: RepositoryPolicy | readonly string[] = [],
): boolean {
  if (repository.length === 0 || repository !== repository.trim()) {
    return false;
  }
  return repositoryList(policy).includes(repository);
}

export function assertRepositoryAllowed(
  repository: string,
  policy: RepositoryPolicy | readonly string[] = [],
): void {
  if (!isRepositoryAllowed(repository, policy)) {
    throw new PolicyError(`Repository is not allowed: ${repository}`);
  }
}

function validateRelativePath(path: string): string {
  if (path.length === 0 || path.includes("\0")) {
    throw new ValidationError("Repository path must be a non-empty string without NUL bytes");
  }

  const slashed = path.replaceAll("\\", "/");
  if (
    slashed.startsWith("/") ||
    /^[A-Za-z]:/u.test(slashed) ||
    slashed.startsWith("~")
  ) {
    throw new PolicyError(`Absolute repository paths are not allowed: ${path}`);
  }

  return slashed;
}

export function normalizeRepositoryPath(path: string): string {
  const slashed = validateRelativePath(path);
  const normalized: string[] = [];

  for (const segment of slashed.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      throw new PolicyError(`Path traversal is not allowed: ${path}`);
    }
    normalized.push(segment);
  }

  if (normalized.length === 0) {
    throw new ValidationError("Repository path must identify a file or directory");
  }

  const result = normalized.join("/");
  if (isSensitivePath(result)) {
    throw new PolicyError(`Sensitive repository path is not allowed: ${path}`);
  }
  return result;
}

export function isSensitivePath(path: string): boolean {
  const segments = path.replaceAll("\\", "/").toLowerCase().split("/");
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === undefined) {
      continue;
    }
    if (
      segment === ".git" ||
      segment === ".env" ||
      segment === ".envrc" ||
      segment.startsWith(".env.") ||
      PRIVATE_KEY_NAMES.has(segment) ||
      PRIVATE_KEY_EXTENSIONS.some((extension) => segment.endsWith(extension))
    ) {
      return true;
    }
    if (segment === ".github" && segments[index + 1] === "workflows") {
      return true;
    }
  }
  return false;
}

function normalizeAllowRule(rule: string): string {
  const slashed = validateRelativePath(rule);
  const trailingSlash = slashed.endsWith("/");
  const segments: string[] = [];
  for (const segment of slashed.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      throw new PolicyError(`Path traversal is not allowed in an allow rule: ${rule}`);
    }
    segments.push(segment);
  }
  if (segments.length === 0) {
    throw new ValidationError("A writable path rule must not be empty");
  }
  return `${segments.join("/")}${trailingSlash ? "/" : ""}`;
}

function escapeRegexCharacter(character: string): string {
  return /[\\^$.|+()[\]{}]/u.test(character) ? `\\${character}` : character;
}

function allowRuleMatches(path: string, rawRule: string): boolean {
  const rule = normalizeAllowRule(rawRule);
  if (rule.endsWith("/")) {
    return path.startsWith(rule);
  }
  if (!/[*?]/u.test(rule)) {
    return path === rule || path.startsWith(`${rule}/`);
  }

  let expression = "^";
  for (let index = 0; index < rule.length; index += 1) {
    const character = rule[index];
    if (character === "*") {
      if (rule[index + 1] === "*") {
        index += 1;
        if (rule[index + 1] === "/") {
          index += 1;
          expression += "(?:.*/)?";
        } else {
          expression += ".*";
        }
      } else {
        expression += "[^/]*";
      }
    } else if (character === "?") {
      expression += "[^/]";
    } else if (character !== undefined) {
      expression += escapeRegexCharacter(character);
    }
  }
  expression += "$";
  return new RegExp(expression, "u").test(path);
}

export function isPathAllowed(
  path: string,
  policy: PathPolicy | readonly string[] = [],
): boolean {
  let normalized: string;
  try {
    normalized = normalizeRepositoryPath(path);
    const rules = pathList(policy);
    return rules.some((rule) => allowRuleMatches(normalized, rule));
  } catch (error) {
    if (error instanceof PolicyError || error instanceof ValidationError) {
      return false;
    }
    throw error;
  }
}

export function assertPathAllowed(
  path: string,
  policy: PathPolicy | readonly string[] = [],
): void {
  if (!isPathAllowed(path, policy)) {
    throw new PolicyError(`Repository path is not allowed: ${path}`);
  }
}

function redactPattern(value: string, pattern: RegExp): string {
  return value.replace(pattern, REDACTED);
}

export function redactSecrets(value: string, configuredSecrets: readonly string[] = []): string {
  let redacted = value;

  const secrets = [...new Set(configuredSecrets.filter((secret) => secret.length > 0))]
    .sort((left, right) => right.length - left.length);
  for (const secret of secrets) {
    redacted = redacted.split(secret).join(REDACTED);
  }

  redacted = redactPattern(
    redacted,
    /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/giu,
  );

  const tokenPatterns = [
    /github_pat_[A-Za-z0-9_]{20,255}/gu,
    /gh[pousr]_[A-Za-z0-9]{20,255}/gu,
    /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/gu,
    /\bxox[baprs]-[A-Za-z0-9-]{10,255}\b/gu,
    /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,255}\b/gu,
    /\bAIza[A-Za-z0-9_-]{30,60}\b/gu,
    /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,255}\b/gu,
    /\bnpm_[A-Za-z0-9]{20,255}\b/gu,
    /\bpypi-[A-Za-z0-9_-]{20,255}\b/gu,
    /\bglpat-[A-Za-z0-9_-]{20,255}\b/gu,
    /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/gu,
  ];
  for (const pattern of tokenPatterns) {
    redacted = redactPattern(redacted, pattern);
  }

  redacted = redacted.replace(
    /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/giu,
    (_match, scheme: string) => `${scheme} ${REDACTED}`,
  );
  redacted = redacted.replace(
    /(\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|aws[_-]?secret[_-]?access[_-]?key|password|secret|token)\b\s*[:=]\s*)(["']?)[A-Za-z0-9_./+\-=]{4,}\2/giu,
    (_match, prefix: string, quote: string) => `${prefix}${quote}${REDACTED}${quote}`,
  );

  return redacted;
}
