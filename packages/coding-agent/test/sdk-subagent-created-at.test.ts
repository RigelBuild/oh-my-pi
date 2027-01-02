import { afterEach, expect, setSystemTime, test } from "bun:test";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

afterEach(() => {
	setSystemTime();
	AgentRegistry.resetGlobalForTests();
});

// Clients sort agents by this time, so a restart must not reorder them.
test("a subagent keeps its creation time when a restarted host recovers it", async () => {
	using tempDir = TempDir.createSync("@omp-subagent-created-at-");
	const cwd = tempDir.path();
	const parentFile = path.join(cwd, "parent.jsonl");
	await Bun.write(parentFile, "");
	// Session setup takes time in a real spawn: registration is always later than the transcript header.
	setSystemTime(new Date(Date.now() - 5_000));
	const sessionManager = await SessionManager.open(path.join(cwd, "parent", "Worker.jsonl"));
	setSystemTime();

	const authStorage = createInMemoryAuthStorage();
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		authStorage,
		modelRegistry: new ModelRegistry(authStorage, path.join(cwd, "models.yml")),
		settings: Settings.isolated(),
		sessionManager,
		agentId: "Worker",
		parentTaskPrefix: "Worker",
		parentAgentId: "Main",
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		rules: [],
		preloadedCustomToolPaths: [],
		toolNames: ["read"],
	});
	let createdAt: number;
	try {
		const ref = AgentRegistry.global().get("Worker");
		expect(ref?.kind).toBe("sub");
		createdAt = ref!.createdAt;
		sessionManager.appendSessionInit({ systemPrompt: ["prompt"], task: "task", tools: ["read"] });
		await sessionManager.ensureOnDisk();
		await sessionManager.flush();
	} finally {
		await session.dispose();
		authStorage.close();
	}

	AgentRegistry.resetGlobalForTests();
	const restarted = AgentRegistry.global();
	await registerPersistedSubagents(restarted, parentFile);
	expect(restarted.get("Worker")?.createdAt).toBe(createdAt);
});
