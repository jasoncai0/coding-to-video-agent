import type { TaskState } from "./types.js";

const VALID_TRANSITIONS: Record<TaskState, TaskState[]> = {
  INIT: ["AUDIO_PREP", "FAILED"],
  AUDIO_PREP: ["PLANNING", "FAILED"],
  PLANNING: ["WAIT_APPROVAL", "CODING", "FAILED"],
  WAIT_APPROVAL: ["CODING", "CANCELLED"],
  CODING: ["VERIFYING", "FAILED"],
  VERIFYING: ["CODING", "PREVIEW_READY", "DEGRADED_PREVIEW", "FAILED"],
  PREVIEW_READY: ["HUMAN_EDITING", "RENDERING", "PLANNING"],
  DEGRADED_PREVIEW: ["HUMAN_EDITING", "RENDERING", "PLANNING"],
  HUMAN_EDITING: ["PREVIEW_READY", "PLANNING", "RENDERING"],
  RENDERING: ["PUBLISHED", "FAILED"],
  PUBLISHED: ["HUMAN_EDITING", "PLANNING"],
  FAILED: [],
  CANCELLED: [],
};

export interface StateTransitionEvent {
  from: TaskState;
  to: TaskState;
  at: string;
  reason?: string;
}

export class TaskStateMachine {
  private current: TaskState = "INIT";
  private readonly history: StateTransitionEvent[] = [];

  constructor(initialState: TaskState = "INIT") {
    this.current = initialState;
  }

  get state(): TaskState {
    return this.current;
  }

  get transitions(): readonly StateTransitionEvent[] {
    return this.history;
  }

  transition(next: TaskState, reason?: string): void {
    const allowed = VALID_TRANSITIONS[this.current];
    if (!allowed.includes(next)) {
      throw new Error(
        `Invalid task state transition: ${this.current} -> ${next} (allowed: ${allowed.join(", ") || "none"})`
      );
    }
    this.history.push({
      from: this.current,
      to: next,
      at: new Date().toISOString(),
      reason,
    });
    this.current = next;
  }
}
