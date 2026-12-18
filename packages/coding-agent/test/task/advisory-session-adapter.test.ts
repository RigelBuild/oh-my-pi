import { expect, test } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { AgentSession } from "../../src/session/agent-session";
import { SessionManager } from "../../src/session/session-manager";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { advisoryEventOf } from "../../src/task/advisory-session-adapter";
import { AdvisorySnapshotSource } from "../../src/task/advisory-snapshot-source";
import type { AgentSessionEvent } from "../../src/session/agent-session-events";

const source = new AdvisorySnapshotSource();
const events: Array<[AgentSessionEvent, number]> = [
	[{ type: "agent_start" } as AgentSessionEvent, 0],
	[{ type: "tool_execution_start", toolCallId: "first", toolName: "ask", args: {} } as AgentSessionEvent, 10],
	[{ type: "tool_execution_start", toolCallId: "second", toolName: "edit", args: {} } as AgentSessionEvent, 20],
	[
		{
			type: "tool_execution_end",
			toolCallId: "first",
			toolName: "ask",
			result: { content: [] },
			isError: false,
		} as AgentSessionEvent,
		30,
	],
	[{ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 1, errorMessage: "retry" }, 40],
	[{ type: "auto_compaction_start", reason: "threshold", action: "context-full" }, 50],
	[{ type: "auto_retry_end", success: true, attempt: 1 }, 60],
	[{ type: "auto_compaction_end", action: "context-full", result: undefined, aborted: false, willRetry: false }, 70],
	[{ type: "agent_start" } as AgentSessionEvent, 80],
	[{ type: "message_persisted", id: "assistant-1", usage: { input: 3, output: 2 } }, 90],
	[{ type: "message_persisted", id: "assistant-1", usage: { input: 3, output: 2 } }, 100],
	[
		{
			type: "tool_execution_end",
			toolCallId: "second",
			toolName: "edit",
			result: { content: [] },
			isError: false,
		} as AgentSessionEvent,
		110,
	],
];

test("maps lifecycle events and the source handles repeated readiness and usage ids once", () => {
	for (const [event, at] of events) {
		const mapped = advisoryEventOf(event, at);
		if (mapped) source.accept(mapped);
		if (at === 30) expect(source.snapshot(40)).toMatchObject({ unblockedMs: 10, waitReasons: ["tool"] });
	}
	expect(source.snapshot(120)).toEqual({
		wallMs: 120,
		unblockedMs: 20,
		waitReasons: [],
		workTokens: 5,
		completedToolCalls: 2,
		usagePartial: false,
	});
});

test("ignores unrelated session events", () => {
	expect(advisoryEventOf({ type: "model_changed" }, 1)).toBeUndefined();
});

test("normalizes mutation results without forwarding private result content", () => {
	const writes = new Map<string, boolean>();
	advisoryEventOf(
		{
			type: "tool_execution_start",
			toolCallId: "call",
			toolName: "write",
			args: { path: "file.txt" },
		} as AgentSessionEvent,
		6,
		writes,
	);
	const event = {
		type: "tool_execution_end",
		toolCallId: "call",
		toolName: "write",
		result: {
			content: [{ type: "text", text: "private path and error" }],
			details: { errorKind: "stale_tag", resolvedPath: "/private/path" },
		},
		isError: true,
	} as AgentSessionEvent;
	expect(advisoryEventOf(event, 7, writes)).toEqual({
		kind: "blocked-end",
		at: 7,
		token: "tool:call",
		tool: "write",
		ok: false,
		reason: "stale_tag",
	});
	const successfulEvent = {
		type: "tool_execution_end",
		toolCallId: "successful-call",
		toolName: "edit",
		result: {
			content: [{ type: "text", text: "private successful content" }],
			details: { errorKind: "stale_tag", resolvedPath: "/private/success-path" },
		},
		isError: false,
	} as AgentSessionEvent;
	expect(advisoryEventOf(successfulEvent, 8)).toEqual({
		kind: "blocked-end",
		at: 8,
		token: "tool:successful-call",
		tool: "edit",
		ok: true,
	});
});

test("only file writes and actual edits produce mutation outcomes", () => {
	const writes = new Map<string, boolean>();
	for (const [id, path] of [
		["file", "src/file.ts"],
		["xd", "xd://resolve"],
		["local", "local://note"],
		["agent", "agent://peer"],
		["out", "out://result"],
	] as const) {
		advisoryEventOf(
			{ type: "tool_execution_start", toolCallId: id, toolName: "write", args: { path } } as AgentSessionEvent,
			1,
			writes,
		);
	}
	for (const id of ["out", "file", "agent", "local", "xd"]) {
		const event = {
			type: "tool_execution_end",
			toolCallId: id,
			toolName: "write",
			result: { content: [] },
			isError: false,
		} as AgentSessionEvent;
		const result = advisoryEventOf(event, 2, writes);
		expect(result).toEqual(
			id === "file"
				? { kind: "blocked-end", at: 2, token: `tool:${id}`, tool: "write", ok: true }
				: { kind: "blocked-end", at: 2, token: `tool:${id}` },
		);
	}
	for (const [tool, expected] of [
		["ast_edit", undefined],
		["apply_patch", "edit"],
		["edit", "edit"],
	] as const) {
		const event = {
			type: "tool_execution_end",
			toolCallId: tool,
			toolName: tool,
			result: { content: [] },
			isError: false,
		} as AgentSessionEvent;
		expect(advisoryEventOf(event, 3, writes)).toEqual(
			expected
				? { kind: "blocked-end", at: 3, token: `tool:${tool}`, tool: expected, ok: true }
				: { kind: "blocked-end", at: 3, token: `tool:${tool}` },
		);
	}
});

test("real session emits one persisted identity", async () => {
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("mock", "test-key");
	const mock = createMockModel({ responses: [{ content: ["done"] }] });
	const manager = SessionManager.inMemory();
	const agent = new Agent({
		initialState: { model: mock.model, systemPrompt: ["test"], tools: [], messages: [] },
		streamFn: mock.stream,
	});
	const session = new AgentSession({
		agent,
		sessionManager: manager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(auth),
	});
	const snapshot = new AdvisorySnapshotSource();
	const ids: string[] = [];
	try {
		session.subscribe(event => {
			const mapped = advisoryEventOf(event, performance.now());
			if (mapped) snapshot.accept(mapped);
			if (event.type === "message_persisted") {
				ids.push(event.id);
				if (mapped) snapshot.accept(mapped);
			}
		});
		await session.prompt("hello");
		expect(ids).toHaveLength(1);
		expect(manager.getEntries().some(entry => entry.id === ids[0])).toBe(true);
		expect(snapshot.snapshot(performance.now())).toBeDefined();
	} finally {
		await session.dispose();
		auth.close();
	}
});
