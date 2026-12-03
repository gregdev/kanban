const WEB_SOCKET_OPEN_STATE = 1;

/**
 * The subset of `ws`'s WebSocket the heartbeat needs.
 *
 * It is structural on purpose: the real socket satisfies it, and tests can drive
 * the heartbeat with plain fakes instead of standing up a TCP server.
 */
export interface TerminalHeartbeatSocket {
	readyState: number;
	ping: () => void;
	terminate: () => void;
	on: (event: "pong", listener: () => void) => unknown;
}

export interface StartTerminalSocketHeartbeatOptions {
	/** Re-read on every tick so sockets that connect later are covered. */
	getSockets: () => Iterable<TerminalHeartbeatSocket>;
	intervalMs: number;
	/** Consecutive unanswered pings tolerated before the socket is dropped. */
	missedPongLimit: number;
	/** Called right before an unresponsive socket is terminated. */
	onSocketUnresponsive: (socket: TerminalHeartbeatSocket, missedPongs: number) => void;
}

export interface TerminalSocketHeartbeat {
	stop: () => void;
}

interface HeartbeatSocketState {
	pongSeenSinceLastPing: boolean;
	missedPongs: number;
}

/**
 * Liveness heartbeat for viewer sockets.
 *
 * A browser that dies without a clean close (laptop lid, dropped tunnel, killed
 * tab) leaves the server-side socket `OPEN` forever, and a viewer stuck in the
 * backpressure set then holds `pauseOutput()` on the shared PTY - which stops
 * draining the pty master fd and blocks the agent process in `write(2)`.
 *
 * Pings alone are not enough: a suspended/backgrounded browser answers pings from
 * the network stack without running JavaScript, so this only proves the peer's
 * TCP stack is alive. The ack-stall watchdog and the pause budget in the viewer
 * output flow control cover that case.
 */
export function startTerminalSocketHeartbeat({
	getSockets,
	intervalMs,
	missedPongLimit,
	onSocketUnresponsive,
}: StartTerminalSocketHeartbeatOptions): TerminalSocketHeartbeat {
	const socketStates = new WeakMap<TerminalHeartbeatSocket, HeartbeatSocketState>();

	const runHeartbeat = (): void => {
		for (const socket of getSockets()) {
			if (socket.readyState !== WEB_SOCKET_OPEN_STATE) {
				continue;
			}
			let state = socketStates.get(socket);
			if (!state) {
				const created: HeartbeatSocketState = { pongSeenSinceLastPing: true, missedPongs: 0 };
				socketStates.set(socket, created);
				socket.on("pong", () => {
					created.pongSeenSinceLastPing = true;
				});
				state = created;
			}
			if (state.pongSeenSinceLastPing) {
				state.missedPongs = 0;
			} else {
				state.missedPongs += 1;
			}
			if (state.missedPongs >= missedPongLimit) {
				socketStates.delete(socket);
				try {
					onSocketUnresponsive(socket, state.missedPongs);
				} finally {
					try {
						socket.terminate();
					} catch {
						// The peer is already gone; the close handlers have run or will run.
					}
				}
				continue;
			}
			state.pongSeenSinceLastPing = false;
			try {
				socket.ping();
			} catch {
				// A socket that is closing between the readyState check and the ping.
			}
		}
	};

	const timer = setInterval(runHeartbeat, intervalMs);
	timer.unref?.();

	return {
		stop: () => {
			clearInterval(timer);
		},
	};
}
