import { describe, expect, test } from "bun:test";
import { apiKeySeriesCeiling, renderApiKeyMetrics } from "@oh-my-pi/pi-ai/auth-broker/api-key-metrics";
import type { CredentialUsageTotal, StoredLimitObservation, UsageLimit } from "@oh-my-pi/pi-ai/usage";

const config = {
	maxRoster: 6,
	providers: ["anthropic"],
	modelClasses: ["opus-5.5"],
};

function total(
	credentialId: number,
	provider: string,
	credentialType: "api_key" | "oauth",
	metric: string,
	value: number,
): CredentialUsageTotal {
	return { credentialId, provider, credentialType, metric, value };
}

function limit(modelClass: string, id: string, used: number, at = 1_700_000_000_000): StoredLimitObservation {
	const normalized: UsageLimit = {
		id,
		label: "Requests",
		scope: { provider: "anthropic" },
		window: { id: "requests", label: "Requests", resetsAt: at + 60_000 },
		amount: { used, limit: 100, remaining: 100 - used, usedFraction: used / 100, unit: "requests" },
		status: "warning",
	};
	return {
		at,
		provider: "anthropic",
		credentialId: 1,
		credentialType: "api_key",
		modelClass,
		limits: [normalized],
	};
}

type AuthClass = CredentialUsageTotal["credentialType"];

interface RosterRow {
	readonly credentialId: number;
	readonly provider: string;
	readonly credentialType: AuthClass;
}

describe("renderApiKeyMetrics", () => {
	test("renders a complete exposition with bounded labels and exact Prometheus text", () => {
		const output = renderApiKeyMetrics(
			[total(4, "anthropic", "api_key", "requests:ok", 2)],
			[
				{
					at: 1_700_000_000_000,
					provider: "anthropic",
					credentialId: 4,
					credentialType: "api_key",
					modelClass: "opus-5.5",
					limits: [],
				},
			],
			{ maxRoster: 6, providers: ["anthropic"], modelClasses: ["opus-5.5"] },
			[{ credentialId: 4, provider: "anthropic", credentialType: "api_key" }],
		);

		expect(output).toBe(
			"# HELP llm_gateway_requests_total Settled upstream requests by credential and outcome.\n" +
				"# TYPE llm_gateway_requests_total counter\n" +
				'llm_gateway_requests_total{provider="anthropic",account="credential:4",credential_type="api_key",outcome="ok"} 2\n' +
				"# HELP llm_api_key_credit_exhausted Whether the newest API-key observation reports exhausted credit.\n" +
				'# TYPE llm_api_key_credit_exhausted gauge\nllm_api_key_credit_exhausted{provider="anthropic",account="credential:4"} 0\n' +
				"# HELP llm_api_key_credit_observed_at_seconds Unix time (seconds) of the newest observation behind llm_api_key_credit_exhausted.\n" +
				'# TYPE llm_api_key_credit_observed_at_seconds gauge\nllm_api_key_credit_observed_at_seconds{provider="anthropic",account="credential:4"} 1700000000\n',
		);
	});

	test("sums unrostered credentials and unconfigured providers without losing auth classes", () => {
		const output = renderApiKeyMetrics(
			[
				total(1, "anthropic", "api_key", "tokens:input", 2),
				total(1, "anthropic", "api_key", "tokens:input", 3),
				total(2, "anthropic", "oauth", "tokens:input", 5),
				total(3, "other-provider", "oauth", "tokens:input", 7),
				total(4, "another-provider", "api_key", "tokens:input", 11),
			],
			[],
			config,
			[{ credentialId: 1, provider: "anthropic", credentialType: "api_key" }],
		);

		expect(output).toContain(
			'llm_gateway_tokens_total{provider="anthropic",account="credential:1",credential_type="api_key",token_kind="input"} 5',
		);
		expect(output).toContain(
			'llm_gateway_tokens_total{provider="anthropic",account="unknown",credential_type="oauth",token_kind="input"} 5',
		);
		expect(output).toContain(
			'llm_gateway_tokens_total{provider="other",account="unknown",credential_type="oauth",token_kind="input"} 7',
		);
		expect(output).toContain(
			'llm_gateway_tokens_total{provider="other",account="unknown",credential_type="api_key",token_kind="input"} 11',
		);
		expect(output).not.toContain("other-provider");
		expect(output).not.toContain("another-provider");
	});

	test("preserves oauth and api-key credential classes in request counters", () => {
		const output = renderApiKeyMetrics(
			[total(3, "anthropic", "oauth", "requests:aborted", 2), total(5, "anthropic", "api_key", "requests:error", 3)],
			[],
			config,
			[{ credentialId: 5, provider: "anthropic", credentialType: "api_key" }],
		);
		expect(output).toContain(
			'llm_gateway_requests_total{provider="anthropic",account="unknown",credential_type="oauth",outcome="aborted"} 2',
		);
		expect(output).toContain(
			'llm_gateway_requests_total{provider="anthropic",account="credential:5",credential_type="api_key",outcome="error"} 3',
		);
	});
	test("attributes selected OAuth outcomes while retaining API-key attribution", () => {
		const output = renderApiKeyMetrics(
			[
				total(41, "anthropic", "oauth", "requests:ok", 1),
				total(41, "anthropic", "oauth", "requests:error", 2),
				total(41, "anthropic", "oauth", "requests:aborted", 3),
				total(42, "anthropic", "api_key", "requests:ok", 4),
				total(43, "anthropic", "oauth", "requests:ok", 5),
				total(44, "anthropic", "oauth", "requests:ok", 8),
				total(41, "anthropic", "oauth", "tokens:input", 6),
				total(41, "anthropic", "oauth", "estimated_cost_usd", 7),
				total(42, "anthropic", "api_key", "tokens:input", 9),
				total(42, "anthropic", "api_key", "estimated_cost_usd", 10),
			],
			[],
			{ ...config, maxRoster: 2 },
			[
				{ credentialId: 41, provider: "anthropic", credentialType: "oauth" },
				{ credentialId: 42, provider: "anthropic", credentialType: "api_key" },
				{ credentialId: 43, provider: "anthropic", credentialType: "oauth" },
			],
		);

		expect(output).toContain(
			'llm_gateway_requests_total{provider="anthropic",account="credential:41",credential_type="oauth",outcome="ok"} 1',
		);
		expect(output).toContain(
			'llm_gateway_requests_total{provider="anthropic",account="credential:41",credential_type="oauth",outcome="error"} 2',
		);
		expect(output).toContain(
			'llm_gateway_requests_total{provider="anthropic",account="credential:41",credential_type="oauth",outcome="aborted"} 3',
		);
		expect(output).toContain(
			'llm_gateway_requests_total{provider="anthropic",account="credential:42",credential_type="api_key",outcome="ok"} 4',
		);
		expect(output).toContain(
			'llm_gateway_requests_total{provider="anthropic",account="credential:43",credential_type="oauth",outcome="ok"} 5',
		);
		expect(output).toContain(
			'llm_gateway_requests_total{provider="anthropic",account="unknown",credential_type="oauth",outcome="ok"} 8',
		);
		expect(output).toContain(
			'llm_gateway_tokens_total{provider="anthropic",account="unknown",credential_type="oauth",token_kind="input"} 6',
		);
		expect(output).toContain(
			'llm_gateway_estimated_cost_usd_total{provider="anthropic",account="unknown",credential_type="oauth"} 7',
		);
		expect(output).not.toContain('account="credential:44"');
		expect(output).toContain(
			'llm_gateway_tokens_total{provider="anthropic",account="credential:42",credential_type="api_key",token_kind="input"} 9',
		);
		expect(output).toContain(
			'llm_gateway_estimated_cost_usd_total{provider="anthropic",account="credential:42",credential_type="api_key"} 10',
		);
	});

	test("exports selected per-model limits and newest per-row credit status only", () => {
		const output = renderApiKeyMetrics(
			[
				total(1, "anthropic", "api_key", "estimated_cost_usd", 0.25),
				total(5, "anthropic", "api_key", "requests:error", 1),
				total(6, "anthropic", "oauth", "tokens:output", 90),
			],
			[
				{ ...limit("opus-5.5", "anthropic:api:opus-5.5:requests", 20), credentialId: 1 },
				{
					...limit("opus-5.5", "anthropic:api:opus-5.5:requests", 30, 1_700_000_060_000),
					credentialId: 1,
					error: "credit_exhausted",
				},
				{
					...limit("opus-5.5", "anthropic:api:opus-5.5:input-tokens", 40),
					credentialId: 1,
				},
				{
					...limit("opus-5.4", "anthropic:api:opus-5.4:requests", 50),
					credentialId: 1,
				},
				{
					...limit("opus-5.5", "anthropic:api:opus-5.5:requests", 60),
					credentialId: 99,
				},
				{
					...limit("opus-5.5", "anthropic:api:opus-5.5:requests", 10, 1_700_000_030_000),
					credentialId: 5,
					error: "rate_limited",
				},
			],
			config,
			[
				{ credentialId: 1, provider: "anthropic", credentialType: "api_key" },
				{ credentialId: 5, provider: "anthropic", credentialType: "api_key" },
			],
		);

		expect(output).toContain(
			'llm_api_key_limit_used_fraction{provider="anthropic",account="credential:1",model_class="opus-5.5",limit_id="anthropic:api:opus-5.5:requests"} 0.3',
		);
		expect(output).toContain(
			'llm_api_key_limit_used{provider="anthropic",account="credential:1",model_class="opus-5.5",limit_id="anthropic:api:opus-5.5:requests"} 30',
		);
		expect(output).toContain(
			'llm_api_key_limit_status{provider="anthropic",account="credential:1",model_class="opus-5.5",limit_id="anthropic:api:opus-5.5:requests"} 1',
		);
		expect(output).toContain(
			'llm_api_key_report_fetched_at_seconds{provider="anthropic",account="credential:1",model_class="opus-5.5"} 1700000060',
		);
		expect(output).toContain('llm_api_key_credit_exhausted{provider="anthropic",account="credential:1"} 1\n');
		expect(output).toContain(
			'llm_api_key_credit_observed_at_seconds{provider="anthropic",account="credential:1"} 1700000060\n',
		);
		expect(output).toContain('llm_api_key_credit_exhausted{provider="anthropic",account="credential:5"} 0\n');
		expect(output).toContain(
			'llm_api_key_credit_observed_at_seconds{provider="anthropic",account="credential:5"} 1700000030\n',
		);
		expect(output).toContain(
			'llm_gateway_estimated_cost_usd_total{provider="anthropic",account="credential:1",credential_type="api_key"} 0.25',
		);
		expect(output).not.toContain("opus-5.4");
		expect(output).not.toContain('account="credential:99"');
		expect(output).not.toContain('account="credential:6"');
	});

	test("keeps two configured model-class rows in separate limit and freshness series", () => {
		const output = renderApiKeyMetrics(
			[],
			[
				limit("opus-5.5", "anthropic:api:opus-5.5:requests", 20, 1_700_000_010_000),
				limit("opus-4.x", "anthropic:api:opus-4.x:requests", 70, 1_700_000_020_000),
			],
			{ maxRoster: 6, providers: ["anthropic"], modelClasses: ["opus-5.5", "opus-4.x"] },
			[{ credentialId: 1, provider: "anthropic", credentialType: "api_key" }],
		);
		expect(output).toContain(
			'llm_api_key_limit_used{provider="anthropic",account="credential:1",model_class="opus-5.5",limit_id="anthropic:api:opus-5.5:requests"} 20\n',
		);
		expect(output).toContain(
			'llm_api_key_limit_used{provider="anthropic",account="credential:1",model_class="opus-4.x",limit_id="anthropic:api:opus-4.x:requests"} 70\n',
		);
		expect(output).toContain(
			'llm_api_key_report_fetched_at_seconds{provider="anthropic",account="credential:1",model_class="opus-5.5"} 1700000010\n',
		);
		expect(output).toContain(
			'llm_api_key_report_fetched_at_seconds{provider="anthropic",account="credential:1",model_class="opus-4.x"} 1700000020\n',
		);
	});

	test("an error-only observation does not advance limit freshness", () => {
		const output = renderApiKeyMetrics(
			[],
			[
				limit("opus-5.5", "anthropic:api:opus-5.5:requests", 20, 1_700_000_010_000),
				{ ...limit("opus-5.5", "x", 0, 1_700_000_090_000), limits: [], error: "rate_limited" },
			],
			config,
			[{ credentialId: 1, provider: "anthropic", credentialType: "api_key" }],
		);
		expect(output).toContain(
			'llm_api_key_report_fetched_at_seconds{provider="anthropic",account="credential:1",model_class="opus-5.5"} 1700000010\n',
		);
		expect(output).toContain(
			'llm_api_key_credit_observed_at_seconds{provider="anthropic",account="credential:1"} 1700000090\n',
		);
	});

	test("rostered counters take the row's current provider and class", () => {
		const output = renderApiKeyMetrics(
			[total(1, "anthropic", "api_key", "requests:ok", 2), total(1, "claude-legacy", "oauth", "requests:ok", 3)],
			[],
			config,
			[{ credentialId: 1, provider: "anthropic", credentialType: "api_key" }],
		);
		expect(output).toContain(
			'llm_gateway_requests_total{provider="anthropic",account="credential:1",credential_type="api_key",outcome="ok"} 5\n',
		);
		expect(output.match(/^llm_gateway_requests_total/gm)).toHaveLength(1);
	});
	test("current API-key rows are derived on every render and removed rows collapse to unknown", () => {
		const totals = [
			total(1, "anthropic", "api_key", "requests:ok", 2),
			total(5, "anthropic", "api_key", "requests:ok", 3),
		];
		const absent = renderApiKeyMetrics(totals, [], config, []);
		const added = renderApiKeyMetrics(totals, [], config, [
			{ credentialId: 1, provider: "anthropic", credentialType: "api_key" },
			{ credentialId: 5, provider: "anthropic", credentialType: "api_key" },
		]);
		const removed = renderApiKeyMetrics(totals, [], config, [
			{ credentialId: 1, provider: "anthropic", credentialType: "api_key" },
		]);

		expect(absent).toContain('account="unknown"');
		expect(added).toContain('account="credential:5"');
		expect(removed).not.toContain('account="credential:5"');
		expect(removed).toContain(
			'llm_gateway_requests_total{provider="anthropic",account="unknown",credential_type="api_key",outcome="ok"} 3',
		);
	});

	test("excludes disabled and unconfigured-provider rows from the request roster", () => {
		const totals = [
			total(1, "anthropic", "api_key", "requests:ok", 1),
			total(2, "anthropic", "api_key", "requests:ok", 2),
			total(3, "anthropic", "oauth", "requests:ok", 3),
			total(4, "openai", "api_key", "requests:ok", 4),
			total(5, "anthropic", "oauth", "requests:error", 5),
			total(6, "openai", "oauth", "requests:error", 6),
		];
		const output = renderApiKeyMetrics(totals, [], config, [
			{ credentialId: 1, provider: "anthropic", credentialType: "api_key", enabled: true },
			{ credentialId: 2, provider: "anthropic", credentialType: "api_key", enabled: false },
			{ credentialId: 3, provider: "anthropic", credentialType: "oauth", enabled: true },
			{ credentialId: 4, provider: "openai", credentialType: "api_key", enabled: true },
			{ credentialId: 5, provider: "anthropic", credentialType: "oauth", enabled: false },
			{ credentialId: 6, provider: "openai", credentialType: "oauth", enabled: true },
		]);
		expect(output).toContain('account="credential:1"');
		expect(output).not.toContain('account="credential:2"');
		expect(output).toContain('account="credential:3"');
		expect(output).not.toContain('account="credential:4"');
		expect(output).not.toContain('account="credential:5"');
		expect(output).not.toContain('account="credential:6"');
		expect(output).toContain(
			'llm_gateway_requests_total{provider="anthropic",account="unknown",credential_type="api_key",outcome="ok"} 2',
		);
		expect(output).toContain(
			'llm_gateway_requests_total{provider="other",account="unknown",credential_type="api_key",outcome="ok"} 4',
		);
		expect(output).toContain(
			'llm_gateway_requests_total{provider="anthropic",account="credential:3",credential_type="oauth",outcome="ok"} 3',
		);
		expect(output).toContain(
			'llm_gateway_requests_total{provider="anthropic",account="unknown",credential_type="oauth",outcome="error"} 5',
		);
		expect(output).toContain(
			'llm_gateway_requests_total{provider="other",account="unknown",credential_type="oauth",outcome="error"} 6',
		);
	});

	test("sorts eligible API-key rows and collapses the seventh row", () => {
		const totals = Array.from({ length: 7 }, (_, index) =>
			total(index + 1, "anthropic", "api_key", "requests:ok", index + 1),
		);
		const credentials = totals.toReversed().map((row): RosterRow => ({
			credentialId: row.credentialId,
			provider: row.provider,
			credentialType: "api_key",
		}));
		const output = renderApiKeyMetrics(totals, [], config, credentials);
		const credentialLabels = new Set(output.match(/account="credential:\d+"/g) ?? []);

		expect(output).toContain(
			'llm_gateway_requests_total{provider="anthropic",account="unknown",credential_type="api_key",outcome="ok"} 7',
		);
		expect(output).toContain('account="credential:1"');
		expect(output).toContain('account="credential:6"');
		expect(credentialLabels.size).toBe(6);
	});

	test("sorts OAuth rows independently and collapses the seventh", () => {
		const totals = Array.from({ length: 7 }, (_, index) =>
			total(index + 10, "anthropic", "oauth", "requests:ok", index + 1),
		);
		const credentials = totals.toReversed().map((row): RosterRow => ({
			credentialId: row.credentialId,
			provider: row.provider,
			credentialType: "oauth",
		}));
		const output = renderApiKeyMetrics(totals, [], config, credentials);
		expect(output).toContain('account="credential:10"');
		expect(output).toContain('account="credential:15"');
		expect(output).not.toContain('account="credential:16"');
		expect(output).toContain(
			'llm_gateway_requests_total{provider="anthropic",account="unknown",credential_type="oauth",outcome="ok"} 7',
		);
	});

	test("bounds a full scrape with both six-row rosters", () => {
		const providers = ["anthropic", "openai", "google"];
		const modelClasses = ["opus-5.5", "sonnet-5", "haiku-5"];
		const limitWindows = ["requests", "input-tokens", "output-tokens"];
		// The usage-total metric names the credential store records.
		const apiKeyCounterMetrics: readonly string[] = [
			"tokens:input",
			"tokens:output",
			"tokens:cache_read",
			"tokens:cache_write",
			"requests:ok",
			"requests:error",
			"requests:aborted",
			"estimated_cost_usd",
		];
		const oauthOutcomeMetrics: readonly string[] = ["requests:ok", "requests:error", "requests:aborted"];
		const authClasses: readonly AuthClass[] = ["api_key", "oauth"];
		const apiRows: RosterRow[] = Array.from({ length: 6 }, (_, index) => ({
			credentialId: index + 1,
			provider: "anthropic",
			credentialType: "api_key",
		}));
		const oauthRows: RosterRow[] = Array.from({ length: 6 }, (_, index) => ({
			credentialId: index + 10,
			provider: "anthropic",
			credentialType: "oauth",
		}));
		// Unrostered credentials collapse to account="unknown" per configured provider, plus "other".
		const collapsedProviders = [...providers, "unconfigured-provider"];
		const totals: CredentialUsageTotal[] = [
			...apiRows.flatMap(row =>
				apiKeyCounterMetrics.map(metric => total(row.credentialId, row.provider, row.credentialType, metric, 1)),
			),
			...oauthRows.flatMap(row =>
				oauthOutcomeMetrics.map(metric => total(row.credentialId, row.provider, row.credentialType, metric, 1)),
			),
			...collapsedProviders.flatMap((provider, providerIndex) =>
				authClasses.flatMap((credentialType, classIndex) =>
					apiKeyCounterMetrics.map(metric =>
						total(100 + providerIndex * 2 + classIndex, provider, credentialType, metric, 1),
					),
				),
			),
		];
		// Every rostered API-key row reports every allowed window for every model class.
		const observations: StoredLimitObservation[] = apiRows.flatMap(row =>
			modelClasses.flatMap(modelClass =>
				limitWindows.map(window => ({
					...limit(modelClass, `anthropic:api:${modelClass}:${window}`, 20),
					credentialId: row.credentialId,
				})),
			),
		);
		const output = renderApiKeyMetrics(totals, observations, { maxRoster: 6, providers, modelClasses }, [
			...apiRows,
			...oauthRows,
		]);
		// The typed usage API has two auth classes; the 516 ceiling reserves a third collapsed class for corrupt legacy rows.
		const samples = output.split("\n").filter(line => line.startsWith("llm_"));

		expect(output).toContain(
			'llm_gateway_tokens_total{provider="anthropic",account="credential:6",credential_type="api_key",token_kind="cache_write"} 1',
		);
		expect(output).toContain(
			'llm_gateway_requests_total{provider="anthropic",account="credential:15",credential_type="oauth",outcome="aborted"} 1',
		);
		expect(output).toContain(
			'llm_gateway_estimated_cost_usd_total{provider="google",account="unknown",credential_type="oauth"} 1',
		);
		expect(output).toContain(
			'llm_gateway_estimated_cost_usd_total{provider="other",account="unknown",credential_type="api_key"} 1',
		);
		expect(output).toContain(
			'llm_api_key_limit_status{provider="anthropic",account="credential:6",model_class="haiku-5",limit_id="anthropic:api:haiku-5:output-tokens"} 1',
		);
		expect(output).toContain(
			'llm_api_key_report_fetched_at_seconds{provider="anthropic",account="credential:6",model_class="haiku-5"} 1700000000',
		);
		expect(samples).toHaveLength(484);
		expect(apiKeySeriesCeiling({ maxRoster: 6, providers: 3, modelClasses: 3 })).toBe(516);
	});
});
