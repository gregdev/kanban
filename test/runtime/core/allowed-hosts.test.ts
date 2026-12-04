import { describe, expect, it } from "vitest";

import {
	areAllowedHostsEqual,
	createAllowedHostRule,
	formatAllowedHostRule,
	matchesAllowedHost,
	matchesAllowedOrigin,
	normalizeAllowedHosts,
	parseAllowedHostRule,
	parseAllowedHostRules,
} from "../../../src/core/allowed-hosts";

describe("parseAllowedHostRule", () => {
	it("normalises case and surrounding whitespace", () => {
		expect(parseAllowedHostRule("  Kanban.Example.COM  ")).toEqual({
			host: "kanban.example.com",
			port: null,
			scheme: null,
		});
	});

	it("keeps the port when the entry carries one", () => {
		expect(parseAllowedHostRule("kanban.example.com:8443")).toEqual({
			host: "kanban.example.com",
			port: 8443,
			scheme: null,
		});
	});

	it("accepts an optional scheme and a trailing slash", () => {
		expect(parseAllowedHostRule("https://kanban.example.com/")).toEqual({
			host: "kanban.example.com",
			port: null,
			scheme: "https",
		});
		expect(parseAllowedHostRule("http://kanban.example.com:8080")).toEqual({
			host: "kanban.example.com",
			port: 8080,
			scheme: "http",
		});
	});

	it("accepts a bracketed IPv6 literal", () => {
		expect(parseAllowedHostRule("[::1]:3484")).toEqual({ host: "[::1]", port: 3484, scheme: null });
	});

	it("rejects a bare wildcard", () => {
		expect(parseAllowedHostRule("*")).toBeNull();
		expect(parseAllowedHostRule("*:3484")).toBeNull();
	});

	it("rejects paths, other schemes, and malformed ports", () => {
		expect(parseAllowedHostRule("kanban.example.com/path")).toBeNull();
		expect(parseAllowedHostRule("ws://kanban.example.com")).toBeNull();
		expect(parseAllowedHostRule("kanban.example.com:")).toBeNull();
		expect(parseAllowedHostRule("kanban.example.com:0")).toBeNull();
		expect(parseAllowedHostRule("kanban.example.com:70000")).toBeNull();
		expect(parseAllowedHostRule("kanban.example.com:abc")).toBeNull();
		expect(parseAllowedHostRule("")).toBeNull();
	});
});

describe("parseAllowedHostRules", () => {
	it("parses a comma-separated env-style string and drops blanks", () => {
		expect(parseAllowedHostRules("a.example.com, , b.example.com:8443").map(formatAllowedHostRule)).toEqual([
			"a.example.com",
			"b.example.com:8443",
		]);
	});

	it("parses a config-file array and dedupes", () => {
		expect(parseAllowedHostRules(["A.example.com", "a.example.com"]).map(formatAllowedHostRule)).toEqual([
			"a.example.com",
		]);
	});

	it("reports invalid entries to the caller", () => {
		const invalid: string[] = [];
		parseAllowedHostRules("*", { onInvalidEntry: (entry) => invalid.push(entry) });
		expect(invalid).toEqual(["*"]);
	});

	it("treats a non-string, non-array value as empty", () => {
		expect(parseAllowedHostRules(undefined)).toEqual([]);
		expect(parseAllowedHostRules(42)).toEqual([]);
	});
});

describe("normalizeAllowedHosts", () => {
	it("returns canonical text for persistence", () => {
		expect(normalizeAllowedHosts(["Kanban.Example.com:8443", "https://Other.Example.com", "*"])).toEqual([
			"kanban.example.com:8443",
			"https://other.example.com",
		]);
	});
});

describe("matchesAllowedHost", () => {
	const rules = parseAllowedHostRules("kanban.example.com, kanban.example.com:8443, *.tunnel.example");

	it("matches an exact host and an exact host:port rule", () => {
		expect(matchesAllowedHost(rules, "kanban.example.com")).toBe(true);
		expect(matchesAllowedHost(rules, "kanban.example.com:8443")).toBe(true);
	});

	it("does not let a port-less rule match an explicit port", () => {
		expect(matchesAllowedHost(rules, "kanban.example.com:443")).toBe(false);
	});

	it("matches subdomains for a wildcard rule only", () => {
		expect(matchesAllowedHost(rules, "kanban.tunnel.example")).toBe(true);
		expect(matchesAllowedHost(rules, "a.kanban.tunnel.example")).toBe(true);
		expect(matchesAllowedHost(rules, "tunnel.example")).toBe(false);
		expect(matchesAllowedHost(rules, "nottunnel.example")).toBe(false);
	});
});

describe("matchesAllowedOrigin", () => {
	it("requires the pinned scheme", () => {
		const rules = parseAllowedHostRules("https://kanban.example.com");
		expect(matchesAllowedOrigin(rules, "https://kanban.example.com")).toBe(true);
		expect(matchesAllowedOrigin(rules, "http://kanban.example.com")).toBe(false);
	});

	it("accepts either scheme when the entry has none", () => {
		const rules = parseAllowedHostRules("kanban.example.com");
		expect(matchesAllowedOrigin(rules, "https://kanban.example.com")).toBe(true);
		expect(matchesAllowedOrigin(rules, "http://kanban.example.com")).toBe(true);
	});

	it("rejects other origins, schemes, and unparsable values", () => {
		const rules = parseAllowedHostRules("https://kanban.example.com");
		expect(matchesAllowedOrigin(rules, "https://evil.example.com")).toBe(false);
		expect(matchesAllowedOrigin(rules, "ws://kanban.example.com")).toBe(false);
		expect(matchesAllowedOrigin(rules, "null")).toBe(false);
		expect(matchesAllowedOrigin(rules, "")).toBe(false);
	});
});

describe("rule helpers", () => {
	it("formats a built rule like a parsed one", () => {
		expect(formatAllowedHostRule(createAllowedHostRule({ host: "Local.Example", port: 3484, scheme: "http" }))).toBe(
			"http://local.example:3484",
		);
	});

	it("compares normalized allow-lists in order", () => {
		expect(areAllowedHostsEqual(["a.example.com"], ["a.example.com"])).toBe(true);
		expect(areAllowedHostsEqual(["a.example.com"], ["b.example.com"])).toBe(false);
		expect(areAllowedHostsEqual(["a.example.com", "b.example.com"], ["b.example.com", "a.example.com"])).toBe(false);
		expect(areAllowedHostsEqual([], [])).toBe(true);
	});
});
