import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type { UsageLimit, UsageProvider } from "@oh-my-pi/pi-ai";
import { AuthBrokerClient, RemoteAuthCredentialStore, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { readRpcUsageReports } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-usage";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";

const HOUR = 3_600_000;
const NOW = Date.now();
const SESSION = "session";

const limit = (id: string, hours: number, usedFraction: number): UsageLimit => ({
	id,
	label: id,
	scope: { provider: "anthropic", windowId: id, shared: true },
	window: { id, label: id, durationMs: hours * HOUR, resetsAt: NOW + hours * HOUR },
	amount: { usedFraction, unit: "percent" },
	status: usedFraction >= 1 ? "exhausted" : "ok",
});

describe("RPC get_usage_reports", () => {
	let limits: UsageLimit[];
	let probesFail: boolean;
	let authStorage: AuthStorage;

	const usageProviderResolver = (provider: string): UsageProvider | undefined => ({
		id: provider,
		fetchUsage: async ({ credential }) =>
			probesFail
				? null
				: {
						provider,
						fetchedAt: NOW,
						limits,
						resetCredits: { availableCount: 1 },
						metadata: {
							email: credential.email,
							subscriptionPlan: "Max 20x",
							endpoint: "https://internal.example",
						},
						raw: { internal: "provider payload" },
					},
		parseRateLimitHeaders: () => ({ provider, fetchedAt: Date.now(), limits }),
	});

	beforeEach(async () => {
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		limits = [limit("5h", 5, 0.5)];
		probesFail = false;
		authStorage = await AuthStorage.create(":memory:", { usageProviderResolver });
		await authStorage.credentials.set(
			"anthropic",
			["first", "second"].map(name => ({
				type: "oauth" as const,
				access: `access-${name}`,
				refresh: `refresh-${name}`,
				expires: NOW + HOUR,
				accountId: `account-${name}`,
				email: `${name}@example.com`,
			})),
		);
	});

	afterEach(() => {
		authStorage.close();
		vi.restoreAllMocks();
	});

	const read = (storage = authStorage) =>
		readRpcUsageReports({
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(storage, undefined, { ignoreLocalModelConfig: true }),
			sessionId: SESSION,
		});
	/** An env key is an account of its own, without an email. */
	const activeByEmail = async (storage?: AuthStorage) =>
		Object.fromEntries((await read(storage)).map(({ account, active }) => [account.email ?? "env key", active]));
	const pinSecond = (storage: AuthStorage) => {
		const second = storage.oauth.accounts("anthropic").find(account => account.email === "second@example.com");
		storage.sessions.pin("anthropic", SESSION, second!.credentialId);
	};

	test.each([
		["without an env key", undefined, {}],
		["with an env key, which a login outranks", "env-key", { "env key": false }],
	])("marks no account until the session has picked one, then only that one (%s)", async (_name, envKey, env) => {
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(envKey);
		expect(await activeByEmail()).toEqual({ "first@example.com": false, "second@example.com": false, ...env });

		pinSecond(authStorage);
		expect(await authStorage.keys.get("anthropic", SESSION)).toBe("access-second");
		expect(await activeByEmail()).toEqual({ "first@example.com": false, "second@example.com": true, ...env });
	});

	test("marks the stored API key that serves the session", async () => {
		await authStorage.credentials.remove("anthropic");
		await authStorage.credentials.set("ollama-cloud", [
			{ type: "api_key", key: "key-first" },
			{ type: "api_key", key: "key-second" },
		]);
		const served = await authStorage.keys.get("ollama-cloud", SESSION);
		const row = authStorage.credentials
			.list("ollama-cloud")
			.find(({ credential }) => credential.type === "api_key" && credential.key === served);

		const reports = await read();
		expect(reports).toHaveLength(2);
		expect(reports.filter(entry => entry.active).map(entry => entry.account.credentialId)).toEqual([row!.id]);
	});

	test.each([
		["its probes", false, { "first@example.com": false, "second@example.com": true }],
		["only the session's response headers", true, { "second@example.com": true }],
	])("marks the picked account when an auth broker's reports come from %s", async (_name, failing, expected) => {
		probesFail = failing;
		const handle = startAuthBroker({
			storage: authStorage,
			bind: "127.0.0.1:0",
			bearerTokens: ["token"],
			disableRefresher: true,
		});
		const client = new AuthBrokerClient({ url: handle.url, token: "token" });
		const initial = await client.fetchSnapshot();
		if (initial.status !== 200) throw new Error("Expected a broker snapshot");
		const remote = new AuthStorage(
			new RemoteAuthCredentialStore({ client, initialSnapshot: initial.snapshot, streamSnapshots: false }),
			{ usageProviderResolver },
		);
		try {
			await remote.credentials.reload();
			pinSecond(remote);
			if (failing) expect(remote.usage.ingestHeaders("anthropic", {}, { sessionId: SESSION })).toBe(true);
			expect(await activeByEmail(remote)).toEqual(expected);
		} finally {
			remote.close();
			await handle.close();
		}
	});

	test("shows a window as exhausted while a longer one is used up, until that one resets", async () => {
		const spent = limit("7d", 168, 1);
		limits = [limit("5h", 5, 0), spent];
		const [entry] = await read();
		expect(entry!.limits).toMatchObject([
			{ id: "5h", status: "exhausted", amount: { usedFraction: 1 }, window: { resetsAt: spent.window!.resetsAt } },
			{ id: "7d", status: "exhausted", amount: { usedFraction: 1 } },
		]);
	});

	test("sends the account and its limits, without provider internals", async () => {
		const first = (await read()).find(entry => entry.account.email === "first@example.com");
		expect(JSON.parse(JSON.stringify(first))).toEqual({
			provider: "anthropic",
			fetchedAt: NOW,
			active: false,
			account: {
				credentialId: authStorage.credentials.list("anthropic")[0]!.id,
				email: "first@example.com",
				plan: "Max 20x",
			},
			limits: [
				{
					id: "5h",
					label: "5h",
					window: { id: "5h", label: "5h", durationMs: 5 * HOUR, resetsAt: NOW + 5 * HOUR },
					amount: { usedFraction: 0.5, unit: "percent" },
					status: "ok",
				},
			],
		});
	});

	test("leaves out accounts that report no limits", async () => {
		limits = [];
		expect(await read()).toEqual([]);
	});
});
