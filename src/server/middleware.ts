import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { readConfiguredAllowedHostRules } from "../config/allowed-hosts";
import {
	createAllowedHostRule,
	matchesAllowedHost,
	matchesAllowedOrigin,
	type AllowedHostRule,
	type AllowedHostScheme,
} from "../core/allowed-hosts";
import {
	getKanbanRuntimeHost,
	getKanbanRuntimePort,
	isKanbanRemoteHost,
	isKanbanRuntimeHttps,
} from "../core/runtime-endpoint";

export type CorsDecision =
	| { kind: "allow"; origin: string | null }
	| { kind: "preflight"; origin: string }
	| { kind: "reject"; origin: string };

export interface CorsGateInput {
	method: string | undefined;
	originHeader: string | undefined;
	/** Every host this runtime accepts; an Origin must match one of them. */
	allowedHosts: readonly AllowedHostRule[];
}

const isDev = process.env.NODE_ENV === "development";

export function evaluateCors(input: CorsGateInput): CorsDecision {
	const origin = input.originHeader || null;

	if (origin === null) {
		return { kind: "allow", origin: null };
	}

	if (!matchesAllowedOrigin(input.allowedHosts, origin)) {
		return { kind: "reject", origin };
	}

	if (input.method === "OPTIONS") {
		return { kind: "preflight", origin };
	}

	return { kind: "allow", origin };
}

export interface HostGateInput {
	hostHeader: string | undefined;
	allowedHosts: readonly AllowedHostRule[];
}

export type HostDecision = { kind: "allow" } | { kind: "reject"; host: string | null };

export function evaluateHost(input: HostGateInput): HostDecision {
	if (!input.hostHeader) {
		return { kind: "reject", host: null };
	}

	if (!matchesAllowedHost(input.allowedHosts, input.hostHeader)) {
		return { kind: "reject", host: input.hostHeader };
	}

	return { kind: "allow" };
}

/**
 * The endpoints the runtime always accepts, whatever `KANBAN_ALLOWED_HOSTS`
 * says: its own bind host and port, with the scheme an Origin must carry for it.
 *
 * This is the historical behaviour, deliberately unchanged. In local mode that
 * is `localhost` / `127.0.0.1`; bound to a routable address, it is that address
 * and nothing else. An extra public hostname is opted into explicitly, through
 * the env var or the global config's `allowedHosts`.
 */
function getBuiltinAllowedHostRules(): AllowedHostRule[] {
	const port = getKanbanRuntimePort();
	const runtimeScheme: AllowedHostScheme = isKanbanRuntimeHttps() ? "https" : "http";
	const boundHost = getKanbanRuntimeHost().toLowerCase();

	if (isKanbanRemoteHost()) {
		return [createAllowedHostRule({ host: boundHost, port, scheme: runtimeScheme })];
	}

	const rules = [
		createAllowedHostRule({ host: "localhost", port, scheme: runtimeScheme }),
		createAllowedHostRule({ host: "127.0.0.1", port, scheme: runtimeScheme }),
	];
	if (isDev) {
		// Vite's default dev server, which serves the UI from another port.
		rules.push(createAllowedHostRule({ host: "localhost", port: 4173, scheme: "http" }));
		rules.push(createAllowedHostRule({ host: "127.0.0.1", port: 4173, scheme: "http" }));
	}
	return rules;
}

/**
 * Every `Host`/`Origin` this runtime accepts: the built-in endpoints plus the
 * configured allow-list (`KANBAN_ALLOWED_HOSTS`, then the global config file).
 */
export function getAllowedHostRules(): readonly AllowedHostRule[] {
	const builtinRules = getBuiltinAllowedHostRules();
	const configuredRules = readConfiguredAllowedHostRules();
	return configuredRules.length === 0 ? builtinRules : [...builtinRules, ...configuredRules];
}

const ALLOWED_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].join(", ");
const ALLOWED_HEADERS = ["Authorization", "Content-Type", "X-Kanban-Workspace-Id"].join(", ");
const PREFLIGHT_MAX_AGE_SECONDS = "600";

function applyAllowedOriginHeaders(res: ServerResponse, origin: string): void {
	res.setHeader("Access-Control-Allow-Origin", origin);
	res.setHeader("Vary", "Origin");
	res.setHeader("Access-Control-Allow-Credentials", "true");
}

function rejectRequest(res: ServerResponse, message: string): { end: boolean } {
	res.writeHead(403, {
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "no-store",
	});
	res.end(JSON.stringify({ error: message }));
	return { end: true };
}

function rejectSocket(socket: Duplex): { end: boolean } {
	socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
	socket.destroy();
	return { end: true };
}

export function handleHttpRequest(req: IncomingMessage, res: ServerResponse): { end: boolean } {
	const allowedHosts = getAllowedHostRules();
	const hostDecision = evaluateHost({
		hostHeader: req.headers.host,
		allowedHosts,
	});
	if (hostDecision.kind === "reject") {
		return rejectRequest(res, "Host not allowed.");
	}

	const corsDecision = evaluateCors({
		method: req.method,
		originHeader: req.headers.origin,
		allowedHosts,
	});

	switch (corsDecision.kind) {
		case "allow": {
			if (corsDecision.origin !== null) {
				applyAllowedOriginHeaders(res, corsDecision.origin);
			}
			return { end: false };
		}
		case "preflight": {
			applyAllowedOriginHeaders(res, corsDecision.origin);
			res.setHeader("Access-Control-Allow-Methods", ALLOWED_METHODS);
			res.setHeader("Access-Control-Allow-Headers", ALLOWED_HEADERS);
			res.setHeader("Access-Control-Max-Age", PREFLIGHT_MAX_AGE_SECONDS);
			res.writeHead(204);
			res.end();
			return { end: true };
		}
		case "reject": {
			return rejectRequest(res, "Origin not allowed.");
		}
	}
}

export function handleSocketUpgrade(request: IncomingMessage, socket: Duplex): { end: boolean } {
	const allowedHosts = getAllowedHostRules();
	const hostDecision = evaluateHost({
		hostHeader: request.headers.host,
		allowedHosts,
	});
	if (hostDecision.kind === "reject") {
		return rejectSocket(socket);
	}

	const corsDecision = evaluateCors({
		method: request.method,
		originHeader: request.headers.origin,
		allowedHosts,
	});
	if (corsDecision.kind === "reject") {
		return rejectSocket(socket);
	}

	return { end: false };
}
