import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startTerminalSocketHeartbeat, type TerminalHeartbeatSocket } from "../../../src/terminal/ws-heartbeat";

const OPEN = 1;
const CLOSED = 3;

class FakeHeartbeatSocket implements TerminalHeartbeatSocket {
	readyState = OPEN;
	pingCount = 0;
	terminated = false;
	private readonly pongListeners: Array<() => void> = [];

	ping(): void {
		this.pingCount += 1;
	}

	terminate(): void {
		this.terminated = true;
		this.readyState = CLOSED;
	}

	on(event: "pong", listener: () => void): this {
		if (event === "pong") {
			this.pongListeners.push(listener);
		}
		return this;
	}

	answerPing(): void {
		for (const listener of this.pongListeners) {
			listener();
		}
	}
}

describe("startTerminalSocketHeartbeat", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	const start = (sockets: FakeHeartbeatSocket[], missedPongLimit = 2) =>
		startTerminalSocketHeartbeat({
			getSockets: () => sockets,
			intervalMs: 100,
			missedPongLimit,
			onSocketUnresponsive: vi.fn(),
		});

	it("pings every open socket once per interval", () => {
		const socket = new FakeHeartbeatSocket();
		const heartbeat = start([socket]);

		for (let tick = 0; tick < 3; tick += 1) {
			vi.advanceTimersByTime(100);
			socket.answerPing();
		}

		expect(socket.pingCount).toBe(3);
		expect(socket.terminated).toBe(false);
		heartbeat.stop();
	});

	it("keeps a socket that answers every ping", () => {
		const socket = new FakeHeartbeatSocket();
		const onSocketUnresponsive = vi.fn();
		const heartbeat = startTerminalSocketHeartbeat({
			getSockets: () => [socket],
			intervalMs: 100,
			missedPongLimit: 1,
			onSocketUnresponsive,
		});

		for (let tick = 0; tick < 5; tick += 1) {
			vi.advanceTimersByTime(100);
			socket.answerPing();
		}

		expect(socket.terminated).toBe(false);
		expect(onSocketUnresponsive).not.toHaveBeenCalled();
		heartbeat.stop();
	});

	it("terminates a socket that misses the pong limit and reports it once", () => {
		const socket = new FakeHeartbeatSocket();
		const onSocketUnresponsive = vi.fn();
		const heartbeat = startTerminalSocketHeartbeat({
			getSockets: () => [socket],
			intervalMs: 100,
			missedPongLimit: 2,
			onSocketUnresponsive,
		});

		// First tick only sends the first ping, so the limit is reached on the third.
		vi.advanceTimersByTime(200);
		expect(socket.terminated).toBe(false);

		vi.advanceTimersByTime(100);
		expect(onSocketUnresponsive).toHaveBeenCalledTimes(1);
		expect(onSocketUnresponsive).toHaveBeenCalledWith(socket, 2);
		expect(socket.terminated).toBe(true);

		vi.advanceTimersByTime(500);
		expect(onSocketUnresponsive).toHaveBeenCalledTimes(1);
		heartbeat.stop();
	});

	it("tolerates a socket that skips a single pong", () => {
		const socket = new FakeHeartbeatSocket();
		const heartbeat = start([socket], 2);

		vi.advanceTimersByTime(100);
		// No answer for the first ping: one miss.
		vi.advanceTimersByTime(100);
		socket.answerPing();
		vi.advanceTimersByTime(100);
		socket.answerPing();

		expect(socket.terminated).toBe(false);
		heartbeat.stop();
	});

	it("skips sockets that are not open", () => {
		const socket = new FakeHeartbeatSocket();
		socket.readyState = CLOSED;
		const heartbeat = start([socket]);

		vi.advanceTimersByTime(500);

		expect(socket.pingCount).toBe(0);
		heartbeat.stop();
	});

	it("stops pinging after stop()", () => {
		const socket = new FakeHeartbeatSocket();
		const heartbeat = start([socket]);

		vi.advanceTimersByTime(100);
		heartbeat.stop();
		vi.advanceTimersByTime(500);

		expect(socket.pingCount).toBe(1);
	});

	it("covers sockets that connect after it started", () => {
		const sockets: FakeHeartbeatSocket[] = [];
		const heartbeat = start(sockets);

		vi.advanceTimersByTime(100);
		const late = new FakeHeartbeatSocket();
		sockets.push(late);
		vi.advanceTimersByTime(100);

		expect(late.pingCount).toBe(1);
		heartbeat.stop();
	});
});
