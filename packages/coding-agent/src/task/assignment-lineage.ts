import type {
	AdvisoryMessagingSupport,
	AssignmentMetadata,
	AssignmentRef,
} from "../extensibility/extensions/task-advisory";

export interface AssignmentBinding {
	ref: AssignmentRef;
	instanceId: string;
	parentInstanceId: string;
	branchId: string;
	messaging: AdvisoryMessagingSupport;
	metadata?: AssignmentMetadata;
	phase: "running" | "terminal";
}

export interface AdvisoryTransportBinding {
	ref: AssignmentRef;
	senderInstanceId: string;
	recipientInstanceId: string;
	branchId: string;
	requestId?: string;
}

export type AdvisoryBindingFailure = "stale-assignment" | "stale-parent-branch" | "stale-instance";

interface PendingAssignment {
	ref: AssignmentRef;
	instanceId?: string;
	parentInstanceId?: string;
	branchId: string;
	childBranchId: string;
	messaging: AdvisoryMessagingSupport;
	metadata?: AssignmentMetadata;
	phase: "running" | "terminal";
}

/** Live assignment identities. The owner wires session attachment and lifecycle transitions. */
export class AssignmentLineage {
	readonly #assignments = new Map<string, PendingAssignment>();
	readonly #branches = new Map<string, string>();
	readonly #instances = new Map<string, string>();
	readonly #orphaned = new Set<string>();
	readonly #parked = new Map<string, string>();
	readonly #mintListeners = new Set<(ref: AssignmentRef) => void>();
	readonly #terminalListeners = new Set<(assignmentId: string) => void>();
	readonly #parkListeners = new Set<(sessionId: string) => void>();
	readonly #resumeListeners = new Set<(sessionId: string) => void>();

	onResumeOrRelease(listener: (sessionId: string) => void): () => void {
		this.#resumeListeners.add(listener);
		return () => this.#resumeListeners.delete(listener);
	}

	onPark(listener: (sessionId: string) => void): () => void {
		this.#parkListeners.add(listener);
		return () => this.#parkListeners.delete(listener);
	}

	onTerminal(listener: (assignmentId: string) => void): () => void {
		this.#terminalListeners.add(listener);
		return () => this.#terminalListeners.delete(listener);
	}

	onMint(listener: (ref: AssignmentRef) => void): () => void {
		this.#mintListeners.add(listener);
		return () => this.#mintListeners.delete(listener);
	}

	branch(sessionId: string): string {
		let branch = this.#branches.get(sessionId);
		if (!branch) {
			branch = crypto.randomUUID();
			this.#branches.set(sessionId, branch);
		}
		return branch;
	}

	navigate(sessionId: string): void {
		this.#branches.set(sessionId, crypto.randomUUID());
	}

	parkSession(sessionId: string): void {
		const instanceId = this.#instances.get(sessionId);
		if (instanceId) this.disposeSession(sessionId, instanceId, "park");
	}

	expireParked(sessionId: string): void {
		if (!this.#parked.delete(sessionId)) return;
		for (const listener of this.#resumeListeners) listener(sessionId);
		const own = this.#assignments.get(sessionId);
		if (own) for (const listener of this.#terminalListeners) listener(own.ref.assignmentId);
		this.#branches.delete(sessionId);
		this.#assignments.delete(sessionId);
		for (const [childId, assignment] of this.#assignments) {
			if (assignment.ref.parentSessionId !== sessionId) continue;
			for (const listener of this.#terminalListeners) listener(assignment.ref.assignmentId);
			this.#assignments.delete(childId);
			this.#orphaned.add(childId);
		}
	}

	disposeSession(sessionId: string, instanceId: string, reason: "park" | "dispose" = "dispose"): void {
		if (this.#instances.get(sessionId) !== instanceId) return;
		if (reason === "park") {
			for (const listener of this.#parkListeners) listener(sessionId);
			this.#parked.set(sessionId, this.branch(sessionId));
			this.#instances.delete(sessionId);
			return;
		}
		this.#parked.delete(sessionId);
		for (const listener of this.#resumeListeners) listener(sessionId);
		const own = this.#assignments.get(sessionId);
		if (own) for (const listener of this.#terminalListeners) listener(own.ref.assignmentId);
		this.#instances.delete(sessionId);
		this.#branches.delete(sessionId);
		this.#assignments.delete(sessionId);
		this.#orphaned.delete(sessionId);
		for (const [childId, assignment] of this.#assignments) {
			if (assignment.ref.parentSessionId !== sessionId) continue;
			for (const listener of this.#terminalListeners) listener(assignment.ref.assignmentId);
			this.#assignments.delete(childId);
			this.#orphaned.add(childId);
		}
	}

	mint(
		childSessionId: string,
		parentSessionId: string,
		branchId = this.branch(parentSessionId),
		messaging: AdvisoryMessagingSupport = { status: "supported" },
		metadata?: AssignmentMetadata,
	): AssignmentRef {
		const previous = this.#assignments.get(childSessionId);
		if (previous) for (const listener of this.#terminalListeners) listener(previous.ref.assignmentId);
		const ref: AssignmentRef = {
			childSessionId,
			parentSessionId,
			parentBranchId: branchId,
			assignmentId: crypto.randomUUID(),
		};
		this.#assignments.set(childSessionId, {
			ref,
			branchId,
			childBranchId: this.branch(childSessionId),
			phase: "running",
			messaging,
			...(metadata ? { metadata } : {}),
		});
		this.#orphaned.delete(childSessionId);
		for (const listener of this.#mintListeners) listener(ref);
		return ref;
	}

	attach(sessionId: string, instanceId: string): void {
		this.#instances.set(sessionId, instanceId);
		const parkedBranch = this.#parked.get(sessionId);
		if (parkedBranch !== undefined) {
			for (const listener of this.#resumeListeners) listener(sessionId);
			this.#parked.delete(sessionId);
			for (const [childId, child] of this.#assignments) {
				if (child.ref.parentSessionId !== sessionId) continue;
				if (this.branch(sessionId) === parkedBranch && child.branchId === parkedBranch)
					child.parentInstanceId = instanceId;
				else {
					this.#assignments.delete(childId);
					this.#orphaned.add(childId);
				}
			}
			const own = this.#assignments.get(sessionId);
			if (own)
				this.mint(
					sessionId,
					own.ref.parentSessionId,
					this.branch(own.ref.parentSessionId),
					own.messaging,
					own.metadata,
				);
		}
		const assignment = this.#assignments.get(sessionId);
		if (assignment) {
			assignment.instanceId = instanceId;
			assignment.parentInstanceId = this.#instances.get(assignment.ref.parentSessionId);
		}
	}

	terminal(sessionId: string, assignmentId: string): void {
		const assignment = this.#assignments.get(sessionId);
		if (assignment?.ref.assignmentId === assignmentId) {
			assignment.phase = "terminal";
			for (const listener of this.#terminalListeners) listener(assignmentId);
		}
	}

	wake(sessionId: string): void {
		const assignment = this.#assignments.get(sessionId);
		if (!assignment || assignment.phase !== "terminal") return;
		const instanceId = assignment.instanceId;
		this.mint(
			sessionId,
			assignment.ref.parentSessionId,
			this.branch(assignment.ref.parentSessionId),
			assignment.messaging,
			assignment.metadata,
		);
		if (instanceId) this.attach(sessionId, instanceId);
	}

	getAssignment(sessionId: string): AssignmentBinding | undefined {
		const assignment = this.#assignments.get(sessionId);
		if (
			!assignment?.instanceId ||
			!assignment.parentInstanceId ||
			this.#orphaned.has(assignment.ref.parentSessionId) ||
			this.#instances.get(assignment.ref.parentSessionId) !== assignment.parentInstanceId ||
			this.branch(assignment.ref.parentSessionId) !== assignment.branchId ||
			this.branch(sessionId) !== assignment.childBranchId
		)
			return undefined;
		return {
			ref: assignment.ref,
			instanceId: assignment.instanceId,
			parentInstanceId: assignment.parentInstanceId,
			branchId: assignment.branchId,
			phase: assignment.phase,
			messaging: assignment.messaging,
			...(assignment.metadata ? { metadata: assignment.metadata } : {}),
		};
	}

	assignmentIdOf(sessionId: string): string | undefined {
		return this.#assignments.get(sessionId)?.ref.assignmentId;
	}

	messagingOf(sessionId: string): AdvisoryMessagingSupport | undefined {
		return this.#assignments.get(sessionId)?.messaging;
	}

	metadataOf(sessionId: string): AssignmentMetadata | undefined {
		return this.#assignments.get(sessionId)?.metadata;
	}

	isCurrent(ref: AssignmentRef, instanceId: string, branchId: string): boolean {
		const current = this.getAssignment(ref.childSessionId);
		return (
			current !== undefined &&
			current.phase === "running" &&
			current.instanceId === instanceId &&
			current.branchId === branchId &&
			current.ref.assignmentId === ref.assignmentId &&
			current.ref.parentSessionId === ref.parentSessionId &&
			current.ref.parentBranchId === ref.parentBranchId
		);
	}

	validateBinding(
		binding: AdvisoryTransportBinding,
		senderSessionId: string,
		recipientSessionId: string,
		admitted = false,
	): AdvisoryBindingFailure | undefined {
		const assignment = this.#assignments.get(binding.ref.childSessionId);
		if (
			!assignment ||
			assignment.ref.assignmentId !== binding.ref.assignmentId ||
			(!admitted && assignment.phase !== "running") ||
			assignment.ref.parentSessionId !== binding.ref.parentSessionId ||
			assignment.ref.parentBranchId !== binding.ref.parentBranchId
		)
			return "stale-assignment";
		if (
			assignment.branchId !== binding.branchId ||
			this.branch(binding.ref.parentSessionId) !== binding.branchId ||
			this.branch(binding.ref.childSessionId) !== assignment.childBranchId
		)
			return "stale-parent-branch";
		const child = assignment.instanceId;
		const parent = assignment.parentInstanceId;
		const childToParent =
			senderSessionId === binding.ref.childSessionId &&
			recipientSessionId === binding.ref.parentSessionId &&
			binding.senderInstanceId === child &&
			binding.recipientInstanceId === parent;
		const parentToChild =
			senderSessionId === binding.ref.parentSessionId &&
			recipientSessionId === binding.ref.childSessionId &&
			binding.senderInstanceId === parent &&
			binding.recipientInstanceId === child;
		if (
			!child ||
			!parent ||
			this.#orphaned.has(binding.ref.parentSessionId) ||
			this.#instances.get(binding.ref.childSessionId) !== child ||
			this.#instances.get(binding.ref.parentSessionId) !== parent ||
			(!childToParent && !parentToChild)
		)
			return "stale-instance";
		return undefined;
	}

	children(parentSessionId: string): AssignmentBinding[] {
		const children: AssignmentBinding[] = [];
		for (const assignment of this.#assignments.values()) {
			if (assignment.ref.parentSessionId !== parentSessionId) continue;
			const binding = this.getAssignment(assignment.ref.childSessionId);
			if (binding) children.push(binding);
		}
		return children;
	}
}
