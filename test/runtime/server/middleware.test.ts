import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { dirname } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import { clearInvalidAllowedHostEntryWarnings } from "../../../src/config/allowed-hosts";
import { clearCachedConfigFile } from "../../../src/config/cached-config-file";
import { getRuntimeGlobalConfigPath } from "../../../src/config/runtime-paths";
import type { AllowedHostRule } from "../../../src/core/allowed-hosts";
import {
	formatAllowedHostHeaderValue,
	formatAllowedHostRule,
	parseAllowedHostRules,
} from "../../../src/core/allowed-hosts";
import {
	DEFAULT_KANBAN_RUNTIME_PORT,
	getKanbanRuntimeOrigin,
	getKanbanRuntimePort,
} from "../../../src/core/runtime-endpoint";
import { evaluateCors, evaluateHost, getAllowedHostRules, handleSocketUpgrade } from "../../../src/server/middleware";
import { createTempDir } from "../../utilities/temp-dir";

// The gate reads the global config file for `allowedHosts`, so every test runs
// against an empty temporary HOME instead of the developer's real config.
const tempHome = createTempDir("kanban-middleware-");
const previousHome = process.env.HOME;
const previousUserProfile = process.env.USERPROFILE;
const previousAllowedHostsEnv = process.env.KANBAN_ALLOWED_HOSTS;

function writeGlobalConfig(payload: Record<string, unknown>): void {
	const configPath = getRuntimeGlobalConfigPath();
	mkdirSync(dirname(configPath), { recursive: true });
	writeFileSync(configPath, JSON.stringify(payload, null, 2), "utf8");
	clearCachedConfigFile();
}

function rulesFrom(input: string): AllowedHostRule[] {
	return parseAllowedHostRules(input);
}

/** The `Host` header values the gate currently accepts. */
function allowedHostHeaderValues(): string[] {
	return getAllowedHostRules().map(formatAllowedHostHeaderValue);
}

function firstAllowedHostHeader(): string {
	const [rule] = getAllowedHostRules();
	if (!rule || rule.port === null) {
		throw new Error("Expected the built-in allow-list to contain a host:port rule.");
	}
	return `${rule.host}:${rule.port}`;
}

function makeFakeRequest(headers: Partial<IncomingMessage["headers"]>, method = "GET"): IncomingMessage {
	return { method, headers } as IncomingMessage;
}

beforeEach(() => {
	process.env.HOME = tempHome.path;
	process.env.USERPROFILE = tempHome.path;
	delete process.env.KANBAN_ALLOWED_HOSTS;
	// Each test starts from "no config file at all", not from the previous test's.
	rmSync(getRuntimeGlobalConfigPath(), { force: true });
	clearCachedConfigFile();
	clearInvalidAllowedHostEntryWarnings();
});

afterEach(() => {
	delete process.env.KANBAN_ALLOWED_HOSTS;
	clearCachedConfigFile();
});

afterAll(() => {
	if (previousHome === undefined) {
		delete process.env.HOME;
	} else {
		process.env.HOME = previousHome;
	}
	if (previousUserProfile === undefined) {
		delete process.env.USERPROFILE;
	} else {
		process.env.USERPROFILE = previousUserProfile;
	}
	if (previousAllowedHostsEnv !== undefined) {
		process.env.KANBAN_ALLOWED_HOSTS = previousAllowedHostsEnv;
	}
	tempHome.cleanup();
});

describe("getAllowedHostRules", () => {
	it("accepts exactly today's endpoints when nothing is configured", () => {
		// Regression: the allow-list is opt-in, so an unset env var and an empty
		// config must leave the historical localhost-only set untouched.
		expect(allowedHostHeaderValues()).toEqual([
			`localhost:${DEFAULT_KANBAN_RUNTIME_PORT}`,
			`127.0.0.1:${DEFAULT_KANBAN_RUNTIME_PORT}`,
		]);
		expect(evaluateHost({ hostHeader: "kanban.example.com", allowedHosts: getAllowedHostRules() })).toEqual({
			kind: "reject",
			host: "kanban.example.com",
		});
	});

	it("adds normalised entries from KANBAN_ALLOWED_HOSTS", () => {
		process.env.KANBAN_ALLOWED_HOSTS = "  Kanban.Example.COM , second.example.com:8443 ";
		expect(allowedHostHeaderValues()).toEqual([
			`localhost:${getKanbanRuntimePort()}`,
			`127.0.0.1:${getKanbanRuntimePort()}`,
			"kanban.example.com",
			"second.example.com:8443",
		]);
	});

	it("adds entries from the global config file's allowedHosts", () => {
		writeGlobalConfig({ allowedHosts: ["https://kanban.example.com", "kanban.example.com"] });
		expect(getAllowedHostRules().map(formatAllowedHostRule).slice(2)).toEqual([
			"https://kanban.example.com",
			"kanban.example.com",
		]);
	});

	it("merges the env var with the config file without duplicating entries", () => {
		writeGlobalConfig({ allowedHosts: ["kanban.example.com", "other.example.com"] });
		process.env.KANBAN_ALLOWED_HOSTS = "kanban.example.com";
		expect(allowedHostHeaderValues().slice(2)).toEqual(["kanban.example.com", "other.example.com"]);
	});

	it("drops invalid entries instead of accepting everything", () => {
		process.env.KANBAN_ALLOWED_HOSTS = "*, http://, kanban.example.com/path, ws://example.com";
		expect(allowedHostHeaderValues()).toEqual([
			`localhost:${getKanbanRuntimePort()}`,
			`127.0.0.1:${getKanbanRuntimePort()}`,
		]);
	});

	it("supports an explicit subdomain wildcard, which never covers the apex", () => {
		process.env.KANBAN_ALLOWED_HOSTS = "*.example.com";
		const allowedHosts = getAllowedHostRules();
		expect(evaluateHost({ hostHeader: "kanban.example.com", allowedHosts })).toEqual({ kind: "allow" });
		expect(evaluateHost({ hostHeader: "a.b.example.com", allowedHosts })).toEqual({ kind: "allow" });
		expect(evaluateHost({ hostHeader: "example.com", allowedHosts })).toEqual({
			kind: "reject",
			host: "example.com",
		});
		expect(evaluateHost({ hostHeader: "notexample.com", allowedHosts })).toEqual({
			kind: "reject",
			host: "notexample.com",
		});
	});
});

describe("evaluateHost", () => {
	const ALLOWED_HOSTS = rulesFrom("kanban.example.com, kanban.example.com:8443");

	it("rejects requests with no Host header", () => {
		expect(evaluateHost({ hostHeader: undefined, allowedHosts: ALLOWED_HOSTS })).toEqual({
			kind: "reject",
			host: null,
		});
	});

	it("rejects requests with an empty Host header", () => {
		expect(evaluateHost({ hostHeader: "", allowedHosts: ALLOWED_HOSTS })).toEqual({ kind: "reject", host: null });
	});

	it("allows a configured public host", () => {
		expect(evaluateHost({ hostHeader: "kanban.example.com", allowedHosts: ALLOWED_HOSTS })).toEqual({
			kind: "allow",
		});
		expect(evaluateHost({ hostHeader: "kanban.example.com:8443", allowedHosts: ALLOWED_HOSTS })).toEqual({
			kind: "allow",
		});
	});

	it("normalises Host header casing before comparing", () => {
		expect(evaluateHost({ hostHeader: "Kanban.Example.COM", allowedHosts: ALLOWED_HOSTS })).toEqual({
			kind: "allow",
		});
	});

	it("trims surrounding whitespace from the Host header", () => {
		expect(evaluateHost({ hostHeader: "  kanban.example.com  ", allowedHosts: ALLOWED_HOSTS })).toEqual({
			kind: "allow",
		});
	});

	it("rejects a configured host on a port that wasn't allowed", () => {
		expect(evaluateHost({ hostHeader: "kanban.example.com:9999", allowedHosts: ALLOWED_HOSTS })).toEqual({
			kind: "reject",
			host: "kanban.example.com:9999",
		});
		// A port-less entry does not cover an explicit port.
		expect(evaluateHost({ hostHeader: "kanban.example.com:80", allowedHosts: ALLOWED_HOSTS })).toEqual({
			kind: "reject",
			host: "kanban.example.com:80",
		});
	});

	it("rejects DNS rebinding attempts via a foreign Host header", () => {
		expect(evaluateHost({ hostHeader: "attacker.example.com:3484", allowedHosts: ALLOWED_HOSTS })).toEqual({
			kind: "reject",
			host: "attacker.example.com:3484",
		});
	});
});

describe("evaluateCors", () => {
	const LOCAL_ORIGIN = getKanbanRuntimeOrigin();
	// The built-in rules pin the runtime's own scheme, so an https Origin for the
	// plain-http endpoint stays rejected - that is the historical behaviour.
	const localRules = (): readonly AllowedHostRule[] => getAllowedHostRules();

	it("allows requests with no Origin header", () => {
		expect(evaluateCors({ method: "GET", originHeader: undefined, allowedHosts: localRules() })).toEqual({
			kind: "allow",
			origin: null,
		});
	});

	it("allows requests with an empty Origin header", () => {
		expect(evaluateCors({ method: "GET", originHeader: "", allowedHosts: localRules() })).toEqual({
			kind: "allow",
			origin: null,
		});
	});

	it("allows requests whose Origin matches the runtime origin", () => {
		expect(evaluateCors({ method: "POST", originHeader: LOCAL_ORIGIN, allowedHosts: localRules() })).toEqual({
			kind: "allow",
			origin: LOCAL_ORIGIN,
		});
	});

	it("rejects requests from a different origin", () => {
		expect(
			evaluateCors({ method: "POST", originHeader: "http://evil.example.com", allowedHosts: localRules() }),
		).toEqual({ kind: "reject", origin: "http://evil.example.com" });
	});

	it("rejects requests from the same host but a different port", () => {
		const otherPortOrigin = `http://127.0.0.1:${DEFAULT_KANBAN_RUNTIME_PORT + 1}`;
		expect(evaluateCors({ method: "GET", originHeader: otherPortOrigin, allowedHosts: localRules() })).toEqual({
			kind: "reject",
			origin: otherPortOrigin,
		});
	});

	it("rejects requests from the same host but a different scheme", () => {
		const httpsOrigin = `https://127.0.0.1:${DEFAULT_KANBAN_RUNTIME_PORT}`;
		expect(evaluateCors({ method: "GET", originHeader: httpsOrigin, allowedHosts: localRules() })).toEqual({
			kind: "reject",
			origin: httpsOrigin,
		});
	});

	it("allows a configured public origin over https", () => {
		const rules = rulesFrom("https://kanban.example.com");
		expect(evaluateCors({ method: "POST", originHeader: "https://kanban.example.com", allowedHosts: rules })).toEqual(
			{ kind: "allow", origin: "https://kanban.example.com" },
		);
	});

	it("rejects an http origin for a scheme-pinned https entry", () => {
		const rules = rulesFrom("https://kanban.example.com");
		const httpOrigin = "http://kanban.example.com";
		expect(evaluateCors({ method: "POST", originHeader: httpOrigin, allowedHosts: rules })).toEqual({
			kind: "reject",
			origin: httpOrigin,
		});
	});

	it("rejects an https origin for a scheme-pinned http entry", () => {
		const rules = rulesFrom("http://kanban.example.com");
		const httpsOrigin = "https://kanban.example.com";
		expect(evaluateCors({ method: "POST", originHeader: httpsOrigin, allowedHosts: rules })).toEqual({
			kind: "reject",
			origin: httpsOrigin,
		});
	});

	it("accepts either scheme for a scheme-less entry", () => {
		const rules = rulesFrom("kanban.example.com");
		expect(evaluateCors({ method: "GET", originHeader: "https://kanban.example.com", allowedHosts: rules })).toEqual({
			kind: "allow",
			origin: "https://kanban.example.com",
		});
		expect(evaluateCors({ method: "GET", originHeader: "http://kanban.example.com", allowedHosts: rules })).toEqual({
			kind: "allow",
			origin: "http://kanban.example.com",
		});
	});

	it("treats an explicit default port as the same origin", () => {
		const rules = rulesFrom("https://kanban.example.com");
		expect(
			evaluateCors({ method: "GET", originHeader: "https://kanban.example.com:443", allowedHosts: rules }),
		).toEqual({ kind: "allow", origin: "https://kanban.example.com:443" });
	});

	it("returns a preflight decision for OPTIONS from an allowed origin", () => {
		expect(evaluateCors({ method: "OPTIONS", originHeader: LOCAL_ORIGIN, allowedHosts: localRules() })).toEqual({
			kind: "preflight",
			origin: LOCAL_ORIGIN,
		});
	});

	it("rejects preflight from a disallowed origin", () => {
		expect(
			evaluateCors({ method: "OPTIONS", originHeader: "http://evil.example.com", allowedHosts: localRules() }),
		).toEqual({ kind: "reject", origin: "http://evil.example.com" });
	});

	it("allows OPTIONS without an Origin header (not a CORS preflight)", () => {
		expect(evaluateCors({ method: "OPTIONS", originHeader: undefined, allowedHosts: localRules() })).toEqual({
			kind: "allow",
			origin: null,
		});
	});
});

describe("handleSocketUpgrade", () => {
	it("passes through upgrades whose Host and Origin are both allowed", () => {
		const socket = new PassThrough();
		const request = makeFakeRequest({
			host: firstAllowedHostHeader(),
			origin: getKanbanRuntimeOrigin(),
		});
		const result = handleSocketUpgrade(request, socket);
		expect(result).toEqual({ end: false });
		expect(socket.destroyed).toBe(false);
	});

	it("passes through an upgrade on a configured public host", () => {
		process.env.KANBAN_ALLOWED_HOSTS = "kanban.example.com";
		const socket = new PassThrough();
		const request = makeFakeRequest({
			host: "kanban.example.com",
			origin: "https://kanban.example.com",
		});
		expect(handleSocketUpgrade(request, socket)).toEqual({ end: false });
		expect(socket.destroyed).toBe(false);
	});

	it("rejects an upgrade on a configured host from another origin", () => {
		process.env.KANBAN_ALLOWED_HOSTS = "kanban.example.com";
		const socket = new PassThrough();
		const written: Buffer[] = [];
		socket.on("data", (chunk) => {
			written.push(chunk as Buffer);
		});
		const request = makeFakeRequest({
			host: "kanban.example.com",
			origin: "https://evil.example.com",
		});
		const result = handleSocketUpgrade(request, socket);
		expect(result).toEqual({ end: true });
		expect(socket.destroyed).toBe(true);
		expect(Buffer.concat(written).toString("utf8")).toContain("HTTP/1.1 403 Forbidden");
	});

	it("rejects upgrades from a disallowed origin with a 403 status line", () => {
		const socket = new PassThrough();
		const written: Buffer[] = [];
		socket.on("data", (chunk) => {
			written.push(chunk as Buffer);
		});
		const request = makeFakeRequest({
			host: firstAllowedHostHeader(),
			origin: "http://evil.example.com",
		});
		const result = handleSocketUpgrade(request, socket);
		expect(result).toEqual({ end: true });
		expect(socket.destroyed).toBe(true);
		expect(Buffer.concat(written).toString("utf8")).toContain("HTTP/1.1 403 Forbidden");
	});

	it("rejects upgrades whose Host header isn't in the allow-list", () => {
		const socket = new PassThrough();
		const request = makeFakeRequest({
			host: `attacker.example.com:${DEFAULT_KANBAN_RUNTIME_PORT}`,
			origin: getKanbanRuntimeOrigin(),
		});
		const result = handleSocketUpgrade(request, socket);
		expect(result).toEqual({ end: true });
		expect(socket.destroyed).toBe(true);
	});

	it("rejects upgrades with a missing Host header", () => {
		const socket = new PassThrough();
		const request = makeFakeRequest({});
		const result = handleSocketUpgrade(request, socket);
		expect(result).toEqual({ end: true });
		expect(socket.destroyed).toBe(true);
	});
});
