import { describe, expect, it } from "vitest";

import {
	areAgentEnvRecordsEqual,
	areStringListsEqual,
	buildAgentEnvRecord,
	createAdvancedSettingsDraft,
	createEmptyAdvancedSettingsDraft,
	findDuplicateAgentEnvKey,
	looksLikeAbsoluteAgentPath,
	normalizeAgentPathPrependDraft,
	parseCompactionTokenDraft,
	parseTranscriptRetentionDaysDraft,
} from "@/components/advanced-settings-draft";
import type { RuntimeConfigResponse } from "@/runtime/types";

describe("createAdvancedSettingsDraft", () => {
	it("falls back to the empty draft when no config has loaded", () => {
		expect(createAdvancedSettingsDraft(null)).toEqual(createEmptyAdvancedSettingsDraft());
	});

	it("seeds every advanced field from the persisted config", () => {
		const draft = createAdvancedSettingsDraft({
			agentPathPrepend: ["/opt/agent-tools/bin"],
			agentEnv: { HTTPS_PROXY: "http://proxy:8080", CA_BUNDLE: "~/ca.pem" },
			dependencyHandoffContextEnabled: false,
			clineContextCompaction: {
				enabled: true,
				strategy: "agentic",
				reserveTokens: 60_000,
				preserveRecentTokens: null,
			},
		} as unknown as RuntimeConfigResponse);

		expect(draft.agentPathPrepend).toEqual(["/opt/agent-tools/bin"]);
		expect(draft.agentEnv).toEqual([
			{ key: "HTTPS_PROXY", value: "http://proxy:8080" },
			{ key: "CA_BUNDLE", value: "~/ca.pem" },
		]);
		expect(draft.dependencyHandoffContextEnabled).toBe(false);
		expect(draft.transcriptRetentionDays).toBe("0");
		expect(draft.compactionReserveTokens).toBe("60000");
		// A null budget is an empty field, so it stays "keep the SDK default".
		expect(draft.compactionPreserveRecentTokens).toBe("");
	});
});

describe("parseTranscriptRetentionDaysDraft", () => {
	it("treats a blank field as the keep-forever default", () => {
		expect(parseTranscriptRetentionDaysDraft("")).toBe(0);
		expect(parseTranscriptRetentionDaysDraft("   ")).toBe(0);
	});

	it("clamps to the window the runtime accepts", () => {
		expect(parseTranscriptRetentionDaysDraft("30")).toBe(30);
		expect(parseTranscriptRetentionDaysDraft("99999")).toBe(3650);
		expect(parseTranscriptRetentionDaysDraft("-5")).toBe(0);
		expect(parseTranscriptRetentionDaysDraft("12.6")).toBe(13);
		expect(parseTranscriptRetentionDaysDraft("forever")).toBe(0);
	});
});

describe("parseCompactionTokenDraft", () => {
	it("treats an empty field as no override, not zero", () => {
		expect(parseCompactionTokenDraft("")).toBeNull();
		expect(parseCompactionTokenDraft("   ")).toBeNull();
	});

	it("rounds a numeric draft", () => {
		expect(parseCompactionTokenDraft("60000")).toBe(60_000);
		expect(parseCompactionTokenDraft("12500.6")).toBe(12_501);
	});

	it("falls back to no override for unparseable input", () => {
		expect(parseCompactionTokenDraft("not-a-number")).toBeNull();
	});
});

describe("agent PATH drafts", () => {
	it("trims and drops blank rows while keeping order", () => {
		expect(normalizeAgentPathPrependDraft([" /opt/bin ", "", "   ", "~/tools"])).toEqual(["/opt/bin", "~/tools"]);
	});

	it("only accepts entries that could resolve to an absolute path", () => {
		expect(looksLikeAbsoluteAgentPath("/opt/bin")).toBe(true);
		expect(looksLikeAbsoluteAgentPath("~/bin")).toBe(true);
		expect(looksLikeAbsoluteAgentPath("$HOME/bin")).toBe(true);
		// oxlint-disable-next-line eslint/no-template-curly-in-string -- config input, not a template
		expect(looksLikeAbsoluteAgentPath("${HOME}/bin")).toBe(true);
		expect(looksLikeAbsoluteAgentPath("C:\\tools\\bin")).toBe(true);
		expect(looksLikeAbsoluteAgentPath("\\\\server\\share")).toBe(true);
		// Blank rows are still being edited, so they are not flagged.
		expect(looksLikeAbsoluteAgentPath("   ")).toBe(true);
		expect(looksLikeAbsoluteAgentPath("relative/tools")).toBe(false);
		expect(looksLikeAbsoluteAgentPath("~otheruser/bin")).toBe(false);
	});
});

describe("agent env drafts", () => {
	it("builds a record while skipping blank keys", () => {
		expect(
			buildAgentEnvRecord([
				{ key: "  HTTPS_PROXY  ", value: "http://proxy:8080" },
				{ key: "   ", value: "ignored" },
				{ key: "CA_BUNDLE", value: "~/ca.pem" },
			]),
		).toEqual({ HTTPS_PROXY: "http://proxy:8080", CA_BUNDLE: "~/ca.pem" });
	});

	it("reports the first duplicated key", () => {
		expect(
			findDuplicateAgentEnvKey([
				{ key: "A", value: "1" },
				{ key: " B ", value: "2" },
			]),
		).toBeNull();
		expect(
			findDuplicateAgentEnvKey([
				{ key: "A", value: "1" },
				{ key: " A ", value: "2" },
			]),
		).toBe("A");
		expect(
			findDuplicateAgentEnvKey([
				{ key: "", value: "1" },
				{ key: " ", value: "2" },
			]),
		).toBeNull();
	});

	it("compares records ignoring key order", () => {
		expect(areAgentEnvRecordsEqual({ A: "1", B: "2" }, { B: "2", A: "1" })).toBe(true);
		expect(areAgentEnvRecordsEqual({ A: "1" }, { A: "2" })).toBe(false);
		expect(areAgentEnvRecordsEqual({ A: "1" }, { A: "1", B: "2" })).toBe(false);
	});

	it("compares ordered string lists", () => {
		expect(areStringListsEqual(["/a", "/b"], ["/a", "/b"])).toBe(true);
		expect(areStringListsEqual(["/a", "/b"], ["/b", "/a"])).toBe(false);
	});
});
