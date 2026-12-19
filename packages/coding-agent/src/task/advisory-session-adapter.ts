import type { AgentSessionEvent } from "../session/agent-session-events";
import type { AdvisoryEvent } from "./advisory-snapshot-source";

/** Maps lifecycle events to normalized advisory events; unrelated events are ignored. */
export function advisoryEventOf(
	event: AgentSessionEvent,
	at: number,
	writes = new Map<string, boolean>(),
): AdvisoryEvent | undefined {
	switch (event.type) {
		case "agent_start":
			return { kind: "ready", at };
		case "tool_execution_start":
			if (event.toolName === "write") {
				const args = event.args;
				const path = typeof args === "object" && args !== null && "path" in args ? args.path : undefined;
				writes.set(event.toolCallId, typeof path === "string" && !/^[a-z][a-z\d+.-]*:\/\//i.test(path));
			}
			return {
				kind: "blocked-start",
				at,
				token: `tool:${event.toolCallId}`,
				reason: event.toolName === "ask" ? "ask" : event.toolName === "wait" ? "wait" : "tool",
			};
		case "tool_execution_end": {
			const tool = event.toolName;
			const fileWrite = writes.get(event.toolCallId) === true;
			writes.delete(event.toolCallId);
			if (tool === "edit" || tool === "apply_patch" || (tool === "write" && fileWrite)) {
				const details = event.result?.details;
				const reason =
					event.isError &&
					typeof details === "object" &&
					details !== null &&
					"errorKind" in details &&
					typeof details.errorKind === "string"
						? details.errorKind
						: undefined;
				return {
					kind: "blocked-end",
					at,
					token: `tool:${event.toolCallId}`,
					tool: tool === "write" ? "write" : "edit",
					ok: !event.isError,
					...(reason ? { reason } : {}),
				};
			}
			return { kind: "blocked-end", at, token: `tool:${event.toolCallId}` };
		}
		case "auto_retry_start":
			return { kind: "blocked-start", at, token: "retry", reason: "retry" };
		case "auto_retry_end":
			return { kind: "blocked-end", at, token: "retry" };
		case "auto_compaction_start":
			return { kind: "blocked-start", at, token: "compaction", reason: "compaction" };
		case "auto_compaction_end":
			return { kind: "blocked-end", at, token: "compaction" };
		case "message_persisted":
			return { kind: "assistant-usage", id: event.id, usage: event.usage };
		default:
			return undefined;
	}
}
