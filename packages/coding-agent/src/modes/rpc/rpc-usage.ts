/**
 * `get_usage_reports`: how much of each provider limit is used, as `/usage` shows it, served over RPC.
 */
import { type UsageLimit, type UsageReport, usageSubscriptionPlan } from "@oh-my-pi/pi-ai";
import { usageReportMetadataValue } from "@oh-my-pi/pi-ai/auth/usage-report";
import type { AgentSession } from "../../session/agent-session";
import { displayUsageReports } from "../../session/usage-display";
import { requestUsageReports } from "../../slash-commands/helpers/usage-report";

/** What names an account to the user; providers fill in what they report. */
export interface RpcUsageAccount {
	/** Row id of the stored credential, which tells apart accounts that report nothing else. */
	credentialId?: number;
	email?: string;
	accountId?: string;
	orgName?: string;
	plan?: string;
}

/** One account's limits. */
export interface RpcUsageReport extends Pick<UsageReport, "provider" | "fetchedAt"> {
	/** Whether this is the stored account the session last picked for the provider. */
	active: boolean;
	account: RpcUsageAccount;
	limits: Pick<UsageLimit, "id" | "label" | "window" | "amount" | "status">[];
}

/**
 * Limits of every account that reports any. Reads the auth storage directly: `AgentSession.fetchUsageReports`
 * also starts the salvage sweep, which can spend a saved reset or ask to, and a client showing usage must do neither.
 */
export async function readRpcUsageReports(
	session: Pick<AgentSession, "settings" | "modelRegistry" | "sessionId">,
): Promise<RpcUsageReport[]> {
	const { settings, modelRegistry, sessionId } = session;
	const { authStorage } = modelRegistry;
	const reports = await requestUsageReports({
		settings,
		modelRegistry,
		fetchUsageReports: () =>
			authStorage.usage.reports({ baseUrlResolver: provider => modelRegistry.getProviderBaseUrl(provider) }),
	});
	return displayUsageReports(reports ?? [])
		.filter(report => report.limits.length > 0)
		.map(report => {
			const { provider, fetchedAt, limits, metadata = {} } = report;
			const credentialId = typeof metadata.credentialId === "number" ? metadata.credentialId : undefined;
			// `sticky` covers stored API keys; it hides a login while an env key exists, though the login is served first.
			const picked =
				authStorage.oauth.accounts(provider, sessionId).find(account => account.active)?.credentialId ??
				authStorage.sessions.sticky?.(provider, sessionId)?.credentialId;
			// Reports merged from several rows of one account carry every row id.
			const rows = Array.isArray(metadata.credentialIds) ? metadata.credentialIds : [credentialId];
			return {
				provider,
				fetchedAt,
				active: picked !== undefined && rows.includes(picked),
				account: {
					credentialId,
					email: usageReportMetadataValue(report, "email"),
					accountId: usageReportMetadataValue(report, "accountId"),
					orgName: usageReportMetadataValue(report, "orgName"),
					plan: usageSubscriptionPlan(report) ?? usageReportMetadataValue(report, "planType"),
				},
				limits: limits.map(({ id, label, window, amount, status }) => ({ id, label, window, amount, status })),
			};
		});
}
