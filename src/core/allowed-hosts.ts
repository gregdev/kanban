// Host/Origin allow-list rules for the runtime request gate.
//
// With nothing configured the runtime accepts only its own bind endpoint, which
// is what keeps DNS-rebinding and cross-origin requests away from a runtime that
// is normally reachable only on loopback. A reverse proxy or tunnel in front of
// it sees a different `Host` header (and the browser sends a matching `Origin`),
// so those public names have to be opted in explicitly - never by pattern
// matching the request, which would accept any host an attacker can point at the
// box.
//
// Entries come from `KANBAN_ALLOWED_HOSTS` (comma-separated) and the global
// runtime config's `allowedHosts` array. Accepted forms:
//
//   kanban.example.com            host without a port (a browser omits `:443`)
//   kanban.example.com:8443       host and port
//   *.example.com                 any subdomain of example.com
//   https://kanban.example.com    same, with the Origin scheme pinned
//
// A bare entry matches either scheme in an `Origin` header; add the scheme when
// the public origin should only be reachable over TLS. A bare `*` is never
// accepted: an allow-list that matches every host defeats the gate this exists
// to provide.
export type AllowedHostScheme = "http" | "https";

export interface AllowedHostRule {
	/** Lowercase hostname, or a `*.suffix` wildcard matching its subdomains. */
	host: string;
	/** Port the rule requires; `null` requires a Host without a port. */
	port: number | null;
	/** Scheme an Origin must use; `null` accepts both http and https. */
	scheme: AllowedHostScheme | null;
}

/** Env var holding the comma-separated allow-list. */
export const ALLOWED_HOSTS_ENV_VAR = "KANBAN_ALLOWED_HOSTS";

// Hostnames only: dot-separated labels of letters, digits, `_` and `-`, or a
// `*.` prefix for a wildcard. Deliberately stricter than the Host header spec so
// a typo cannot turn into a rule that matches something unexpected.
const HOST_NAME_PATTERN = /^(?:\*\.)?[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?)*$/u;
const IPV6_HOST_PATTERN = /^\[[0-9a-f:.]+\]$/u;
const SCHEME_PREFIX_PATTERN = /^(https?):\/\//u;

interface HostAndPort {
	host: string;
	port: number | null;
}

function parsePort(host: string, rawPort: string): HostAndPort | null {
	if (!/^\d+$/u.test(rawPort)) {
		return null;
	}
	const port = Number.parseInt(rawPort, 10);
	if (port < 1 || port > 65535) {
		return null;
	}
	return { host, port };
}

/**
 * Split a `host`/`host:port` value. Bracketed IPv6 literals keep their
 * brackets (`[::1]:3484`), which is the form a Host header and `URL#host` use.
 * An unbracketed value with more than one colon is not a form we accept, so it
 * is rejected rather than silently matching nothing.
 */
export function splitHostAndPort(value: string): HostAndPort | null {
	const normalized = value.trim().toLowerCase();
	if (!normalized) {
		return null;
	}
	if (normalized.startsWith("[")) {
		const close = normalized.indexOf("]");
		if (close === -1) {
			return null;
		}
		const host = normalized.slice(0, close + 1);
		const rest = normalized.slice(close + 1);
		if (!rest) {
			return { host, port: null };
		}
		return rest.startsWith(":") ? parsePort(host, rest.slice(1)) : null;
	}
	const firstColon = normalized.indexOf(":");
	if (firstColon === -1) {
		return { host: normalized, port: null };
	}
	if (normalized.indexOf(":", firstColon + 1) !== -1) {
		return null;
	}
	return parsePort(normalized.slice(0, firstColon), normalized.slice(firstColon + 1));
}

/**
 * Parse one allow-list entry. Returns `null` for anything we refuse to guess at
 * (a bare `*`, a path, a non-http scheme, a malformed port).
 */
export function parseAllowedHostRule(raw: string): AllowedHostRule | null {
	let rest = raw.trim().toLowerCase();
	if (!rest) {
		return null;
	}

	let scheme: AllowedHostScheme | null = null;
	const schemeMatch = SCHEME_PREFIX_PATTERN.exec(rest);
	if (schemeMatch) {
		scheme = schemeMatch[1] === "https" ? "https" : "http";
		rest = rest.slice(schemeMatch[0].length);
	} else if (rest.includes("://")) {
		// `ws://`, `file://`, ... are not origins a browser sends here.
		return null;
	}

	// Tolerate a trailing slash so a URL pasted from the address bar still works,
	// but nothing else that implies a path.
	if (rest.endsWith("/")) {
		rest = rest.slice(0, -1);
	}
	if (!rest || rest.includes("/") || rest.includes("?") || rest.includes("#") || rest.includes("@")) {
		return null;
	}

	const hostAndPort = splitHostAndPort(rest);
	if (!hostAndPort) {
		return null;
	}
	if (!HOST_NAME_PATTERN.test(hostAndPort.host) && !IPV6_HOST_PATTERN.test(hostAndPort.host)) {
		return null;
	}
	return { host: hostAndPort.host, port: hostAndPort.port, scheme };
}

function toRawEntries(value: unknown): string[] {
	if (typeof value === "string") {
		return value.split(",");
	}
	if (Array.isArray(value)) {
		return value.filter((entry): entry is string => typeof entry === "string");
	}
	return [];
}

/**
 * Parse a configured allow-list: a comma-separated string (the env var) or an
 * array (the config file). Invalid entries are skipped and reported through
 * `onInvalidEntry` so a typo surfaces instead of turning into an opaque 403.
 */
export function parseAllowedHostRules(
	value: unknown,
	options: { onInvalidEntry?: (entry: string) => void } = {},
): AllowedHostRule[] {
	const rules: AllowedHostRule[] = [];
	for (const raw of toRawEntries(value)) {
		const trimmed = raw.trim();
		if (!trimmed) {
			continue;
		}
		const rule = parseAllowedHostRule(trimmed);
		if (rule) {
			rules.push(rule);
		} else {
			options.onInvalidEntry?.(trimmed);
		}
	}
	return dedupeAllowedHostRules(rules);
}

/** The `Host` header form of a rule (no scheme), e.g. `kanban.example.com:8443`. */
export function formatAllowedHostHeaderValue(rule: AllowedHostRule): string {
	return rule.port === null ? rule.host : `${rule.host}:${rule.port}`;
}

/** Canonical text form, which is also what gets persisted to the config file. */
export function formatAllowedHostRule(rule: AllowedHostRule): string {
	const hostPart = formatAllowedHostHeaderValue(rule);
	return rule.scheme === null ? hostPart : `${rule.scheme}://${hostPart}`;
}

/** Order-sensitive comparison of two normalized allow-lists. */
export function areAllowedHostsEqual(left: readonly string[], right: readonly string[]): boolean {
	if (left.length !== right.length) {
		return false;
	}
	return left.every((entry, index) => entry === right[index]);
}

export function dedupeAllowedHostRules(rules: readonly AllowedHostRule[]): AllowedHostRule[] {
	const seen = new Set<string>();
	const deduped: AllowedHostRule[] = [];
	for (const rule of rules) {
		const key = formatAllowedHostRule(rule);
		if (seen.has(key)) {
			continue;
		}
		seen.add(key);
		deduped.push(rule);
	}
	return deduped;
}

/**
 * Normalize a configured list for persistence: lowercased, deduped, invalid
 * entries dropped. `null`/`undefined`/an empty list all mean "nothing extra".
 */
export function normalizeAllowedHosts(
	value: unknown,
	options: { onInvalidEntry?: (entry: string) => void } = {},
): string[] {
	return parseAllowedHostRules(value, options).map(formatAllowedHostRule);
}

/** Build a rule from an already-resolved host/port instead of parsing text. */
export function createAllowedHostRule(input: {
	host: string;
	port: number | null;
	scheme: AllowedHostScheme | null;
}): AllowedHostRule {
	return { host: input.host.trim().toLowerCase(), port: input.port, scheme: input.scheme };
}

function matchesRule(rule: AllowedHostRule, hostAndPort: HostAndPort): boolean {
	if (rule.port !== hostAndPort.port) {
		return false;
	}
	if (rule.host.startsWith("*.")) {
		// `*.example.com` covers every subdomain at any depth, but not the apex.
		return hostAndPort.host.endsWith(rule.host.slice(1));
	}
	return rule.host === hostAndPort.host;
}

/** Whether a raw `Host` header value is covered by the allow-list. */
export function matchesAllowedHost(rules: readonly AllowedHostRule[], hostHeader: string): boolean {
	const hostAndPort = splitHostAndPort(hostHeader);
	if (!hostAndPort) {
		return false;
	}
	return rules.some((rule) => matchesRule(rule, hostAndPort));
}

function resolveScheme(protocol: string): AllowedHostScheme | null {
	if (protocol === "https:") {
		return "https";
	}
	if (protocol === "http:") {
		return "http";
	}
	return null;
}

/**
 * Whether an `Origin` header is covered by the allow-list. A rule's pinned
 * scheme has to match, so an `https` public origin cannot be exercised by an
 * `http` page (or the reverse). `URL` normalizes away a default port, so
 * `https://host:443` and `https://host` compare equal - they are one origin.
 */
export function matchesAllowedOrigin(rules: readonly AllowedHostRule[], originHeader: string): boolean {
	const trimmed = originHeader.trim();
	if (!trimmed) {
		return false;
	}
	let url: URL;
	try {
		url = new URL(trimmed);
	} catch {
		return false;
	}
	const scheme = resolveScheme(url.protocol);
	if (scheme === null) {
		return false;
	}
	const hostAndPort = splitHostAndPort(url.host);
	if (!hostAndPort) {
		return false;
	}
	return rules.some((rule) => (rule.scheme === null || rule.scheme === scheme) && matchesRule(rule, hostAndPort));
}
