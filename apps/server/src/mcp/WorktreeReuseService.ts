import {
  OrchestratorMcpFailure,
  type Project,
  type ProjectId,
  type ThreadId,
  type WorktreeMcpFastForwardResult,
  type WorktreeMcpOwner,
  type WorktreeMcpStateResult,
  type WorktreeMcpTarget,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { threadIdle } from "../storageCleanup.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { STATUS_UPSTREAM_REFRESH_ENV } from "../vcs/GitVcsDriverCore.ts";

/** Reuses a branch's existing work on this host: who holds its worktree, and fast-forwards that never discard anything. */
export class WorktreeReuseService extends Context.Service<
  WorktreeReuseService,
  {
    readonly state: (
      input: WorktreeMcpTarget,
    ) => Effect.Effect<WorktreeMcpStateResult, OrchestratorMcpFailure>;
    readonly fastForward: (
      input: WorktreeMcpTarget,
    ) => Effect.Effect<WorktreeMcpFastForwardResult, OrchestratorMcpFailure>;
    /** Refuses a path that is not one of the project's worktrees, or that a live thread outside `exclude` uses. */
    readonly assertBindable: (input: {
      readonly project: Pick<Project, "id" | "workspaceRoot">;
      readonly worktreePath: string;
      readonly exclude: ReadonlyArray<ThreadId>;
      /** A retry of an accepted launch only checks the path still belongs to the project. */
      readonly replay?: boolean;
    }) => Effect.Effect<void, OrchestratorMcpFailure>;
  }
>()("t3/mcp/WorktreeReuseService") {}

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

const notInProject = failure(
  "invalid_request",
  "worktreePath must be one of the project's git worktrees. t3_worktree_list shows them.",
);

/** Masks URL credentials and caps the length, so a log line never holds a secret or a flood. */
export const boundedDetail = (cause: unknown) =>
  (cause instanceof Error ? cause.message : String(cause))
    .replace(/(\/\/)[^/\s@]+@/g, "$1***@")
    .slice(0, 500);

const make = Effect.gen(function* () {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  const real = (path: string) => fileSystem.realPath(path).pipe(Effect.orElseSucceed(() => path));

  const run = (
    operation: string,
    cwd: string,
    args: ReadonlyArray<string>,
    options: { readonly timeoutMs?: number; readonly env?: NodeJS.ProcessEnv } = {},
  ) =>
    git
      .execute({
        operation: `WorktreeReuse.${operation}`,
        cwd,
        args,
        allowNonZeroExit: true,
        timeoutMs: options.timeoutMs ?? 15_000,
        ...(options.env === undefined ? {} : { env: options.env }),
      })
      .pipe(Effect.catch((cause) => gitFailed(operation, cause)));

  // Git output can quote a remote URL with credentials, so it stays in the server log.
  const gitFailed = (operation: string, cause: unknown) =>
    Effect.logWarning("Worktree reuse git command failed", {
      operation,
      detail: boundedDetail(cause),
    }).pipe(
      Effect.andThen(Effect.fail(failure("orchestration_error", `git ${operation} failed.`))),
    );

  const succeeded = (operation: string, cwd: string, args: ReadonlyArray<string>) =>
    run(operation, cwd, args).pipe(
      Effect.flatMap((result) =>
        result.exitCode === 0
          ? Effect.succeed(result.stdout.trim())
          : gitFailed(operation, result.stderr.trim()),
      ),
    );

  const loadProject = (projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      Effect.mapError(() => failure("orchestration_error", "The project could not be read.")),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(failure("invalid_request", "The project was not found.")),
          onSome: Effect.succeed,
        }),
      ),
    );

  /** Every branch checkout in the project's worktrees, keyed by real path. */
  const worktreeBranches = (workspaceRoot: string) =>
    git.listWorktreeBranches(workspaceRoot).pipe(
      Effect.catch((cause) => gitFailed("worktree list", cause)),
      Effect.flatMap((branches) =>
        Effect.forEach(branches, ({ branch, path }) =>
          real(path).pipe(Effect.map((key) => ({ branch, path, key }))),
        ),
      ),
    );

  const requireProjectWorktree = Effect.fn("WorktreeReuseService.requireProjectWorktree")(
    function* (workspaceRoot: string, worktreePath: string) {
      const target = yield* real(worktreePath);
      const paths = yield* git.listWorktreePaths(workspaceRoot).pipe(
        Effect.catch((cause) => gitFailed("worktree list", cause)),
        Effect.flatMap((paths) => Effect.forEach(paths, real)),
      );
      if (!paths.includes(target)) return yield* notInProject;
      return target;
    },
  );

  /** Every thread working in the checkout; a project-folder thread records no path and works in the root. */
  const owners = Effect.fn("WorktreeReuseService.owners")(function* (
    project: Pick<Project, "id" | "workspaceRoot">,
    worktreeKey: string,
    exclude: ReadonlyArray<ThreadId>,
  ) {
    const [snapshot, settings, now] = yield* Effect.all(
      [
        threads.getShellSnapshot({ projectId: project.id }),
        serverSettings.getSettings,
        Clock.currentTimeMillis,
      ],
      { concurrency: "unbounded" },
    ).pipe(
      Effect.mapError(() =>
        failure("orchestration_error", "The threads using this worktree could not be read."),
      ),
    );
    const keys = new Map<string, string>();
    const keyOf = (path: string) => {
      const known = keys.get(path);
      return known === undefined
        ? real(path).pipe(Effect.tap((key) => Effect.sync(() => keys.set(path, key))))
        : Effect.succeed(known);
    };
    const found: Array<WorktreeMcpOwner> = [];
    for (const thread of [...snapshot.threads, ...snapshot.archivedThreads]) {
      if (exclude.includes(thread.id)) continue;
      if ((yield* keyOf(thread.worktreePath ?? project.workspaceRoot)) !== worktreeKey) continue;
      found.push({
        threadId: thread.id,
        title: thread.title,
        state:
          thread.pendingRuntimeRequest !== null
            ? "pending_request"
            : !threadIdle(thread, now, settings, thread.workspace?.operationId)
              ? "running"
              : thread.settledOverride === "settled" || thread.archivedAt !== null
                ? "settled"
                : "idle",
      });
    }
    return found;
  });

  const refuseLiveOwner = (found: ReadonlyArray<WorktreeMcpOwner>, worktreePath: string) => {
    const live = found.filter((owner) => owner.state !== "settled");
    return live.length === 0
      ? Effect.void
      : Effect.fail(
          failure(
            "worktree_in_use",
            `${worktreePath} is used by ${live
              .map((owner) => `thread "${owner.title}" (${owner.threadId}, ${owner.state})`)
              .join(", ")}. Settle the thread first.`,
          ),
        );
  };

  const resolveTarget = Effect.fn("WorktreeReuseService.resolveTarget")(function* (
    input: WorktreeMcpTarget,
  ) {
    if (input.worktreePath === undefined) {
      if (input.projectId === undefined || input.branch === undefined)
        return yield* failure("invalid_request", "Pass worktreePath, or projectId with branch.");
      const project = yield* loadProject(input.projectId);
      return { project, branch: input.branch as string | null, worktreePath: null };
    }
    const worktreePath = input.worktreePath;
    let project: Project | undefined;
    if (input.projectId !== undefined) {
      project = yield* loadProject(input.projectId);
    } else {
      // Any worktree lists them all, so one of them is the registered project root.
      const notWorktree = failure(
        "invalid_request",
        "worktreePath is not a worktree of a registered project.",
      );
      if (!(yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false))))
        return yield* notWorktree;
      // Only Git saying "not a work tree" is permanent; a timeout stays retryable.
      const inside = yield* run("rev-parse", worktreePath, ["rev-parse", "--is-inside-work-tree"]);
      if (inside.exitCode !== 0) return yield* notWorktree;
      const listed = yield* git
        .listWorktreePaths(worktreePath)
        .pipe(Effect.catch((cause) => gitFailed("worktree list", cause)));
      for (const candidate of listed) {
        const match = yield* projects
          .getByWorkspaceRoot(candidate)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(match)) {
          project = match.value;
          break;
        }
      }
      if (project === undefined)
        return yield* failure(
          "invalid_request",
          "worktreePath is not a worktree of a registered project.",
        );
    }
    const key = yield* requireProjectWorktree(project.workspaceRoot, worktreePath);
    const checkedOut = (yield* worktreeBranches(project.workspaceRoot)).find(
      (entry) => entry.key === key,
    );
    const branch = checkedOut?.branch ?? null;
    if (input.branch !== undefined && input.branch !== branch)
      return yield* failure(
        "invalid_request",
        `${worktreePath} has ${branch === null ? "no branch" : `branch "${branch}"`} checked out, not "${input.branch}".`,
      );
    return { project, branch, worktreePath: checkedOut?.path ?? worktreePath };
  });

  const requireRepositoryBranch = Effect.fn("WorktreeReuseService.requireRepositoryBranch")(
    function* (workspaceRoot: string, branch: string) {
      const inside = yield* run("isRepository", workspaceRoot, [
        "rev-parse",
        "--is-inside-work-tree",
      ]);
      if (inside.exitCode !== 0)
        return yield* failure("invalid_request", "The project is not a Git repository.");
      // Also keeps the name out of the fetch refspec when it is not a branch name.
      const valid = yield* run("checkBranchName", workspaceRoot, [
        "check-ref-format",
        "--branch",
        branch,
      ]);
      if (valid.exitCode !== 0 || branch.startsWith("-"))
        return yield* failure("invalid_request", `"${branch}" is not a valid branch name.`);
    },
  );

  const hasRef = (cwd: string, ref: string) =>
    run("hasRef", cwd, ["show-ref", "--verify", "--quiet", ref]).pipe(
      Effect.map((result) => result.exitCode === 0),
    );

  const hasOrigin = (cwd: string) =>
    run("hasOrigin", cwd, ["remote", "get-url", "origin"]).pipe(
      Effect.map((result) => result.exitCode === 0),
    );

  /** True when origin has the branch; its remote-tracking ref is then current. */
  const fetchBranch = Effect.fn("WorktreeReuseService.fetchBranch")(function* (
    cwd: string,
    branch: string,
  ) {
    const refspec = `+refs/heads/${branch}:refs/remotes/origin/${branch}`;
    const fetched = yield* run(
      "fetch",
      cwd,
      // An empty refmap stops configured fetch mappings from moving any other ref.
      ["fetch", "--quiet", "--no-tags", "--refmap=", "--", "origin", refspec],
      { timeoutMs: 120_000, env: STATUS_UPSTREAM_REFRESH_ENV },
    );
    if (fetched.exitCode === 0) return true;
    // VcsProcess runs git with LANGUAGE=C, so this line is never translated.
    const missing = `fatal: couldn't find remote ref refs/heads/${branch}`;
    if (fetched.stderr.split(/\r?\n/).includes(missing)) return false;
    return yield* gitFailed("fetch origin", fetched.stderr.trim() || `exit ${fetched.exitCode}`);
  });

  /** Counts between the two exact commits it returns, so a later write can name them. */
  const aheadBehind = Effect.fn("WorktreeReuseService.aheadBehind")(function* (
    cwd: string,
    branch: string,
  ) {
    const local = yield* succeeded("rev-parse", cwd, ["rev-parse", `refs/heads/${branch}`]);
    const remote = yield* succeeded("rev-parse", cwd, [
      "rev-parse",
      `refs/remotes/origin/${branch}`,
    ]);
    const counts = yield* succeeded("rev-list", cwd, [
      "rev-list",
      "--left-right",
      "--count",
      `${local}...${remote}`,
    ]);
    const [ahead = 0, behind = 0] = counts.split(/\s+/).map(Number);
    return { ahead, behind, local, remote };
  });

  const isDirty = (worktreePath: string) =>
    succeeded("status", worktreePath, [
      "--no-optional-locks",
      "status",
      "--porcelain",
      "--untracked-files=normal",
      "--ignore-submodules=none",
    ]).pipe(Effect.map((output) => output.length > 0));

  /** Refusal order: in use, then dirty. Run again after the fetch, which a thread can outlast. */
  const refuseBusyWorktree = Effect.fn("WorktreeReuseService.refuseBusyWorktree")(function* (
    project: Pick<Project, "id" | "workspaceRoot">,
    worktree: { readonly path: string; readonly key: string },
    branch: string,
  ) {
    yield* refuseLiveOwner(yield* owners(project, worktree.key, []), worktree.path);
    // A checkout switched during the fetch would advance the wrong branch.
    const head = yield* run("symbolic-ref", worktree.path, ["symbolic-ref", "--quiet", "HEAD"]);
    if (head.stdout.trim() !== `refs/heads/${branch}`)
      return yield* failure(
        "worktree_in_use",
        `${worktree.path} no longer has "${branch}" checked out.`,
      );
    if (yield* isDirty(worktree.path))
      return yield* failure(
        "worktree_dirty",
        `${worktree.path} has uncommitted or untracked changes.`,
      );
  });

  // Raw git skips the driver's ref and status caches.
  const announceMove = (cwd: string, worktreePath: string | null) =>
    Effect.all([
      git.invalidateRefs(cwd),
      ...(worktreePath === null ? [] : [git.invalidateRefs(worktreePath)]),
    ]);

  const state: WorktreeReuseService["Service"]["state"] = Effect.fn("WorktreeReuseService.state")(
    function* (input) {
      const target = yield* resolveTarget(input);
      const cwd = target.project.workspaceRoot;
      const describe = Effect.fn("WorktreeReuseService.describeWorktree")(function* (path: string) {
        return {
          path,
          dirty: yield* isDirty(path),
          owners: yield* owners(target.project, yield* real(path), []),
        };
      });
      if (target.branch === null)
        return {
          projectId: target.project.id,
          branch: null,
          localBranchExists: false,
          remoteBranchExists: false,
          ahead: null,
          behind: null,
          worktrees: target.worktreePath === null ? [] : [yield* describe(target.worktreePath)],
        };
      const branch = target.branch;
      yield* requireRepositoryBranch(cwd, branch);
      const localBranchExists = yield* hasRef(cwd, `refs/heads/${branch}`);
      const remoteBranchExists = (yield* hasOrigin(cwd)) && (yield* fetchBranch(cwd, branch));
      if (!localBranchExists && !remoteBranchExists)
        return yield* failure("invalid_request", `Branch "${branch}" was not found.`);
      const counts =
        localBranchExists && remoteBranchExists ? yield* aheadBehind(cwd, branch) : null;
      const checkedOut = (yield* worktreeBranches(cwd)).filter((entry) => entry.branch === branch);
      return {
        projectId: target.project.id,
        branch,
        localBranchExists,
        remoteBranchExists,
        ahead: counts?.ahead ?? null,
        behind: counts?.behind ?? null,
        worktrees: yield* Effect.forEach(checkedOut, (entry) => describe(entry.path)),
      };
    },
  );

  const fastForward: WorktreeReuseService["Service"]["fastForward"] = Effect.fn(
    "WorktreeReuseService.fastForward",
  )(function* (input) {
    const target = yield* resolveTarget(input);
    const cwd = target.project.workspaceRoot;
    if (target.branch === null)
      return yield* failure("invalid_request", `${target.worktreePath} has no branch checked out.`);
    const branch = target.branch;
    yield* requireRepositoryBranch(cwd, branch);
    if (!(yield* hasRef(cwd, `refs/heads/${branch}`)))
      return yield* failure("invalid_request", `Branch "${branch}" was not found.`);
    if (!(yield* hasOrigin(cwd)))
      return yield* failure("invalid_request", "The project has no origin remote.");
    /** Refusal order: in use, dirty, then the branch state. */
    const refuseBusyCheckout = Effect.gen(function* () {
      const checkouts = (yield* worktreeBranches(cwd)).filter((entry) => entry.branch === branch);
      // Merging in one checkout would leave the other behind its branch.
      if (checkouts.length > 1)
        return yield* failure(
          "worktree_in_use",
          `Branch "${branch}" is checked out in ${checkouts.map((entry) => entry.path).join(" and ")}.`,
        );
      const checkout = checkouts[0];
      if (checkout !== undefined) yield* refuseBusyWorktree(target.project, checkout, branch);
      return checkout;
    });
    yield* refuseBusyCheckout;
    const originHasBranch = yield* fetchBranch(cwd, branch);
    // The fetch can outlast a thread or a new checkout starting on the branch.
    const checkedOut = yield* refuseBusyCheckout;
    if (!originHasBranch)
      return yield* failure(
        "worktree_ahead",
        `origin has no branch "${branch}", so its local commits exist only here.`,
      );
    const { ahead, behind, local, remote } = yield* aheadBehind(cwd, branch);
    if (ahead > 0 && behind > 0)
      return yield* failure(
        "worktree_diverged",
        `Branch "${branch}" has ${ahead} local and ${behind} origin commits the other lacks.`,
      );
    if (ahead > 0)
      return yield* failure(
        "worktree_ahead",
        `Branch "${branch}" has ${ahead} commit(s) that origin/${branch} lacks.`,
      );
    const result = {
      projectId: target.project.id,
      branch,
      worktreePath: checkedOut?.path ?? null,
      previousCommit: local,
      commit: remote,
      updated: behind > 0,
    };
    if (behind === 0) return result;
    if (checkedOut !== undefined) {
      // Last check before the merge: the same branch, at the commit that was counted.
      const [headRef, head] = yield* Effect.all([
        run("symbolic-ref", checkedOut.path, ["symbolic-ref", "--quiet", "HEAD"]),
        succeeded("rev-parse", checkedOut.path, ["rev-parse", "HEAD"]),
      ]);
      if (headRef.stdout.trim() !== `refs/heads/${branch}` || head !== local)
        return yield* failure(
          "worktree_in_use",
          `${checkedOut.path} changed while it was checked.`,
        );
      // Ignored files are invisible to the dirty check, so the merge must not overwrite them.
      yield* succeeded("merge", checkedOut.path, [
        "merge",
        "--ff-only",
        "--no-overwrite-ignore",
        "--no-edit",
        remote,
      ]);
      yield* announceMove(cwd, checkedOut.path);
      return result;
    }
    // Moving a branch under a checkout would leave its files behind the ref.
    const nowCheckedOut = (yield* worktreeBranches(cwd)).find((entry) => entry.branch === branch);
    if (nowCheckedOut !== undefined)
      return yield* failure(
        "worktree_in_use",
        `${nowCheckedOut.path} now has "${branch}" checked out.`,
      );
    // The old value is the commit the counts were taken from; a branch that moved since fails.
    yield* succeeded("update-ref", cwd, [
      "update-ref",
      "-m",
      `t3: fast-forward to origin/${branch}`,
      `refs/heads/${branch}`,
      remote,
      local,
    ]);
    yield* announceMove(cwd, null);
    return result;
  });

  const assertBindable: WorktreeReuseService["Service"]["assertBindable"] = Effect.fn(
    "WorktreeReuseService.assertBindable",
  )(function* ({ project, worktreePath, exclude, replay }) {
    const key = yield* requireProjectWorktree(project.workspaceRoot, worktreePath);
    if (replay === true) return;
    yield* refuseLiveOwner(yield* owners(project, key, exclude), worktreePath);
  });

  return WorktreeReuseService.of({ state, fastForward, assertBindable });
});

export const layer = Layer.effect(WorktreeReuseService, make);
