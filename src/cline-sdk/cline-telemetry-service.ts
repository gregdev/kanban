import * as os from "node:os";
import { type BasicLogger, type ITelemetryService } from "@cline/core";
import { createConfiguredTelemetryService } from "@cline/core/telemetry";
// `createClineTelemetryServiceConfig` is no longer re-exported from
// `@cline/core` as of 0.2.x; the shared package still owns it.
import { createClineTelemetryServiceConfig } from "@cline/shared";
import packageJson from "../../package.json" with { type: "json" };

const appVersion = typeof packageJson.version === "string" ? packageJson.version : "0.1.0";

let telemetrySingleton:
	| {
			telemetry: ITelemetryService;
			loggerAttached: boolean;
	  }
	| undefined;

export function getCliTelemetryService(logger?: BasicLogger): ITelemetryService {
	if (!telemetrySingleton) {
		const { telemetry } = createConfiguredTelemetryService({
			...createClineTelemetryServiceConfig({
				metadata: {
					extension_version: appVersion,
					cline_type: "kanban",
					platform: "kanban",
					platform_version: process.version,
					os_type: os.platform(),
					os_version: os.version(),
				},
			}),
			logger,
		});

		telemetrySingleton = {
			telemetry,
			loggerAttached: Boolean(logger),
		};
	}
	if (logger && telemetrySingleton.loggerAttached !== true) {
		telemetrySingleton.loggerAttached = true;
	}
	return telemetrySingleton.telemetry;
}

export async function disposeCliTelemetryService(): Promise<void> {
	if (!telemetrySingleton) {
		return;
	}
	const current = telemetrySingleton;
	telemetrySingleton = undefined;
	await current.telemetry.dispose();
}
