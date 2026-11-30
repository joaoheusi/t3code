import * as Schema from "effect/Schema";

import { NonNegativeInt, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Uses the managed worktree folder; handoff detaches the provider, ending this turn and resuming there next run. */
export const WorktreeMcpHandoffInput = Schema.Struct({
  branch: TrimmedNonEmptyString,
  baseRef: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Default: checked-out branch.",
    }),
  ),
  startFromOrigin: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "True: fetch, start from the remote ref; check `startedFromOrigin`. Default: server setting.",
    }),
  ),
  runSetupScript: Schema.optional(
    Schema.Boolean.annotate({
      description: "Default true.",
    }),
  ),
  continuationPrompt: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(120_000)).annotate({
      description: "Work to resume in the worktree next turn. Omitted: thread waits.",
    }),
  ),
});
export type WorktreeMcpHandoffInput = typeof WorktreeMcpHandoffInput.Type;

export const WorktreeMcpSetupScriptStatus = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("started"),
    scriptName: TrimmedNonEmptyString,
    terminalId: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    status: Schema.Literal("no-script"),
  }),
  Schema.Struct({
    status: Schema.Literal("skipped"),
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    detail: Schema.String,
  }),
]);
export type WorktreeMcpSetupScriptStatus = typeof WorktreeMcpSetupScriptStatus.Type;

export const WorktreeMcpContinuationStatus = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("scheduled"),
    delivery: Schema.Literals(["started", "queued", "steered", "restarted"]),
  }),
  Schema.Struct({
    status: Schema.Literal("skipped"),
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    detail: Schema.String,
  }),
]);
export type WorktreeMcpContinuationStatus = typeof WorktreeMcpContinuationStatus.Type;

export const WorktreeMcpHandoffResult = Schema.Struct({
  worktreePath: TrimmedNonEmptyString,
  branch: TrimmedNonEmptyString,
  baseRef: TrimmedNonEmptyString,
  startedFromOrigin: Schema.Boolean,
  setupScript: WorktreeMcpSetupScriptStatus,
  continuation: WorktreeMcpContinuationStatus,
  note: Schema.String,
});
export type WorktreeMcpHandoffResult = typeof WorktreeMcpHandoffResult.Type;

export const WorktreeMcpStatusResult = Schema.Struct({
  attached: Schema.Boolean,
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  projectWorkspaceRoot: TrimmedNonEmptyString,
  defaultStartFromOrigin: Schema.Boolean.annotate({
    description: "`startFromOrigin` default for `t3_worktree_handoff`.",
  }),
});
export type WorktreeMcpStatusResult = typeof WorktreeMcpStatusResult.Type;

/** Either `worktreePath`, or `projectId` with `branch`. */
export const WorktreeMcpTarget = Schema.Struct({
  projectId: Schema.optional(ProjectId),
  branch: Schema.optional(TrimmedNonEmptyString),
  worktreePath: Schema.optional(TrimmedNonEmptyString),
});
export type WorktreeMcpTarget = typeof WorktreeMcpTarget.Type;

/** `idle` is a finished turn the user has not settled; only `settled` lets other work take the checkout. */
export const WorktreeMcpOwnerState = Schema.Literals([
  "pending_request",
  "running",
  "idle",
  "settled",
]);
export type WorktreeMcpOwnerState = typeof WorktreeMcpOwnerState.Type;

export const WorktreeMcpOwner = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  state: WorktreeMcpOwnerState,
});
export type WorktreeMcpOwner = typeof WorktreeMcpOwner.Type;

export const WorktreeMcpStateResult = Schema.Struct({
  projectId: ProjectId,
  branch: Schema.NullOr(TrimmedNonEmptyString),
  localBranchExists: Schema.Boolean,
  remoteBranchExists: Schema.Boolean,
  /** Commits on the local branch and not on `origin/<branch>`; null when either is missing. */
  ahead: Schema.NullOr(NonNegativeInt),
  behind: Schema.NullOr(NonNegativeInt),
  /** Empty while `localBranchExists`: the branch has no worktree. */
  worktrees: Schema.Array(
    Schema.Struct({
      path: TrimmedNonEmptyString,
      dirty: Schema.Boolean,
      owners: Schema.Array(WorktreeMcpOwner),
    }),
  ),
});
export type WorktreeMcpStateResult = typeof WorktreeMcpStateResult.Type;

export const WorktreeMcpFastForwardResult = Schema.Struct({
  projectId: ProjectId,
  branch: TrimmedNonEmptyString,
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  previousCommit: TrimmedNonEmptyString,
  commit: TrimmedNonEmptyString,
  updated: Schema.Boolean,
});
export type WorktreeMcpFastForwardResult = typeof WorktreeMcpFastForwardResult.Type;

export class WorktreeMcpFailure extends Schema.TaggedError<WorktreeMcpFailure>()(
  "WorktreeMcpFailure",
  {
    code: Schema.Literals([
      "capability_denied",
      "thread_not_found",
      "project_not_found",
      "already_in_worktree",
      "handoff_in_progress",
      "invalid_request",
      "operation_failed",
      "thread_credential_required",
    ]),
    message: Schema.String,
  },
) {}
