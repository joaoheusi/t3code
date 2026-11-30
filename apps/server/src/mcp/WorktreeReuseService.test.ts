import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadShellSnapshot,
  type Project,
  ProjectId,
  ThreadId,
  type WorktreeMcpTarget,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as WorktreeHandlers from "./toolkits/worktree/handlers.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";
import * as WorktreeMcpService from "./WorktreeMcpService.ts";
import * as WorktreeReuseService from "./WorktreeReuseService.ts";

const projectId = ProjectId.make("project:reuse");

/** Only the fields the ownership rule reads; the rest stay at an idle thread's values. */
const owner = (
  worktreePath: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell =>
  ({
    id: ThreadId.make("thread:owner"),
    projectId,
    title: "Owner",
    worktreePath,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestUserMessageAt: null,
    archivedAt: null,
    settledOverride: null,
    ...overrides,
  }) as OrchestrationV2ThreadShell;

const harness = (
  repo: string,
  repoKey: string,
  shells: { current: ReadonlyArray<OrchestrationV2ThreadShell> },
) => {
  const project = { id: projectId, title: "Reuse", workspaceRoot: repo } as Project;
  return WorktreeReuseService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
          getByWorkspaceRoot: (root) =>
            Effect.succeed(
              root === repo || root === repoKey ? Option.some(project) : Option.none(),
            ),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getShellSnapshot: () =>
            Effect.sync(
              () =>
                ({
                  threads: shells.current,
                  archivedThreads: [],
                }) as unknown as OrchestrationV2ThreadShellSnapshot,
            ),
        }),
        ServerSettings.layerTest(),
      ),
    ),
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-worktree-reuse-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

/** An origin, the project's clone of it, and a second clone that pushes work the project lacks. */
const repositories = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-worktree-reuse-" });
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "repo");
  const other = path.join(root, "other");
  const feature = path.join(root, "feature");
  const shells: { current: ReadonlyArray<OrchestrationV2ThreadShell> } = { current: [] };
  // Git reports real paths, such as /private/var for macOS temporary folders.
  const repoKey = path.join(yield* fileSystem.realPath(root), "repo");
  const layer = harness(repo, repoKey, shells);
  const git = (cwd: string, ...args: ReadonlyArray<string>) =>
    GitVcsDriver.GitVcsDriver.pipe(
      Effect.flatMap((driver) =>
        driver.execute({
          operation: "test.git",
          cwd,
          args: ["-c", "user.email=t@t", "-c", "user.name=t", ...args],
        }),
      ),
      Effect.map((result) => result.stdout.trim()),
      Effect.provide(layer),
    );
  yield* git(root, "init", "--bare", "-b", "main", origin);
  yield* git(root, "clone", origin, repo);
  yield* git(repo, "commit", "--allow-empty", "-m", "init");
  yield* git(repo, "branch", "feature");
  yield* git(repo, "branch", "solo");
  yield* git(repo, "push", "origin", "main", "feature", "solo");
  yield* git(repo, "worktree", "add", feature, "feature");
  yield* git(root, "clone", origin, other);
  const pushFrom = (branch: string) =>
    Effect.gen(function* () {
      yield* git(other, "fetch", "origin");
      yield* git(other, "checkout", "-B", branch, `origin/${branch}`);
      yield* git(other, "commit", "--allow-empty", "-m", `origin ${branch}`);
      yield* git(other, "push", "origin", branch);
      return yield* git(other, "rev-parse", "HEAD");
    });
  const reuse = WorktreeReuseService.WorktreeReuseService.pipe(Effect.provide(layer));
  const state = (target: WorktreeMcpTarget) =>
    reuse.pipe(Effect.flatMap((service) => service.state(target)));
  const fastForward = (target: WorktreeMcpTarget) =>
    reuse.pipe(Effect.flatMap((service) => service.fastForward(target)));
  return {
    root,
    origin,
    repo,
    other,
    feature,
    shells,
    git,
    pushFrom,
    state,
    fastForward,
    fileSystem,
  };
});

it.effect("a worktree's branch fast-forwards to origin only while nothing would be lost", () =>
  Effect.gen(function* () {
    const { repo, feature, shells, git, pushFrom, state, fastForward, fileSystem } =
      yield* repositories;
    const realFeature = yield* fileSystem.realPath(feature);
    const target = { projectId, branch: "feature" };
    const originCommit = yield* pushFrom("feature");

    expect(yield* state(target)).toMatchObject({
      projectId,
      branch: "feature",
      localBranchExists: true,
      remoteBranchExists: true,
      ahead: 0,
      behind: 1,
      worktrees: [{ dirty: false, owners: [] }],
    });
    expect(yield* fileSystem.realPath((yield* state(target)).worktrees[0]!.path)).toBe(realFeature);
    expect(yield* state({ worktreePath: feature })).toMatchObject({ projectId, branch: "feature" });

    yield* fileSystem.writeFileString(`${feature}/untracked.txt`, "work");
    expect((yield* state(target)).worktrees[0]?.dirty).toBe(true);
    expect(yield* fastForward(target).pipe(Effect.flip)).toMatchObject({ code: "worktree_dirty" });
    yield* fileSystem.remove(`${feature}/untracked.txt`);

    for (const [overrides, code] of [
      [{ status: "running", activeRunId: "run-1" }, "running"],
      [{ pendingRuntimeRequest: { requestId: "request-1" } }, "pending_request"],
      [{}, "idle"],
    ] as const) {
      shells.current = [owner(feature, overrides as Partial<OrchestrationV2ThreadShell>)];
      expect((yield* state(target)).worktrees[0]?.owners).toEqual([
        { threadId: "thread:owner", title: "Owner", state: code },
      ]);
      const refused = yield* fastForward(target).pipe(Effect.flip);
      expect(refused).toMatchObject({ code: "worktree_in_use" });
      expect(refused.message).toContain("thread:owner");
    }

    // A settled repository-set thread whose workspace is ready no longer holds the checkout.
    shells.current = [
      owner(feature, {
        settledOverride: "settled",
        workspace: { operationId: "op-1", state: "ready" },
      } as unknown as Partial<OrchestrationV2ThreadShell>),
    ];
    expect(yield* fastForward({ worktreePath: feature })).toMatchObject({
      branch: "feature",
      commit: originCommit,
      updated: true,
    });
    expect(yield* git(feature, "rev-parse", "HEAD")).toBe(originCommit);
    expect(yield* fastForward(target)).toMatchObject({ commit: originCommit, updated: false });

    yield* git(feature, "commit", "--allow-empty", "-m", "local");
    expect(yield* fastForward(target).pipe(Effect.flip)).toMatchObject({ code: "worktree_ahead" });
    yield* pushFrom("feature");
    expect(yield* state(target)).toMatchObject({ ahead: 1, behind: 1 });
    expect(yield* fastForward(target).pipe(Effect.flip)).toMatchObject({
      code: "worktree_diverged",
    });
    // Nothing was reset: the local commit is still the worktree's HEAD.
    expect(yield* git(feature, "log", "-1", "--format=%s")).toBe("local");
    expect(yield* git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a branch with no worktree is reported and fast-forwarded as a ref", () =>
  Effect.gen(function* () {
    const { root, repo, shells, git, pushFrom, state, fastForward } = yield* repositories;
    const target = { projectId, branch: "solo" };

    // A thread with no worktree path works in the project root, which has main checked out.
    shells.current = [
      owner(
        null as unknown as string,
        { status: "running", activeRunId: "run-1" } as Partial<OrchestrationV2ThreadShell>,
      ),
    ];
    expect(yield* fastForward({ projectId, branch: "main" }).pipe(Effect.flip)).toMatchObject({
      code: "worktree_in_use",
    });
    shells.current = [];
    // A forced second checkout of main: advancing one would leave the other behind.
    yield* git(repo, "worktree", "add", "-f", `${root}/second-main`, "main");
    const doubled = yield* fastForward({ projectId, branch: "main" }).pipe(Effect.flip);
    expect(doubled).toMatchObject({ code: "worktree_in_use" });
    expect(doubled.message).toContain("second-main");
    yield* git(repo, "worktree", "remove", `${root}/second-main`);
    const originCommit = yield* pushFrom("solo");

    expect(yield* state(target)).toMatchObject({
      localBranchExists: true,
      behind: 1,
      worktrees: [],
    });
    expect(yield* fastForward(target)).toMatchObject({
      worktreePath: null,
      commit: originCommit,
      updated: true,
    });
    expect(yield* git(repo, "rev-parse", "solo")).toBe(originCommit);
    expect(yield* git(repo, "status", "--porcelain")).toBe("");

    yield* git(repo, "commit", "--allow-empty", "-m", "main moves");
    yield* git(repo, "branch", "-f", "solo", "main");
    expect(yield* fastForward(target).pipe(Effect.flip)).toMatchObject({
      code: "worktree_diverged",
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("permanent mistakes are invalid requests and a failed fetch can be retried", () =>
  Effect.gen(function* () {
    const { root, repo, shells, git, state, fastForward } = yield* repositories;

    for (const target of [
      { projectId, branch: "missing" },
      { projectId: ProjectId.make("project:unknown"), branch: "feature" },
      { worktreePath: root },
      { projectId },
      { projectId, branch: "-bad" },
    ]) {
      expect(yield* state(target).pipe(Effect.flip)).toMatchObject({ code: "invalid_request" });
    }

    yield* git(repo, "branch", "local-only");
    expect(yield* state({ projectId, branch: "local-only" })).toMatchObject({
      localBranchExists: true,
      remoteBranchExists: false,
      ahead: null,
      behind: null,
    });
    expect(yield* fastForward({ projectId, branch: "local-only" }).pipe(Effect.flip)).toMatchObject(
      { code: "worktree_ahead" },
    );
    // A thread in the checkout comes before what the fetch finds.
    yield* git(repo, "worktree", "add", `${root}/local-only`, "local-only");
    shells.current = [
      owner(`${root}/local-only`, {
        status: "running",
        activeRunId: "run-1",
      } as Partial<OrchestrationV2ThreadShell>),
    ];
    expect(yield* fastForward({ projectId, branch: "local-only" }).pipe(Effect.flip)).toMatchObject(
      { code: "worktree_in_use" },
    );
    shells.current = [];

    yield* git(repo, "remote", "set-url", "origin", `${root}/gone.git`);
    const unreachable = yield* state({ projectId, branch: "feature" }).pipe(Effect.flip);
    expect(unreachable).toMatchObject({ code: "orchestration_error" });
    // Git's own output can quote a remote URL with credentials; it stays in the server log.
    expect(unreachable.message).not.toContain("gone.git");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("outside clients read worktree state, and need write access to fast-forward", () =>
  Effect.gen(function* () {
    const calls: Array<string> = [];
    const callAs = (
      tool: "t3_worktree_state" | "t3_worktree_fast_forward",
      access: "read-only" | "full-access",
      capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
    ) => {
      const dependencies = Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment"),
          requestNamespace: "client:bresson",
          thread: undefined,
          client: { sessionId: "bresson", label: "Bresson", access },
          issuedAt: 0,
          capabilities: new Set(capabilities),
        }),
        Layer.mock(WorktreeReuseService.WorktreeReuseService)({
          state: () =>
            Effect.sync(() => calls.push("state")).pipe(
              Effect.as({
                projectId,
                branch: "feature",
                localBranchExists: true,
                remoteBranchExists: true,
                ahead: 0,
                behind: 0,
                worktrees: [],
              }),
            ),
          fastForward: () =>
            Effect.sync(() => calls.push("fastForward")).pipe(
              Effect.as({
                projectId,
                branch: "feature",
                worktreePath: null,
                previousCommit: "abc",
                commit: "abc",
                updated: false,
              }),
            ),
        }),
        Layer.mock(WorktreeMcpService.WorktreeMcpService)({}),
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
        Layer.mock(ProjectService.ProjectService)({}),
      );
      return WorktreeToolkit.pipe(
        Effect.flatMap((toolkit) =>
          toolkit.handle(tool, { projectId, branch: "feature" }).pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((result) => result.at(-1)?.result),
          ),
        ),
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(WorktreeHandlers.layer).pipe(
            Layer.provideMerge(dependencies),
          ),
        ),
      );
    };

    expect(yield* callAs("t3_worktree_state", "read-only", ["worktree"])).not.toHaveProperty(
      "code",
    );
    expect(yield* callAs("t3_worktree_fast_forward", "read-only", ["worktree"])).toMatchObject({
      code: "capability_denied",
    });
    for (const tool of ["t3_worktree_state", "t3_worktree_fast_forward"] as const) {
      expect(yield* callAs(tool, "full-access", ["orchestration"])).toMatchObject({
        code: "capability_denied",
      });
    }
    expect(
      yield* callAs("t3_worktree_fast_forward", "full-access", ["worktree"]),
    ).not.toHaveProperty("code");
    expect(calls).toEqual(["state", "fastForward"]);
  }),
);

it.effect("a fast-forward keeps ignored files, and a fetch moves no other branch", () =>
  Effect.gen(function* () {
    const { repo, other, feature, git, state, fastForward, fileSystem } = yield* repositories;
    const target = { projectId, branch: "feature" };

    // A configured mapping into a local branch must not move it during the fetch.
    yield* git(repo, "branch", "mirror", "main");
    const mirror = yield* git(repo, "rev-parse", "mirror");
    yield* git(
      repo,
      "config",
      "--add",
      "remote.origin.fetch",
      "+refs/heads/feature:refs/heads/mirror",
    );

    yield* fileSystem.writeFileString(`${repo}/.git/info/exclude`, "notes.txt\n");
    yield* git(other, "fetch", "origin");
    yield* git(other, "checkout", "-B", "feature", "origin/feature");
    yield* fileSystem.writeFileString(`${other}/notes.txt`, "theirs");
    yield* git(other, "add", "notes.txt");
    yield* git(other, "commit", "-m", "track notes");
    yield* git(other, "push", "origin", "feature");

    expect(yield* state(target)).toMatchObject({ behind: 1, worktrees: [{ dirty: false }] });
    expect(yield* git(repo, "rev-parse", "mirror")).toBe(mirror);

    yield* fileSystem.writeFileString(`${feature}/notes.txt`, "mine");
    expect(yield* fastForward(target).pipe(Effect.flip)).toMatchObject({
      code: "orchestration_error",
    });
    expect(yield* fileSystem.readFileString(`${feature}/notes.txt`)).toBe("mine");

    yield* fileSystem.remove(`${feature}/notes.txt`);
    expect(yield* fastForward(target)).toMatchObject({ updated: true });
    expect(yield* fileSystem.readFileString(`${feature}/notes.txt`)).toBe("theirs");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("logs git failures without URL credentials or unbounded output", () => {
  const detail = WorktreeReuseService.boundedDetail(
    `fatal: unable to access 'https://user:token@example.com/repo.git/'\n${"x".repeat(2000)}`,
  );
  expect(detail).toContain("https://***@example.com/repo.git/");
  expect(detail).not.toContain("token");
  expect(detail.length).toBe(500);
});
