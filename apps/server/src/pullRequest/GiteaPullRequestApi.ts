import type { PullRequestViewedFiles } from "@t3tools/contracts/pullRequest";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  PullRequestChecksState as PullRequestChecksStateSchema,
  PullRequestReviewDecision as PullRequestReviewDecisionSchema,
} from "@t3tools/contracts/pullRequest";
import type {
  PullRequestAction,
  PullRequestActor,
  PullRequestCheck,
  PullRequestComment,
  PullRequestCommit,
  PullRequestInvolvement,
  PullRequestLabel,
  PullRequestLabelCandidateList,
  PullRequestListState,
  PullRequestMergeCapabilities,
  PullRequestMergeMethod,
  PullRequestMergeability,
  PullRequestReaction,
  PullRequestReactionContent,
  PullRequestChecksState,
  PullRequestReviewCommentDraft,
  PullRequestReviewDecision,
  PullRequestReviewThread,
  PullRequestReviewVerdict,
  PullRequestReviewerCandidateList,
  PullRequestUpdateMethod,
} from "@t3tools/contracts/pullRequest";

import * as GiteaCli from "../sourceControl/GiteaCli.ts";
import { makeActionsCi, resolveCheckUrl } from "@t3tools/source-control-core/server/ActionsCi";
import type { ProviderCiApi } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as GiteaLifecycle from "./GiteaLifecycle.ts";
import * as GiteaWorkflows from "./GiteaWorkflows.ts";
import {
  editableCommentId,
  type GiteaConversationReactionTarget,
  nativeReactionContent,
  RawGiteaReaction,
  reactionsForViewer,
  reactionTarget,
} from "./GiteaConversation.ts";
import type { ProviderListCursor } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as GiteaSearch from "./GiteaSearch.ts";
import { dedupeChecks } from "@t3tools/source-control-core/server/pullRequestChecks";

const PAGE_SIZE = 50;
const CONVERSATION_PAGES = 4;
const DEPENDENCY_PAGINATION_PAGES = 4;
const MAX_PAGINATION_PAGES = 100;
const DIFF_MAX_BYTES = 8 * 1024 * 1024;
// Issue search rows do not carry branches or full state, so hydrate them without opening an
// unbounded fan-out against the pull endpoint.
const SEARCH_HYDRATION_CONCURRENCY = 8;

const RawUser = Schema.Struct({
  id: Schema.optional(Schema.Int),
  login: Schema.optional(Schema.String),
  full_name: Schema.optional(Schema.NullOr(Schema.String)),
  avatar_url: Schema.optional(Schema.NullOr(Schema.String)),
});
const RawRepository = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.Int)),
  full_name: Schema.optional(Schema.String),
  allow_merge_commits: Schema.optional(Schema.Boolean),
  allow_squash_merge: Schema.optional(Schema.Boolean),
  allow_rebase: Schema.optional(Schema.Boolean),
  allow_merge_update: Schema.optional(Schema.Boolean),
  allow_rebase_update: Schema.optional(Schema.Boolean),
  permissions: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        admin: Schema.optional(Schema.Boolean),
        push: Schema.optional(Schema.Boolean),
        pull: Schema.optional(Schema.Boolean),
      }),
    ),
  ),
});
const RawBranch = Schema.Struct({
  ref: Schema.optional(Schema.String),
  label: Schema.optional(Schema.NullOr(Schema.String)),
  sha: Schema.optional(Schema.String),
  repo_id: Schema.optional(Schema.Int),
  repo: Schema.optional(Schema.NullOr(RawRepository)),
});
const RawLabel = Schema.Struct({
  id: Schema.optional(Schema.Int),
  name: Schema.optional(Schema.String),
  color: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
});
const RawTeam = Schema.Struct({
  id: Schema.optional(Schema.Int),
  name: Schema.optional(Schema.String),
  organization: Schema.optional(
    Schema.NullOr(Schema.Struct({ username: Schema.optional(Schema.String) })),
  ),
});
const RawPullRequest = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.String,
  merged: Schema.optional(Schema.Boolean),
  mergeable: Schema.optional(Schema.NullOr(Schema.Boolean)),
  draft: Schema.optional(Schema.Boolean),
  review_decision: Schema.optional(Schema.NullOr(PullRequestReviewDecisionSchema)),
  checks_state: Schema.optional(Schema.NullOr(PullRequestChecksStateSchema)),
  auto_merge_enabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
  auto_merge_method: Schema.optional(Schema.NullOr(Schema.String)),
  html_url: Schema.String,
  created_at: Schema.String,
  updated_at: Schema.String,
  merged_at: Schema.optional(Schema.NullOr(Schema.String)),
  closed_at: Schema.optional(Schema.NullOr(Schema.String)),
  additions: Schema.optional(Schema.Int),
  deletions: Schema.optional(Schema.Int),
  changed_files: Schema.optional(Schema.Int),
  comments: Schema.optional(Schema.Int),
  review_comments: Schema.optional(Schema.Int),
  user: Schema.optional(Schema.NullOr(RawUser)),
  base: RawBranch,
  head: RawBranch,
  requested_reviewers: Schema.optional(Schema.NullOr(Schema.Array(RawUser))),
  requested_reviewers_teams: Schema.optional(Schema.NullOr(Schema.Array(RawTeam))),
  labels: Schema.optional(Schema.NullOr(Schema.Array(RawLabel))),
  merge_base: Schema.optional(Schema.String),
});
const RawComment = Schema.Struct({
  id: Schema.Int,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  created_at: Schema.String,
  html_url: Schema.optional(Schema.NullOr(Schema.String)),
  user: Schema.optional(Schema.NullOr(RawUser)),
});
const RawReview = Schema.Struct({
  id: Schema.Int,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.optional(Schema.String),
  submitted_at: Schema.optional(Schema.NullOr(Schema.String)),
  updated_at: Schema.optional(Schema.NullOr(Schema.String)),
  html_url: Schema.optional(Schema.NullOr(Schema.String)),
  stale: Schema.optional(Schema.Boolean),
  dismissed: Schema.optional(Schema.Boolean),
  user: Schema.optional(Schema.NullOr(RawUser)),
});
const RawReviewComment = Schema.Struct({
  id: Schema.Int,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  path: Schema.String,
  position: Schema.optional(Schema.Int),
  original_position: Schema.optional(Schema.Int),
  created_at: Schema.String,
  updated_at: Schema.optional(Schema.String),
  html_url: Schema.optional(Schema.NullOr(Schema.String)),
  resolver: Schema.optional(Schema.NullOr(RawUser)),
  user: Schema.optional(Schema.NullOr(RawUser)),
});
const RawCommit = Schema.Struct({
  sha: Schema.String,
  parents: Schema.optional(
    Schema.Array(
      Schema.Struct({
        sha: Schema.optional(Schema.String),
      }),
    ),
  ),
  created: Schema.optional(Schema.String),
  author: Schema.optional(Schema.NullOr(RawUser)),
  committer: Schema.optional(Schema.NullOr(RawUser)),
  commit: Schema.optional(
    Schema.Struct({
      message: Schema.optional(Schema.String),
      author: Schema.optional(
        Schema.Struct({
          name: Schema.optional(Schema.String),
          date: Schema.optional(Schema.String),
        }),
      ),
      committer: Schema.optional(
        Schema.Struct({
          name: Schema.optional(Schema.String),
          date: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
});
const RawCombinedStatus = Schema.Struct({
  statuses: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          context: Schema.optional(Schema.String),
          description: Schema.optional(Schema.NullOr(Schema.String)),
          status: Schema.optional(Schema.String),
          target_url: Schema.optional(Schema.NullOr(Schema.String)),
          updated_at: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
  ),
  total_count: Schema.optional(Schema.Int),
});
const RawContents = Schema.Struct({
  sha: Schema.optional(Schema.String),
  content: Schema.optional(Schema.NullOr(Schema.String)),
  encoding: Schema.optional(Schema.NullOr(Schema.String)),
  type: Schema.optional(Schema.String),
});

type RawPullRequest = typeof RawPullRequest.Type;
type RawReviewComment = typeof RawReviewComment.Type;
type RawCommitStatus = NonNullable<(typeof RawCombinedStatus.Type)["statuses"]>[number];

const decodeRow = Schema.decodeUnknownOption(RawPullRequest);
const decodeUser = Schema.decodeUnknownOption(RawUser);
const decodeTeam = Schema.decodeUnknownOption(RawTeam);
const decodeComment = Schema.decodeUnknownOption(RawComment);
const decodeReview = Schema.decodeUnknownOption(RawReview);
const decodeReviewComment = Schema.decodeUnknownOption(RawReviewComment);
const decodeCommit = Schema.decodeUnknownOption(RawCommit);
const decodeLabel = Schema.decodeUnknownOption(RawLabel);
const decodeReaction = Schema.decodeUnknownOption(RawGiteaReaction);
const isGiteaCliError = Schema.is(GiteaCli.GiteaCliError);
const encodeObject = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

export interface GiteaPullRequest {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly author: PullRequestActor | null;
  readonly headBranch: string;
  readonly relationshipHeadBranch: string;
  readonly headBranchAvailable: boolean;
  readonly headSha: string;
  readonly headRepositoryNameWithOwner: string | null;
  readonly headRepositoryId: number | null;
  readonly baseBranch: string;
  readonly baseRepositoryNameWithOwner: string | null;
  readonly baseRepositoryId: number | null;
  readonly baseSha: string;
  readonly mergeBaseSha: string;
  readonly state: "open" | "closed" | "merged";
  readonly isDraft: boolean;
  readonly mergeability: PullRequestMergeability;
  readonly additions: number;
  readonly deletions: number;
  readonly changedFiles: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly mergedAt: string | null;
  readonly closedAt: string | null;
  readonly reviewRequestLogins: ReadonlyArray<string>;
  readonly reviewRequestTeamIDs: ReadonlyArray<number>;
  readonly reviewRequestTeamNames: ReadonlyArray<string>;
  readonly reviewers: ReadonlyArray<PullRequestActor>;
  readonly labels: ReadonlyArray<PullRequestLabel>;
  readonly commentCount: number;
  readonly autoMergeEnabled?: boolean;
  readonly autoMergeMethod?: PullRequestMergeMethod;
  readonly reviewDecision?: PullRequestReviewDecision | null;
  readonly checksState?: PullRequestChecksState | null;
}

export interface GiteaRepositoryAccess {
  readonly canWrite: boolean;
  readonly mergeCapabilities: PullRequestMergeCapabilities;
  readonly updateMethods: ReadonlyArray<PullRequestUpdateMethod>;
}

export class GiteaPullRequestApiError extends Schema.TaggedError<GiteaPullRequestApiError>()(
  "GiteaPullRequestApiError",
  {
    operation: Schema.String,
    reason: Schema.Literals(["unconfigured", "unauthenticated", "rate-limited", "failed"]),
    detail: Schema.String,
    retryAt: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Gitea failed in ${this.operation}: ${this.detail}`;
  }
}

function iso(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value.trim() === "") return null;
  return Option.match(DateTime.make(value), {
    onNone: () => null,
    onSome: DateTime.formatIso,
  });
}

function actor(value: typeof RawUser.Type | null | undefined): PullRequestActor | null {
  const login = value?.login?.trim();
  if (!login) return null;
  return {
    login,
    name: value?.full_name?.trim() || null,
    avatarUrl: value?.avatar_url?.trim() || null,
  };
}

function pullRequest(value: RawPullRequest): GiteaPullRequest | null {
  const title = value.title.trim();
  const headBranch = value.head.ref?.trim();
  const headLabel = value.head.label?.trim();
  const baseBranch = value.base.ref?.trim();
  const createdAt = iso(value.created_at);
  const updatedAt = iso(value.updated_at);
  if (value.number < 1 || !title || !headBranch || !baseBranch || !createdAt || !updatedAt)
    return null;
  const reviewers = (value.requested_reviewers ?? []).flatMap((user) => {
    const mapped = actor(user);
    return mapped === null ? [] : [mapped];
  });
  return {
    number: value.number,
    title,
    body: value.body ?? "",
    url: value.html_url,
    author: actor(value.user),
    headBranch,
    relationshipHeadBranch: headLabel || headBranch,
    headBranchAvailable: !headBranch.startsWith("refs/pull/"),
    headSha: value.head.sha?.trim() ?? "",
    headRepositoryNameWithOwner: value.head.repo?.full_name?.trim() || null,
    headRepositoryId: value.head.repo?.id ?? value.head.repo_id ?? null,
    baseBranch,
    baseRepositoryNameWithOwner: value.base.repo?.full_name?.trim() || null,
    baseRepositoryId: value.base.repo?.id ?? value.base.repo_id ?? null,
    baseSha: value.base.sha?.trim() ?? "",
    mergeBaseSha: value.merge_base?.trim() ?? "",
    state: value.merged === true ? "merged" : value.state === "closed" ? "closed" : "open",
    isDraft: value.draft ?? false,
    mergeability:
      value.mergeable === true
        ? "mergeable"
        : value.mergeable === false
          ? "conflicting"
          : "unknown",
    additions: Math.max(0, value.additions ?? 0),
    deletions: Math.max(0, value.deletions ?? 0),
    changedFiles: Math.max(0, value.changed_files ?? 0),
    createdAt,
    updatedAt,
    mergedAt: iso(value.merged_at),
    closedAt: iso(value.closed_at),
    reviewRequestLogins: reviewers.map((reviewer) => reviewer.login),
    reviewRequestTeamIDs: (value.requested_reviewers_teams ?? []).flatMap((team) =>
      team.id === undefined ? [] : [team.id],
    ),
    reviewRequestTeamNames: (value.requested_reviewers_teams ?? []).flatMap((team) => {
      const name = team.name?.trim();
      return name ? [name] : [];
    }),
    reviewers,
    labels: (value.labels ?? []).flatMap((label) => {
      const name = label.name?.trim();
      return name ? [{ name, color: label.color?.trim() || null }] : [];
    }),
    commentCount: Math.max(0, value.comments ?? 0) + Math.max(0, value.review_comments ?? 0),
    ...(value.auto_merge_enabled === null || value.auto_merge_enabled === undefined
      ? {}
      : { autoMergeEnabled: value.auto_merge_enabled }),
    ...(["merge", "squash", "rebase"].includes(value.auto_merge_method ?? "")
      ? { autoMergeMethod: value.auto_merge_method as PullRequestMergeMethod }
      : {}),
    ...(value.review_decision === undefined ? {} : { reviewDecision: value.review_decision }),
    ...(value.checks_state === undefined ? {} : { checksState: value.checks_state }),
  };
}

function matchesPullRequest(
  value: GiteaPullRequest,
  state: PullRequestListState,
  involvement: PullRequestInvolvement,
  viewer: string,
  viewerTeamIDs: ReadonlySet<number> = new Set(),
): boolean {
  if (state !== "all" && value.state !== state) return false;
  if (involvement === "authored" && value.author?.login.toLowerCase() !== viewer.toLowerCase())
    return false;
  if (
    involvement === "reviewing" &&
    !value.reviewRequestLogins.some((login) => login.toLowerCase() === viewer.toLowerCase()) &&
    !value.reviewRequestTeamIDs.some((id) => viewerTeamIDs.has(id))
  )
    return false;
  return true;
}

function query(
  path: string,
  params: Readonly<Record<string, string | number | undefined>>,
): string {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(params))
    if (value !== undefined) search.set(name, String(value));
  const suffix = search.toString();
  return suffix === "" ? path : `${path}?${suffix}`;
}

function repositoryPath(repository: string): string | null {
  const parts = repository.trim().split("/");
  if (
    parts.length !== 2 ||
    parts.some(
      (part) =>
        part.trim() === "" ||
        part === "." ||
        part === ".." ||
        part.includes("\\") ||
        part.includes("\0"),
    )
  ) {
    return null;
  }
  return `/repos/${parts.map(encodeURIComponent).join("/")}`;
}

function encodedFilePath(path: string): string | null {
  const parts = path.split("/");
  if (
    parts.length === 0 ||
    parts.some(
      (part) =>
        part === "" || part === "." || part === ".." || part.includes("\\") || part.includes("\0"),
    )
  ) {
    return null;
  }
  return parts.map(encodeURIComponent).join("/");
}

interface UnknownPage {
  readonly rows: ReadonlyArray<unknown>;
  readonly headers: Readonly<Record<string, string>>;
}

function headerValue(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  return Object.entries(headers).find(([key]) => key.toLowerCase() === wanted)?.[1];
}

function totalCount(headers: Readonly<Record<string, string>>): number | null {
  const value = headerValue(headers, "x-total-count");
  if (value === undefined) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function nextLink(headers: Readonly<Record<string, string>>): string | null {
  const link = headerValue(headers, "link");
  if (link === undefined) return null;
  for (const part of link.split(",")) {
    const match = /<([^>]+)>\s*;(?:[^,;]+;)*\s*rel\s*=\s*"?next"?/iu.exec(part);
    if (match?.[1]) return match[1];
  }
  return null;
}

function pathAtPage(path: string, page: number): string {
  const dummyOrigin = "https://gitea-pagination.invalid";
  const url = new URL(path, dummyOrigin);
  url.searchParams.set("page", String(page));
  return url.origin === dummyOrigin ? `${url.pathname}${url.search}` : url.toString();
}

function nextPagePath(input: {
  readonly path: string;
  readonly page: number;
  readonly pageRows: number;
  readonly rowsSeen: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyTotalCount?: number;
}): string | null {
  const linked = nextLink(input.headers);
  if (linked !== null) return linked;
  const total = input.bodyTotalCount ?? totalCount(input.headers);
  if (total !== null && total !== undefined) {
    return input.rowsSeen < total ? pathAtPage(input.path, input.page + 1) : null;
  }
  return input.pageRows >= PAGE_SIZE ? pathAtPage(input.path, input.page + 1) : null;
}

export class GiteaPullRequestApi extends Context.Service<
  GiteaPullRequestApi,
  {
    readonly getViewedFiles: (input: {
      host: string;
      repository: string;
      number: number;
    }) => Effect.Effect<PullRequestViewedFiles, GiteaPullRequestApiError>;
    readonly setFilesViewed: (input: {
      host: string;
      repository: string;
      number: number;
      files: ReadonlyArray<{ readonly path: string; readonly viewed: boolean }>;
      headSha: string;
    }) => Effect.Effect<void, GiteaPullRequestApiError>;
    readonly setFileViewed: (input: {
      host: string;
      repository: string;
      number: number;
      path: string;
      viewed: boolean;
      headSha: string;
    }) => Effect.Effect<void, GiteaPullRequestApiError>;
    readonly getWorkflowApprovals: (input: {
      host: string;
      repository: string;
      number: number;
    }) => Effect.Effect<
      { supported: boolean; runs: ReadonlyArray<GiteaWorkflows.GiteaWorkflowRun> },
      GiteaPullRequestApiError
    >;
    readonly getViewer: () => Effect.Effect<string, GiteaPullRequestApiError>;
    readonly getFeatures: () => Effect.Effect<ReadonlyArray<string>, GiteaPullRequestApiError>;
    readonly listPullRequests: (input: {
      readonly host: string;
      readonly repository: string;
      readonly state: PullRequestListState;
      readonly involvement: PullRequestInvolvement;
      readonly viewer: string;
      readonly limit: number;
      readonly query?: string;
      readonly cursor?: ProviderListCursor;
      readonly includeTracking?: boolean;
      readonly relationshipOnly?: boolean;
    }) => Effect.Effect<
      {
        items: ReadonlyArray<GiteaPullRequest>;
        truncated: boolean;
        consumed: number;
        coverageWarning?: string;
      },
      GiteaPullRequestApiError
    >;
    readonly getPullRequest: (input: {
      host: string;
      repository: string;
      number: number;
      includeTracking?: boolean;
    }) => Effect.Effect<GiteaPullRequest, GiteaPullRequestApiError>;
    readonly getRepositoryAccess: (input: {
      host: string;
      repository: string;
    }) => Effect.Effect<GiteaRepositoryAccess, GiteaPullRequestApiError>;
    readonly getAutoMergeEnabled: (input: {
      host: string;
      repository: string;
      number: number;
    }) => Effect.Effect<boolean | undefined, GiteaPullRequestApiError>;
    readonly listComments: (input: {
      host: string;
      repository: string;
      number: number;
    }) => Effect.Effect<
      { comments: ReadonlyArray<PullRequestComment>; truncated: boolean },
      GiteaPullRequestApiError
    >;
    readonly listReviews: (input: {
      host: string;
      repository: string;
      number: number;
    }) => Effect.Effect<
      {
        comments: ReadonlyArray<PullRequestComment>;
        threads: ReadonlyArray<PullRequestReviewThread>;
        truncated: boolean;
      },
      GiteaPullRequestApiError
    >;
    readonly listConversationReactions: (input: {
      host: string;
      repository: string;
      number: number;
      viewer: string;
      subjectIds: ReadonlyArray<string>;
    }) => Effect.Effect<
      {
        pullRequest: ReadonlyArray<PullRequestReaction>;
        bySubjectId: ReadonlyMap<string, ReadonlyArray<PullRequestReaction>>;
      },
      GiteaPullRequestApiError
    >;
    readonly listCommits: (input: {
      host: string;
      repository: string;
      number: number;
    }) => Effect.Effect<ReadonlyArray<PullRequestCommit>, GiteaPullRequestApiError>;
    readonly listChecks: (input: {
      host: string;
      repository: string;
      sha: string;
    }) => Effect.Effect<ReadonlyArray<PullRequestCheck>, GiteaPullRequestApiError>;
    readonly getDiff: (input: {
      host: string;
      repository: string;
      number: number;
      commit?: string;
    }) => Effect.Effect<{ patch: string; truncated: boolean }, GiteaPullRequestApiError>;
    readonly getDiffFileContents: (input: {
      host: string;
      repository: string;
      number: number;
      commit?: string;
      oldPath: string;
      newPath: string;
      oldObjectId?: string;
      newObjectId?: string;
      changeType: "change" | "rename-pure" | "rename-changed" | "new" | "deleted";
    }) => Effect.Effect<{ oldContents: string; newContents: string }, GiteaPullRequestApiError>;
    readonly runAction: (input: {
      host: string;
      repository: string;
      number: number;
      action: PullRequestAction;
      mergeMethod?: PullRequestMergeMethod;
      updateMethod?: PullRequestUpdateMethod;
    }) => Effect.Effect<void, GiteaPullRequestApiError>;
    readonly updatePullRequest: (input: {
      host: string;
      repository: string;
      number: number;
      title?: string;
      body?: string;
    }) => Effect.Effect<void, GiteaPullRequestApiError>;
    readonly comment: (input: {
      host: string;
      repository: string;
      number: number;
      body: string;
    }) => Effect.Effect<void, GiteaPullRequestApiError>;
    readonly updateComment: (input: {
      host: string;
      repository: string;
      commentId: string;
      body: string;
    }) => Effect.Effect<void, GiteaPullRequestApiError>;
    readonly submitReview: (input: {
      host: string;
      repository: string;
      number: number;
      verdict: PullRequestReviewVerdict;
      body: string;
      comments: ReadonlyArray<PullRequestReviewCommentDraft>;
    }) => Effect.Effect<void, GiteaPullRequestApiError>;
    readonly listReviewerCandidates: (input: {
      host: string;
      repository: string;
      number: number;
    }) => Effect.Effect<PullRequestReviewerCandidateList, GiteaPullRequestApiError>;
    readonly setReviewerRequest: (input: {
      host: string;
      repository: string;
      number: number;
      reviewers: ReadonlyArray<{ id: string; kind: "user" | "team" }>;
      requested: boolean;
    }) => Effect.Effect<void, GiteaPullRequestApiError>;
    readonly listLabelCandidates: (input: {
      host: string;
      repository: string;
      number: number;
    }) => Effect.Effect<PullRequestLabelCandidateList, GiteaPullRequestApiError>;
    readonly setLabels: (input: {
      host: string;
      repository: string;
      number: number;
      labels: ReadonlyArray<string>;
      applied: boolean;
    }) => Effect.Effect<void, GiteaPullRequestApiError>;
    readonly replyToThread: (input: {
      host: string;
      repository: string;
      number: number;
      threadId: string;
      body: string;
    }) => Effect.Effect<void, GiteaPullRequestApiError>;
    readonly setThreadResolution: (input: {
      host: string;
      repository: string;
      threadId: string;
      resolved: boolean;
    }) => Effect.Effect<void, GiteaPullRequestApiError>;
    readonly setReaction: (input: {
      host: string;
      repository: string;
      number: number;
      subjectId?: string;
      content: PullRequestReactionContent;
      reacted: boolean;
    }) => Effect.Effect<void, GiteaPullRequestApiError>;
  } & ProviderCiApi<GiteaPullRequestApiError>
>()("t3/pullRequest/GiteaPullRequestApi") {}

export const make = Effect.gen(function* () {
  const gitea = yield* GiteaCli.GiteaCli;
  const draftPrefixes = yield* GiteaLifecycle.draftPrefixesConfig;

  const mount = Option.map(gitea.baseUrl, (value) =>
    new URL(value).pathname.replace(/^\/+|\/+$/gu, "").toLowerCase(),
  ).pipe(Option.getOrElse(() => ""));
  // Browser links include the web root; Gitea API repository names omit it.
  const unmounted = (repository: string) => {
    const parts = repository.trim().split("/");
    return mount !== "" && parts.length > 2 && parts.slice(0, -2).join("/").toLowerCase() === mount
      ? parts.slice(-2).join("/")
      : repository;
  };

  const failure = (operation: string, error: GiteaCli.GiteaCliError) =>
    new GiteaPullRequestApiError({
      operation,
      reason: error.reason,
      detail: error.detail,
      ...(error.retryAt === undefined ? {} : { retryAt: error.retryAt }),
      cause: error,
    });

  const validateHost = Effect.fn("GiteaPullRequestApi.validateHost")(function* (host: string) {
    const configured = Option.getOrUndefined(gitea.baseUrl);
    if (configured === undefined) {
      return yield* new GiteaPullRequestApiError({
        operation: "validateHost",
        reason: "unconfigured",
        detail: GiteaCli.GITEA_SETUP_HINT,
      });
    }
    const expected = new URL(configured).hostname.toLowerCase();
    const actual = yield* Effect.try({
      try: () => new URL(`https://${host.trim()}`).hostname.toLowerCase(),
      catch: () =>
        new GiteaPullRequestApiError({
          operation: "validateHost",
          reason: "failed",
          detail: "The pull request host is invalid.",
        }),
    });
    if (actual !== expected && !gitea.sshHosts?.includes(actual)) {
      return yield* new GiteaPullRequestApiError({
        operation: "validateHost",
        reason: "failed",
        detail: `The configured Gitea server does not serve ${host}.`,
      });
    }
  });

  const request: (input: {
    operation: string;
    host: string;
    repository?: string;
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
    path: string;
    body?: string;
    maxBytes?: number;
  }) => Effect.Effect<GiteaCli.GiteaResponse, GiteaPullRequestApiError> = Effect.fn(
    "GiteaPullRequestApi.request",
  )(function* (input: {
    operation: string;
    host: string;
    repository?: string;
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
    path: string;
    body?: string;
    maxBytes?: number;
  }) {
    yield* validateHost(input.host);
    if (input.repository !== undefined && repositoryPath(unmounted(input.repository)) === null) {
      return yield* new GiteaPullRequestApiError({
        operation: input.operation,
        reason: "failed",
        detail: "Gitea repositories must be written as owner/name.",
      });
    }
    return yield* gitea
      .request(input)
      .pipe(Effect.mapError((error) => failure(input.operation, error)));
  });

  const decode = <S extends Schema.Top>(
    operation: string,
    schema: S,
    response: GiteaCli.GiteaResponse,
  ) =>
    GiteaCli.decodeGiteaResponse(operation, schema, response).pipe(
      Effect.mapError((error) => failure(operation, error)),
    );

  const basePath = (repository: string) => repositoryPath(unmounted(repository))!;

  const pullRequestHead = Effect.fn("GiteaPullRequestApi.pullRequestHead")(function* (input: {
    host: string;
    repository: string;
    number: number;
    operation?: "getDiff" | "getDiffFileContents";
  }) {
    const operation = input.operation ?? "getDiff";
    const ref = `refs/pull/${input.number}/head`;
    const response = yield* request({
      ...input,
      operation,
      method: "GET",
      path: `${basePath(input.repository)}/git/refs/pull/${input.number}/head`,
    });
    const refs = yield* decode(
      operation,
      Schema.Array(
        Schema.Struct({ ref: Schema.String, object: Schema.Struct({ sha: Schema.String }) }),
      ),
      response,
    );
    const sha = refs.find((entry) => entry.ref === ref)?.object.sha.trim();
    if (!sha) {
      return yield* new GiteaPullRequestApiError({
        operation,
        reason: "failed",
        detail: "Gitea did not report the immutable pull request head.",
      });
    }
    return sha;
  });

  const getPullRequest = Effect.fn("GiteaPullRequestApi.getPullRequest")(function* (input: {
    host: string;
    repository: string;
    number: number;
    includeTracking?: boolean;
  }) {
    const operation = "getPullRequest";
    const response = yield* request({
      operation,
      host: input.host,
      repository: input.repository,
      method: "GET",
      path: query(`${basePath(input.repository)}/pulls/${input.number}`, {
        include_tracking: input.includeTracking === true ? "true" : undefined,
      }),
    });
    const raw = yield* decode(operation, RawPullRequest, response);
    const mapped = pullRequest(raw);
    if (mapped === null)
      return yield* new GiteaPullRequestApiError({
        operation,
        reason: "failed",
        detail: "Gitea returned an incomplete pull request.",
      });
    return mapped;
  });

  const getSearchPullRequest = Effect.fn("GiteaPullRequestApi.getSearchPullRequest")(
    function* (input: {
      host: string;
      repository: string;
      number: number;
      includeTracking?: boolean;
    }) {
      const response = yield* request({
        operation: "getPullRequest",
        host: input.host,
        repository: input.repository,
        method: "GET",
        path: query(`${basePath(input.repository)}/pulls/${input.number}`, {
          include_tracking: input.includeTracking ? "true" : undefined,
        }),
      });
      const raw = yield* decode("getPullRequest", RawPullRequest, response).pipe(Effect.option);
      return Option.match(raw, {
        onNone: () => null,
        onSome: pullRequest,
      });
    },
  );

  const getWorkflowApprovals = Effect.fn("GiteaPullRequestApi.getWorkflowApprovals")(
    function* (input: { host: string; repository: string; number: number }) {
      yield* validateHost(input.host);
      if (!(yield* getFeatures).includes("actions-run-approve"))
        return { supported: false, runs: [] };
      const pull = yield* getPullRequest(input);
      if (pull.state !== "open") return { supported: true, runs: [] };
      const runs = yield* GiteaWorkflows.list(gitea, {
        ...input,
        repository: unmounted(input.repository),
        headSha: pull.headSha,
      }).pipe(Effect.mapError((error) => failure("getWorkflowApprovals", error)));
      return { supported: true, runs };
    },
  );

  const approveWorkflows = Effect.fn("GiteaPullRequestApi.approveWorkflows")(function* (input: {
    host: string;
    repository: string;
    number: number;
  }) {
    const before = yield* getPullRequest(input);
    const approvals = yield* getWorkflowApprovals(input);
    if (!approvals.supported)
      return yield* new GiteaPullRequestApiError({
        operation: "approveWorkflows",
        reason: "failed",
        detail: "This Gitea server does not expose workflow approval metadata.",
      });
    for (const run of approvals.runs) {
      const current = yield* getPullRequest(input);
      if (
        current.state !== "open" ||
        current.headSha !== before.headSha ||
        !GiteaWorkflows.isCurrentPullWorkflow(run, {
          number: input.number,
          headSha: current.headSha,
        })
      ) {
        return yield* new GiteaPullRequestApiError({
          operation: "approveWorkflows",
          reason: "failed",
          detail: "The pull request head changed; refresh before approving workflows.",
        });
      }
      yield* request({
        operation: "approveWorkflows",
        ...input,
        method: "POST",
        path: `${basePath(input.repository)}/actions/runs/${run.id}/approve`,
      });
    }
  });

  const readUnknownPage = Effect.fn("GiteaPullRequestApi.readUnknownPage")(function* (input: {
    operation: string;
    host: string;
    repository: string;
    path: string;
    nullAsEmpty?: boolean;
  }) {
    const response = yield* request({
      operation: input.operation,
      host: input.host,
      repository: input.repository,
      path: input.path,
      method: "GET",
    });
    const decoded = yield* decode(
      input.operation,
      input.nullAsEmpty
        ? Schema.NullOr(Schema.Array(Schema.Unknown))
        : Schema.Array(Schema.Unknown),
      response,
    );
    const rows = decoded ?? [];
    return { rows, headers: response.headers } satisfies UnknownPage;
  });

  const listSearchPullRequests = Effect.fn("GiteaPullRequestApi.listSearchPullRequests")(
    function* (input: {
      readonly host: string;
      readonly repository: string;
      readonly state: PullRequestListState;
      readonly involvement: PullRequestInvolvement;
      readonly viewer: string;
      readonly limit: number;
      readonly query: string;
      readonly cursor?: ProviderListCursor;
      readonly includeTracking?: boolean;
    }) {
      const wanted = Math.max(1, input.limit);
      const delivered = input.cursor?.delivered ?? 0;
      let page = 1;
      let path = GiteaSearch.giteaSearchPath({
        repositoryPath: basePath(input.repository),
        query: input.query,
        state: input.state,
        involvement: input.involvement,
        viewer: input.viewer,
        page,
        limit: PAGE_SIZE,
        includeTracking: input.includeTracking === true,
      });
      let rowsSeen = 0;
      let rowsSkipped = 0;
      let consumed = 0;
      const collected: Array<GiteaPullRequest> = [];
      const viewerTeams =
        input.involvement === "reviewing"
          ? yield* getViewerTeams
          : { ids: new Set<number>(), available: true };
      const coverage = viewerTeams.available
        ? {}
        : {
            coverageWarning:
              "Some team review requests may be missing because Gitea team membership could not be read.",
          };

      while (page <= MAX_PAGINATION_PAGES) {
        const result = yield* readUnknownPage({
          operation: "listPullRequests",
          host: input.host,
          repository: input.repository,
          path,
        });
        rowsSeen += result.rows.length;
        const toSkip = Math.min(Math.max(0, delivered - rowsSkipped), result.rows.length);
        rowsSkipped += toSkip;
        const pageRows = result.rows.slice(toSkip);
        const next = nextPagePath({
          path,
          page,
          pageRows: result.rows.length,
          rowsSeen,
          headers: result.headers,
        });
        const hydrated = yield* Effect.forEach(
          pageRows,
          (row) => {
            const number = GiteaSearch.giteaSearchIssueNumber(row);
            return number === null
              ? Effect.succeed<GiteaPullRequest | null>(null)
              : getSearchPullRequest({
                  host: input.host,
                  repository: input.repository,
                  number,
                  includeTracking: input.includeTracking === true,
                });
          },
          { concurrency: SEARCH_HYDRATION_CONCURRENCY },
        );

        for (const [index, pullRequest] of hydrated.entries()) {
          consumed += 1;
          if (pullRequest === null) continue;
          if (
            !matchesPullRequest(
              pullRequest,
              input.state,
              input.involvement,
              input.viewer,
              viewerTeams.ids,
            )
          )
            continue;
          collected.push(pullRequest);
          if (collected.length === wanted) {
            if (page === MAX_PAGINATION_PAGES && next !== null) {
              return yield* new GiteaPullRequestApiError({
                operation: "listPullRequests",
                reason: "failed",
                detail: "Gitea pull request pagination exceeded the safe page limit.",
              });
            }
            return {
              items: collected,
              ...coverage,
              truncated: index < pageRows.length - 1 || next !== null,
              consumed,
            };
          }
        }
        if (next === null) break;
        path = next;
        page += 1;
      }
      if (page > MAX_PAGINATION_PAGES) {
        return yield* new GiteaPullRequestApiError({
          operation: "listPullRequests",
          reason: "failed",
          detail: "Gitea pull request pagination exceeded the safe page limit.",
        });
      }
      return {
        items: collected,
        ...coverage,
        truncated: false,
        consumed,
      };
    },
  );

  // A Cache rather than Effect.cachedWithTTL: that replays an interrupted caller's exit to every
  // concurrent waiter and keeps it for the TTL, so a cancelled detail read failed the PR activity
  // read beside it. A Cache lookup runs in its own fiber and drops interrupted entries.
  const featuresCache = yield* Cache.make({
    capacity: 1,
    timeToLive: "1 minute",
    lookup: () =>
      gitea.request({ operation: "getFeatures", method: "GET", path: "/settings/api" }).pipe(
        Effect.mapError((error) => failure("getFeatures", error)),
        Effect.flatMap((response) =>
          decode(
            "getFeatures",
            Schema.Struct({ features: Schema.optional(Schema.Array(Schema.String)) }),
            response,
          ),
        ),
        Effect.map((settings) => settings.features ?? []),
      ),
  });
  const getFeatures = Cache.get(featuresCache, undefined);

  const viewerTeamsCache = yield* Cache.make({
    capacity: 1,
    timeToLive: "1 minute",
    lookup: Effect.fn("GiteaPullRequestApi.getViewerTeams")(
      function* () {
        const teamIDs = new Set<number>();
        let path = query("/user/teams", { page: 1, limit: PAGE_SIZE });
        let rowsSeen = 0;
        for (let page = 1; page <= MAX_PAGINATION_PAGES; page += 1) {
          const response = yield* gitea
            .request({ operation: "getViewerTeams", method: "GET", path })
            .pipe(Effect.mapError((error) => failure("getViewerTeams", error)));
          const teams = yield* decode("getViewerTeams", Schema.Array(RawTeam), response);
          for (const team of teams) if (team.id !== undefined) teamIDs.add(team.id);
          rowsSeen += teams.length;
          const next = nextPagePath({
            path,
            page,
            pageRows: teams.length,
            rowsSeen,
            headers: response.headers,
          });
          if (next === null) return { ids: teamIDs, available: true };
          path = next;
        }
        return yield* new GiteaPullRequestApiError({
          operation: "getViewerTeams",
          reason: "failed",
          detail: "Gitea viewer team pagination exceeded the safe page limit.",
        });
      },
      // Public-only tokens can read pull requests while Gitea rejects their team lookup.
      // Team membership enriches individual review requests and must not hide those matches.
      Effect.orElseSucceed(() => ({ ids: new Set<number>(), available: false })),
    ),
  });
  const getViewerTeams = Cache.get(viewerTeamsCache, undefined);

  const readUnknownSlice = Effect.fn("GiteaPullRequestApi.readUnknownSlice")(function* (input: {
    operation: string;
    host: string;
    repository: string;
    path: string;
    limit: number;
    nullAsEmpty?: boolean;
    requirePaginationEvidence?: boolean;
  }) {
    const rows: Array<unknown> = [];
    let path = input.path;
    let rowsSeen = 0;
    for (let page = 1; page <= MAX_PAGINATION_PAGES; page += 1) {
      const result = yield* readUnknownPage({
        operation: input.operation,
        host: input.host,
        repository: input.repository,
        path,
        ...(input.nullAsEmpty === undefined ? {} : { nullAsEmpty: input.nullAsEmpty }),
      });
      rowsSeen += result.rows.length;
      const remaining = Math.max(0, input.limit - rows.length);
      rows.push(...result.rows.slice(0, remaining));
      const next = nextPagePath({
        path,
        page,
        pageRows: result.rows.length,
        rowsSeen,
        headers: result.headers,
      });
      const hasPaginationEvidence =
        nextLink(result.headers) !== null || totalCount(result.headers) !== null;
      const paginationNext =
        input.requirePaginationEvidence && !hasPaginationEvidence ? null : next;
      // Native unpaginated endpoints can return more than the requested page size. Exactly
      // one requested page is ambiguous when headers do not establish whether more rows exist.
      const paginationUncertain =
        input.requirePaginationEvidence === true &&
        !hasPaginationEvidence &&
        result.rows.length === PAGE_SIZE;
      if (result.rows.length > remaining || rows.length >= input.limit) {
        return {
          rows,
          truncated:
            result.rows.length > remaining || paginationNext !== null || paginationUncertain,
        };
      }
      if (paginationNext === null) return { rows, truncated: paginationUncertain };
      path = paginationNext;
    }
    return { rows, truncated: true };
  });

  const listPullRequests: GiteaPullRequestApi["Service"]["listPullRequests"] = Effect.fn(
    "GiteaPullRequestApi.listPullRequests",
  )(function* (input) {
    const relationshipOnly = input.relationshipOnly === true;
    const search = input.query?.trim();
    if (!relationshipOnly && search !== undefined && search !== "") {
      return yield* listSearchPullRequests({ ...input, query: search });
    }
    const wanted = Math.max(1, input.limit);
    const delivered = input.cursor?.delivered ?? 0;
    const endpointState =
      input.state === "open" ? "open" : input.state === "all" ? "all" : "closed";
    let page = 1;
    let path = query(`${basePath(input.repository)}/pulls`, {
      state: endpointState,
      sort: relationshipOnly ? "oldest" : "recentupdate",
      page,
      limit: PAGE_SIZE,
      include_tracking: !relationshipOnly && input.includeTracking === true ? "true" : undefined,
      ...(input.involvement === "authored" ? { poster: input.viewer } : {}),
    });
    let rowsSeen = 0;
    let rowsSkipped = 0;
    let consumed = 0;
    let relationshipEvidenceIncomplete = false;
    let reportedRelationshipTotal: number | null = null;
    const relationshipNumbers = new Set<number>();
    const repositoryIdsByName = new Map<string, number>();
    const expectedRepository = unmounted(input.repository).trim().toLowerCase();
    const collected: Array<GiteaPullRequest> = [];
    const viewerTeams =
      input.involvement === "reviewing"
        ? yield* getViewerTeams
        : { ids: new Set<number>(), available: true };
    const coverage = viewerTeams.available
      ? {}
      : {
          coverageWarning:
            "Some team review requests may be missing because Gitea team membership could not be read.",
        };
    const maxPages = relationshipOnly ? DEPENDENCY_PAGINATION_PAGES : MAX_PAGINATION_PAGES;
    let pagesRead = 0;
    let prefetchedPage: UnknownPage | null = null;
    let next: string | null = null;
    if (relationshipOnly && delivered > 0) {
      prefetchedPage = yield* readUnknownPage({
        operation: "listPullRequests",
        host: input.host,
        repository: input.repository,
        path,
      });
      pagesRead = 1;
      const pageSize = prefetchedPage.rows.length;
      if (pageSize > 0 && delivered >= pageSize) {
        page = Math.floor(delivered / pageSize) + 1;
        rowsSeen = (page - 1) * pageSize;
        rowsSkipped = rowsSeen;
        path = pathAtPage(path, page);
        const pageTotal = totalCount(prefetchedPage.headers);
        if (pageTotal === null) relationshipEvidenceIncomplete = true;
        else reportedRelationshipTotal = pageTotal;
        prefetchedPage = null;
      }
    }
    while (pagesRead < maxPages || prefetchedPage !== null) {
      const prefetched = prefetchedPage;
      const result =
        prefetched ??
        (yield* readUnknownPage({
          operation: "listPullRequests",
          host: input.host,
          repository: input.repository,
          path,
        }));
      prefetchedPage = null;
      if (prefetched === null) pagesRead += 1;
      rowsSeen += result.rows.length;
      if (relationshipOnly) {
        const pageTotal = totalCount(result.headers);
        if (pageTotal === null) relationshipEvidenceIncomplete = true;
        else if (reportedRelationshipTotal === null) reportedRelationshipTotal = pageTotal;
        else if (pageTotal !== reportedRelationshipTotal) relationshipEvidenceIncomplete = true;
      }
      const toSkip = Math.min(Math.max(0, delivered - rowsSkipped), result.rows.length);
      rowsSkipped += toSkip;
      const pageRows = result.rows.slice(toSkip);
      next = nextPagePath({
        path,
        page,
        pageRows: result.rows.length,
        rowsSeen,
        headers: result.headers,
      });
      if (
        relationshipOnly &&
        reportedRelationshipTotal !== null &&
        (rowsSeen > reportedRelationshipTotal ||
          (next === null && rowsSeen !== reportedRelationshipTotal))
      ) {
        relationshipEvidenceIncomplete = true;
      }
      for (const [index, row] of pageRows.entries()) {
        consumed += 1;
        const decoded = decodeRow(row);
        if (Option.isNone(decoded)) {
          relationshipEvidenceIncomplete = relationshipOnly || relationshipEvidenceIncomplete;
          continue;
        }
        const pr = pullRequest(decoded.value);
        if (pr === null) {
          relationshipEvidenceIncomplete = relationshipOnly || relationshipEvidenceIncomplete;
          continue;
        }
        if (relationshipOnly) {
          const targetRepository = pr.baseRepositoryNameWithOwner?.toLowerCase();
          if (targetRepository === undefined || targetRepository !== expectedRepository) {
            relationshipEvidenceIncomplete = true;
            continue;
          }
          if (relationshipNumbers.has(pr.number)) {
            relationshipEvidenceIncomplete = true;
            continue;
          }
          relationshipNumbers.add(pr.number);
          for (const [name, id] of [
            [pr.baseRepositoryNameWithOwner, pr.baseRepositoryId],
            [pr.headRepositoryNameWithOwner, pr.headRepositoryId],
          ] as const) {
            if (name === null || id === null || id < 0) continue;
            const key = name.toLowerCase();
            const observed = repositoryIdsByName.get(key);
            if (observed === undefined) repositoryIdsByName.set(key, id);
            else if (observed !== id) relationshipEvidenceIncomplete = true;
          }
        }
        if (
          !matchesPullRequest(pr, input.state, input.involvement, input.viewer, viewerTeams.ids)
        ) {
          relationshipEvidenceIncomplete = relationshipOnly || relationshipEvidenceIncomplete;
          continue;
        }
        collected.push(pr);
        if (collected.length === wanted) {
          if (pagesRead === maxPages && next !== null && !relationshipOnly) {
            return yield* new GiteaPullRequestApiError({
              operation: "listPullRequests",
              reason: "failed",
              detail: "Gitea pull request pagination exceeded the safe page limit.",
            });
          }
          return {
            items: collected,
            ...coverage,
            truncated:
              relationshipEvidenceIncomplete || index < pageRows.length - 1 || next !== null,
            consumed,
          };
        }
      }
      if (next === null) break;
      path = next;
      page += 1;
    }
    if (next !== null && !relationshipOnly) {
      return yield* new GiteaPullRequestApiError({
        operation: "listPullRequests",
        reason: "failed",
        detail: "Gitea pull request pagination exceeded the safe page limit.",
      });
    }
    return {
      items: collected,
      ...coverage,
      truncated: relationshipOnly && (relationshipEvidenceIncomplete || next !== null),
      consumed,
    };
  });

  const getRepositoryAccess = Effect.fn("GiteaPullRequestApi.getRepositoryAccess")(
    function* (input: { host: string; repository: string }) {
      const operation = "getRepositoryAccess";
      const response = yield* request({
        operation,
        ...input,
        method: "GET",
        path: basePath(input.repository),
      });
      const repo = yield* decode(operation, RawRepository, response);
      return {
        canWrite: repo.permissions?.push === true || repo.permissions?.admin === true,
        mergeCapabilities: {
          merge: repo.allow_merge_commits === true,
          squash: repo.allow_squash_merge === true,
          rebase: repo.allow_rebase === true,
        },
        updateMethods: [
          ...(repo.allow_merge_update === true ? (["merge"] as const) : []),
          ...(repo.allow_rebase_update === true ? (["rebase"] as const) : []),
        ],
      };
    },
  );

  const listComments = Effect.fn("GiteaPullRequestApi.listComments")(function* (input: {
    host: string;
    repository: string;
    number: number;
  }) {
    const all: Array<PullRequestComment> = [];
    let path = query(`${basePath(input.repository)}/issues/${input.number}/comments`, {
      page: 1,
      limit: PAGE_SIZE,
    });
    let rowsSeen = 0;
    for (let page = 1; page <= CONVERSATION_PAGES; page += 1) {
      const result = yield* readUnknownPage({
        operation: "listComments",
        ...input,
        path,
      });
      rowsSeen += result.rows.length;
      for (const row of result.rows) {
        const decoded = decodeComment(row);
        if (Option.isNone(decoded)) continue;
        const body = decoded.value.body ?? "";
        const createdAt = iso(decoded.value.created_at);
        if (!createdAt || !body.trim()) continue;
        all.push({
          id: `issue:${decoded.value.id}`,
          kind: "issue-comment",
          author: actor(decoded.value.user),
          body,
          createdAt,
          url: decoded.value.html_url ?? null,
          path: null,
          reviewState: null,
        });
      }
      const next = nextPagePath({
        path,
        page,
        pageRows: result.rows.length,
        rowsSeen,
        headers: result.headers,
      });
      if (next === null) return { comments: all, truncated: false };
      if (page === CONVERSATION_PAGES) return { comments: all, truncated: true };
      path = next;
    }
    return { comments: all, truncated: false };
  });

  const listReviews = Effect.fn("GiteaPullRequestApi.listReviews")(function* (input: {
    host: string;
    repository: string;
    number: number;
  }) {
    const reviewRows: Array<unknown> = [];
    let path = query(`${basePath(input.repository)}/pulls/${input.number}/reviews`, {
      page: 1,
      limit: PAGE_SIZE,
    });
    let rowsSeen = 0;
    let reviewsTruncated = false;
    for (let page = 1; page <= CONVERSATION_PAGES; page += 1) {
      const result = yield* readUnknownPage({
        operation: "listReviews",
        ...input,
        path,
      });
      reviewRows.push(...result.rows);
      rowsSeen += result.rows.length;
      const next = nextPagePath({
        path,
        page,
        pageRows: result.rows.length,
        rowsSeen,
        headers: result.headers,
      });
      if (next === null) break;
      if (page === CONVERSATION_PAGES) {
        reviewsTruncated = true;
        break;
      }
      path = next;
    }
    const comments: Array<PullRequestComment> = [];
    const threads: Array<PullRequestReviewThread> = [];
    let commentsTruncated = reviewsTruncated;
    let remainingReviewCommentRows = PAGE_SIZE * CONVERSATION_PAGES;
    for (const row of reviewRows) {
      const review = decodeReview(row);
      if (Option.isNone(review)) continue;
      const state = review.value.state?.toUpperCase();
      if (state === "PENDING") continue;
      const reviewAt = iso(review.value.submitted_at ?? review.value.updated_at);
      const reviewState = review.value.dismissed
        ? "dismissed"
        : state === "REQUEST_CHANGES"
          ? "changes-requested"
          : (state?.toLowerCase().replaceAll("_", "-") ?? null);
      const hasVerdict =
        reviewState === "approved" ||
        reviewState === "changes-requested" ||
        reviewState === "dismissed";
      if (reviewAt && (hasVerdict || (review.value.body ?? "").trim())) {
        comments.push({
          id: `review:${review.value.id}`,
          kind: "review",
          author: actor(review.value.user),
          body: review.value.body ?? "",
          createdAt: reviewAt,
          url: review.value.html_url ?? null,
          path: null,
          reviewState,
          ...(review.value.stale === undefined ? {} : { reviewStale: review.value.stale }),
        });
      }
      if (remainingReviewCommentRows === 0) {
        commentsTruncated = true;
        continue;
      }
      const codeRows = yield* readUnknownSlice({
        operation: "listReviewComments",
        ...input,
        path: query(
          `${basePath(input.repository)}/pulls/${input.number}/reviews/${review.value.id}/comments`,
          { page: 1, limit: PAGE_SIZE },
        ),
        limit: remainingReviewCommentRows,
        requirePaginationEvidence: true,
      });
      remainingReviewCommentRows -= codeRows.rows.length;
      commentsTruncated ||= codeRows.truncated;
      const grouped = new Map<
        string,
        Array<{
          readonly rawId: number;
          readonly path: string;
          readonly line: number | null;
          readonly side: "left" | "right";
          readonly resolved: boolean;
          readonly comment: PullRequestReviewThread["comments"][number];
        }>
      >();
      for (const codeRow of codeRows.rows) {
        const decoded = decodeReviewComment(codeRow);
        if (Option.isNone(decoded)) continue;
        const mapped = decoded.value;
        const createdAt = iso(mapped.created_at);
        if (!createdAt || !(mapped.body ?? "").trim()) continue;
        comments.push({
          id: `review-comment:${mapped.id}`,
          kind: "review-comment",
          author: actor(mapped.user),
          body: mapped.body ?? "",
          createdAt,
          url: mapped.html_url ?? null,
          path: mapped.path,
          reviewState: null,
        });
        const line =
          mapped.position && mapped.position > 0
            ? mapped.position
            : mapped.original_position && mapped.original_position > 0
              ? mapped.original_position
              : null;
        const side = mapped.position && mapped.position > 0 ? "right" : "left";
        const key = `${review.value.id}\0${mapped.path}\0${side}:${line ?? 0}`;
        const entries = grouped.get(key) ?? [];
        entries.push({
          rawId: mapped.id,
          path: mapped.path,
          line,
          side,
          resolved: mapped.resolver != null,
          comment: {
            id: `review-comment:${mapped.id}`,
            author: actor(mapped.user),
            body: mapped.body ?? "",
            createdAt,
            url: mapped.html_url ?? null,
          },
        });
        grouped.set(key, entries);
      }
      for (const entries of grouped.values()) {
        entries.sort(
          (left, right) =>
            left.comment.createdAt.localeCompare(right.comment.createdAt) ||
            left.rawId - right.rawId,
        );
        const first = entries[0];
        if (first === undefined) continue;
        threads.push({
          id: String(first.rawId),
          path: first.path,
          line: first.line,
          side: first.side,
          isResolved: entries.some((entry) => entry.resolved),
          isOutdated: review.value.stale ?? false,
          comments: entries.map((entry) => entry.comment),
        });
      }
    }
    return { comments, threads, truncated: commentsTruncated };
  });

  const listCommits = Effect.fn("GiteaPullRequestApi.listCommits")(function* (input: {
    host: string;
    repository: string;
    number: number;
  }) {
    const rows: Array<unknown> = [];
    let path = query(`${basePath(input.repository)}/pulls/${input.number}/commits`, {
      page: 1,
      limit: PAGE_SIZE,
    });
    let rowsSeen = 0;
    for (let page = 1; page <= MAX_PAGINATION_PAGES; page += 1) {
      const result = yield* readUnknownPage({
        operation: "listCommits",
        ...input,
        path,
      });
      rows.push(...result.rows);
      rowsSeen += result.rows.length;
      const next = nextPagePath({
        path,
        page,
        pageRows: result.rows.length,
        rowsSeen,
        headers: result.headers,
      });
      if (next === null) break;
      path = next;
    }
    return rows.flatMap((row): ReadonlyArray<PullRequestCommit> => {
      const decoded = decodeCommit(row);
      if (Option.isNone(decoded) || !decoded.value.sha.trim()) return [];
      const value = decoded.value;
      const committedDate = iso(
        value.commit?.committer?.date ?? value.commit?.author?.date ?? value.created,
      );
      if (!committedDate) return [];
      const author = actor(value.author) ?? actor(value.committer);
      return [
        {
          oid: value.sha.trim(),
          messageHeadline: value.commit?.message?.split("\n", 1)[0] ?? "",
          committedDate,
          ...(author === null ? {} : { authors: [author] }),
        },
      ];
    });
  });

  const listChecks = Effect.fn("GiteaPullRequestApi.listChecks")(function* (input: {
    host: string;
    repository: string;
    sha: string;
  }) {
    const operation = "listChecks";
    if (input.sha.trim() === "") return [];
    const statuses: Array<RawCommitStatus> = [];
    let path = query(
      `${basePath(input.repository)}/commits/${encodeURIComponent(input.sha)}/status`,
      { page: 1, limit: PAGE_SIZE },
    );
    let rowsSeen = 0;
    for (let page = 1; page <= MAX_PAGINATION_PAGES; page += 1) {
      const response = yield* request({
        operation,
        host: input.host,
        repository: input.repository,
        method: "GET",
        path,
      });
      const combined = yield* decode(operation, RawCombinedStatus, response);
      const pageStatuses = combined.statuses ?? [];
      statuses.push(...pageStatuses);
      rowsSeen += pageStatuses.length;
      const next = nextPagePath({
        path,
        page,
        pageRows: pageStatuses.length,
        rowsSeen,
        headers: response.headers,
        ...(combined.total_count === undefined ? {} : { bodyTotalCount: combined.total_count }),
      });
      if (next === null) break;
      path = next;
    }
    return dedupeChecks(
      statuses.flatMap((status) => {
        const name = status.context?.trim();
        if (!name) return [];
        const state = status.status;
        return [
          {
            workflowName: null,
            at: iso(status.updated_at),
            check: {
              name,
              status:
                state === "success"
                  ? "success"
                  : state === "pending"
                    ? "pending"
                    : state === "failure" || state === "error" || state === "warning"
                      ? "failure"
                      : state === "skipped"
                        ? "skipped"
                        : "neutral",
              description: status.description?.trim() || null,
              url: resolveCheckUrl(
                status.target_url,
                Option.getOrElse(gitea.baseUrl, () => `https://${input.host}`),
              ),
            },
          },
        ];
      }),
    );
  });

  const fileContents = Effect.fn("GiteaPullRequestApi.fileContents")(function* (input: {
    host: string;
    repository: string;
    path: string;
    ref: string;
    objectId?: string;
    alternateRef?: string;
  }) {
    const operation = "getDiffFileContents";
    const path = encodedFilePath(input.path);
    if (path === null) {
      return yield* new GiteaPullRequestApiError({
        operation,
        reason: "failed",
        detail: "Gitea file paths must be repository-relative paths without traversal segments.",
      });
    }
    const refs = [input.ref];
    if (input.objectId && input.alternateRef && input.alternateRef !== input.ref) {
      refs.push(input.alternateRef);
    }
    for (const ref of refs) {
      const response = yield* request({
        operation,
        host: input.host,
        repository: input.repository,
        method: "GET",
        path: query(`${basePath(input.repository)}/contents/${path}`, { ref }),
      }).pipe(
        Effect.catchIf(
          (error) =>
            input.objectId !== undefined &&
            refs.length > 1 &&
            isGiteaCliError(error.cause) &&
            error.cause.status === 404,
          () => Effect.succeed(null),
        ),
      );
      if (response === null) continue;
      const contents = yield* decode(operation, RawContents, response);
      if (contents.type !== "file" || contents.encoding !== "base64" || contents.content == null) {
        return yield* new GiteaPullRequestApiError({
          operation,
          reason: "failed",
          detail: "Gitea did not return base64 file contents.",
        });
      }
      if (input.objectId && !contents.sha?.toLowerCase().startsWith(input.objectId.toLowerCase())) {
        continue;
      }
      return Buffer.from(contents.content.replaceAll("\n", ""), "base64").toString("utf8");
    }
    return yield* new GiteaPullRequestApiError({
      operation,
      reason: "failed",
      detail:
        "The file revisions no longer match this diff. Refresh the pull request before expanding context.",
    });
  });

  const write = (input: {
    operation: string;
    host: string;
    repository: string;
    method: "POST" | "PATCH" | "PUT" | "DELETE";
    path: string;
    body?: Readonly<Record<string, unknown>>;
  }) =>
    request({
      operation: input.operation,
      host: input.host,
      repository: input.repository,
      method: input.method,
      path: input.path,
      ...(input.body === undefined ? {} : { body: encodeObject(input.body) }),
    }).pipe(Effect.asVoid);

  const getAutoMergeEnabled = Effect.fn("GiteaPullRequestApi.getAutoMergeEnabled")(
    function* (input: { host: string; repository: string; number: number }) {
      const features = yield* getFeatures.pipe(
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      );
      if (features.includes("pull-auto-merge-state")) {
        return (yield* getPullRequest(input)).autoMergeEnabled;
      }
      const operation = "getAutoMergeEnabled";
      const events: Array<GiteaLifecycle.RawGiteaLifecycleEvent> = [];
      let path = query(`${basePath(input.repository)}/issues/${input.number}/timeline`, {
        page: 1,
        limit: PAGE_SIZE,
      });
      for (let page = 1; page <= MAX_PAGINATION_PAGES; page += 1) {
        const response = yield* request({
          operation,
          host: input.host,
          repository: input.repository,
          method: "GET",
          path,
        });
        const pageEvents = yield* decode(
          operation,
          Schema.Array(GiteaLifecycle.RawGiteaLifecycleEvent),
          response,
        );
        events.push(...pageEvents);
        // Gitea's timeline route reports the current page length in X-Total-Count rather than the
        // total number of events, so that header cannot prove the timeline is complete.
        const next =
          nextLink(response.headers) ??
          (pageEvents.length >= PAGE_SIZE ? pathAtPage(path, page + 1) : null);
        if (next === null) return GiteaLifecycle.autoMergeEnabled(events);
        path = next;
      }
      return yield* new GiteaPullRequestApiError({
        operation,
        reason: "failed",
        detail: "Gitea's pull request timeline exceeded the pagination safety bound.",
      });
    },
  );

  const setDraftState = Effect.fn("GiteaPullRequestApi.setDraftState")(function* (input: {
    host: string;
    repository: string;
    number: number;
    action: Extract<PullRequestAction, "draft" | "ready">;
  }) {
    const features = yield* getFeatures.pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    if (features.includes("pull-draft")) {
      return yield* write({
        operation: "runAction",
        host: input.host,
        repository: input.repository,
        method: "PATCH",
        path: `${basePath(input.repository)}/pulls/${input.number}`,
        body: { draft: input.action === "draft" },
      });
    }
    const before = yield* getPullRequest(input);
    const title = GiteaLifecycle.titleForDraftAction({
      action: input.action,
      title: before.title,
      isDraft: before.isDraft,
      prefixes: draftPrefixes,
    });
    if (title === null) {
      return yield* new GiteaPullRequestApiError({
        operation: "runAction",
        reason: "failed",
        detail:
          "Gitea reports this pull request as draft, but its title does not start with a configured T3CODE_GITEA_DRAFT_PREFIXES value.",
      });
    }
    if (title === before.title) return;

    const path = `${basePath(input.repository)}/pulls/${input.number}`;
    yield* write({
      operation: "runAction",
      host: input.host,
      repository: input.repository,
      method: "PATCH",
      path,
      body: { title },
    });
    const after = yield* getPullRequest(input);
    const expectedDraft = input.action === "draft";
    if (after.isDraft === expectedDraft) return;

    // A mismatched prefix changed the title without changing Gitea's draft state. Put the title
    // back only while it is still exactly the value this operation wrote.
    if (after.title === title) {
      yield* write({
        operation: "runAction",
        host: input.host,
        repository: input.repository,
        method: "PATCH",
        path,
        body: { title: before.title },
      });
    }
    return yield* new GiteaPullRequestApiError({
      operation: "runAction",
      reason: "failed",
      detail:
        "Gitea did not apply the requested draft state. Set T3CODE_GITEA_DRAFT_PREFIXES to the server's WORK_IN_PROGRESS_PREFIXES value.",
    });
  });

  const listConversationReactions = Effect.fn("GiteaPullRequestApi.listConversationReactions")(
    function* (input: {
      host: string;
      repository: string;
      number: number;
      viewer: string;
      subjectIds: ReadonlyArray<string>;
    }) {
      const supportsReviewReactions = (yield* getFeatures.pipe(
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      )).includes("pull-review-reactions");
      const targets: Array<{
        readonly subjectId: string | undefined;
        readonly target: GiteaConversationReactionTarget;
      }> = [{ subjectId: undefined, target: { kind: "pull-request" } }];
      for (const subjectId of new Set(input.subjectIds)) {
        const target = reactionTarget(subjectId);
        if (target !== null && (target.kind !== "review" || supportsReviewReactions))
          targets.push({ subjectId, target });
      }
      const reactions = yield* Effect.forEach(
        targets,
        (entry) =>
          (entry.target.kind === "comment"
            ? // Gitea's comment-reaction handler returns the whole list and ignores pagination.
              readUnknownPage({
                operation: "listConversationReactions",
                host: input.host,
                repository: input.repository,
                path: `${basePath(input.repository)}/issues/comments/${entry.target.id}/reactions`,
                nullAsEmpty: true,
              }).pipe(Effect.map(({ rows }) => ({ rows, truncated: false })))
            : readUnknownSlice({
                operation: "listConversationReactions",
                host: input.host,
                repository: input.repository,
                path: query(
                  entry.target.kind === "review"
                    ? `${basePath(input.repository)}/pulls/${input.number}/reviews/${entry.target.id}/reactions`
                    : `${basePath(input.repository)}/issues/${input.number}/reactions`,
                  { page: 1, limit: PAGE_SIZE },
                ),
                limit: PAGE_SIZE * CONVERSATION_PAGES,
                requirePaginationEvidence: true,
                nullAsEmpty: true,
              })
          ).pipe(
            Effect.map((result) => ({
              subjectId: entry.subjectId,
              reactions: result.truncated
                ? []
                : reactionsForViewer(
                    result.rows.flatMap((row) => {
                      const decoded = decodeReaction(row);
                      return Option.isSome(decoded) ? [decoded.value] : [];
                    }),
                    input.viewer,
                  ),
            })),
          ),
        { concurrency: 4 },
      );
      return {
        pullRequest: reactions.find((entry) => entry.subjectId === undefined)?.reactions ?? [],
        bySubjectId: new Map(
          reactions.flatMap((entry) =>
            entry.subjectId === undefined ? [] : [[entry.subjectId, entry.reactions] as const],
          ),
        ),
      };
    },
  );

  const revertPullRequest = Effect.fn("GiteaPullRequestApi.revertPullRequest")(function* (input: {
    host: string;
    repository: string;
    number: number;
  }) {
    yield* validateHost(input.host);
    if (!(yield* getFeatures).includes("pull-revert"))
      return yield* new GiteaPullRequestApiError({
        operation: "revertPullRequest",
        reason: "failed",
        detail: "This Gitea server does not expose native pull request reverts.",
      });
    return yield* write({
      operation: "revertPullRequest",
      ...input,
      method: "POST",
      path: `${basePath(input.repository)}/pulls/${input.number}/revert`,
    });
  });

  const actionsCi = makeActionsCi({
    kind: "gitea",
    ...(Option.isSome(gitea.baseUrl) ? { baseUrl: gitea.baseUrl.value } : {}),
    request: (input) => request({ ...input, operation: "ci" }),
    fail: (detail) => new GiteaPullRequestApiError({ operation: "ci", reason: "failed", detail }),
  });

  return GiteaPullRequestApi.of({
    getCiRuns: Effect.fn("GiteaPullRequestApi.getCiRuns")((input) =>
      actionsCi.getCiRuns({ ...input, repository: unmounted(input.repository) }),
    ),
    getCiJobs: Effect.fn("GiteaPullRequestApi.getCiJobs")((input) =>
      actionsCi.getCiJobs({ ...input, repository: unmounted(input.repository) }),
    ),
    rerunCi: Effect.fn("GiteaPullRequestApi.rerunCi")((input) =>
      actionsCi.rerunCi({ ...input, repository: unmounted(input.repository) }),
    ),
    getFeatures: Effect.fn("GiteaPullRequestApi.getFeatures")(() => getFeatures),
    getWorkflowApprovals,
    getViewer: Effect.fn("GiteaPullRequestApi.getViewer")(function* () {
      const response = yield* gitea
        .request({
          operation: "getViewer",
          method: "GET",
          path: "/user",
        })
        .pipe(Effect.mapError((error) => failure("getViewer", error)));
      const user = yield* decode("getViewer", RawUser, response);
      const login = user.login?.trim();
      if (!login)
        return yield* new GiteaPullRequestApiError({
          operation: "getViewer",
          reason: "failed",
          detail: "Gitea did not identify the signed-in account.",
        });
      return login;
    }),
    listPullRequests,
    getPullRequest,
    getRepositoryAccess,
    getAutoMergeEnabled,
    listComments,
    listReviews,
    listConversationReactions,
    listCommits,
    listChecks,
    getDiff: Effect.fn("GiteaPullRequestApi.getDiff")(function* (input) {
      yield* validateHost(input.host);
      let path =
        input.commit === undefined
          ? `${basePath(input.repository)}/pulls/${input.number}.diff`
          : `${basePath(input.repository)}/git/commits/${encodeURIComponent(input.commit)}.diff`;
      if (input.commit === undefined) {
        const features = yield* getFeatures.pipe(Effect.option);
        // The fork's pull-revert API ships raw comparisons too. A PR's saved merge base can
        // lag a branch update, while viewed-file validation already uses the current one.
        if (Option.isSome(features) && features.value.includes("pull-revert")) {
          const pull = yield* getPullRequest(input);
          if (pull.state === "open") {
            if (pull.baseSha === "") {
              return yield* new GiteaPullRequestApiError({
                operation: "getDiff",
                reason: "failed",
                detail: "Gitea did not report the immutable revisions for this comparison.",
              });
            }
            const headSha = yield* pullRequestHead(input);
            path = query(
              `${basePath(input.repository)}/compare/${encodeURIComponent(pull.baseSha)}...${encodeURIComponent(headSha)}`,
              { output: "diff" },
            );
          }
        }
      }
      const response = yield* request({
        operation: "getDiff",
        host: input.host,
        repository: input.repository,
        method: "GET",
        path,
        maxBytes: DIFF_MAX_BYTES,
      });
      return { patch: response.body, truncated: response.truncated };
    }),
    getDiffFileContents: Effect.fn("GiteaPullRequestApi.getDiffFileContents")(function* (input) {
      if (encodedFilePath(input.oldPath) === null || encodedFilePath(input.newPath) === null) {
        return yield* new GiteaPullRequestApiError({
          operation: "getDiffFileContents",
          reason: "failed",
          detail: "Gitea file paths must be repository-relative paths without traversal segments.",
        });
      }
      const pr = yield* getPullRequest(input);
      let oldRef = pr.mergeBaseSha || (input.oldObjectId ? pr.baseSha : "");
      let newRef = pr.headSha;
      if (input.commit !== undefined) {
        const operation = "getDiffFileContents";
        const response = yield* request({
          operation,
          host: input.host,
          repository: input.repository,
          method: "GET",
          path: query(
            `${basePath(input.repository)}/git/commits/${encodeURIComponent(input.commit)}`,
            {
              stat: "false",
              verification: "false",
              files: "false",
            },
          ),
        });
        const commit = yield* decode(operation, RawCommit, response);
        newRef = commit.sha.trim();
        oldRef = commit.parents?.[0]?.sha?.trim() ?? "";
      }
      if (input.changeType !== "new" && oldRef === "") {
        return yield* new GiteaPullRequestApiError({
          operation: "getDiffFileContents",
          reason: "failed",
          detail: "Gitea did not report the immutable revision before this change.",
        });
      }
      if (input.commit === undefined && pr.state === "open") {
        const features = yield* getFeatures.pipe(Effect.option);
        const freshComparison = Option.isNone(features) || features.value.includes("pull-revert");
        if (
          freshComparison &&
          ((input.changeType !== "new" && input.oldObjectId === undefined) ||
            (input.changeType !== "deleted" && input.newObjectId === undefined))
        ) {
          return yield* new GiteaPullRequestApiError({
            operation: "getDiffFileContents",
            reason: "failed",
            detail:
              "This diff does not identify the file revisions needed to expand context safely.",
          });
        }
      }
      if (input.commit === undefined && input.changeType !== "deleted" && input.newObjectId) {
        newRef = yield* pullRequestHead({ ...input, operation: "getDiffFileContents" });
      }
      if (input.changeType !== "deleted" && newRef === "") {
        return yield* new GiteaPullRequestApiError({
          operation: "getDiffFileContents",
          reason: "failed",
          detail: "Gitea did not report the immutable revision after this change.",
        });
      }
      return yield* Effect.all(
        {
          oldContents:
            input.changeType === "new"
              ? Effect.succeed("")
              : fileContents({
                  ...input,
                  path: input.oldPath,
                  ref: oldRef,
                  ...(input.oldObjectId === undefined ? {} : { objectId: input.oldObjectId }),
                  ...(input.commit !== undefined || input.oldObjectId === undefined
                    ? {}
                    : { alternateRef: pr.baseSha }),
                }),
          newContents:
            input.changeType === "deleted"
              ? Effect.succeed("")
              : fileContents({
                  ...input,
                  path: input.newPath,
                  ref: newRef,
                  ...(input.newObjectId === undefined ? {} : { objectId: input.newObjectId }),
                }),
        },
        { concurrency: 2 },
      );
    }),
    runAction: Effect.fn("GiteaPullRequestApi.runAction")((input) => {
      const path = `${basePath(input.repository)}/pulls/${input.number}`;
      switch (input.action) {
        case "merge":
        case "enable-auto-merge":
          return getPullRequest(input).pipe(
            Effect.flatMap((pr) => {
              if (pr.headSha === "") {
                return Effect.fail(
                  new GiteaPullRequestApiError({
                    operation: "runAction",
                    reason: "failed",
                    detail: "Gitea did not report the pull request head commit.",
                  }),
                );
              }
              return write({
                operation: "runAction",
                host: input.host,
                repository: input.repository,
                method: "POST",
                path: `${path}/merge`,
                body: {
                  do: input.mergeMethod ?? "merge",
                  head_commit_id: pr.headSha,
                  ...(input.action === "enable-auto-merge"
                    ? { merge_when_checks_succeed: true }
                    : {}),
                },
              });
            }),
          );
        case "disable-auto-merge":
          return write({
            operation: "runAction",
            host: input.host,
            repository: input.repository,
            method: "DELETE",
            path: `${path}/merge`,
          });
        case "close":
          return write({
            operation: "runAction",
            host: input.host,
            repository: input.repository,
            method: "PATCH",
            path,
            body: { state: "closed" },
          });
        case "reopen":
          return write({
            operation: "runAction",
            host: input.host,
            repository: input.repository,
            method: "PATCH",
            path,
            body: { state: "open" },
          });
        case "update-branch":
          return write({
            operation: "runAction",
            host: input.host,
            repository: input.repository,
            method: "POST",
            path: query(`${path}/update`, {
              style: input.updateMethod,
            }),
          });
        case "ready":
        case "draft":
          return setDraftState({
            host: input.host,
            repository: input.repository,
            number: input.number,
            action: input.action,
          });
        case "approve-workflows":
          return approveWorkflows(input);
        case "revert":
          return revertPullRequest(input);
        case "delete-branch":
          return Effect.fail(
            new GiteaPullRequestApiError({
              operation: "runAction",
              reason: "failed",
              detail: "Gitea does not support deleting a pull request's source branch here.",
            }),
          );
      }
    }),
    getViewedFiles: Effect.fn("GiteaPullRequestApi.getViewedFiles")(function* (input) {
      const response = yield* request({
        ...input,
        operation: "getViewedFiles",
        method: "GET",
        path: `${basePath(input.repository)}/pulls/${input.number}/viewed-files`,
      });
      const value = yield* decode(
        "getViewedFiles",
        Schema.Struct({
          head_sha: Schema.String,
          files: Schema.Array(Schema.Struct({ path: Schema.String, viewed: Schema.Boolean })),
        }),
        response,
      );
      return { headSha: value.head_sha, files: value.files };
    }),
    setFilesViewed: Effect.fn("GiteaPullRequestApi.setFilesViewed")((input) =>
      write({
        ...input,
        operation: "setFilesViewed",
        method: "PUT",
        path: `${basePath(input.repository)}/pulls/${input.number}/viewed-files`,
        body: {
          head_sha: input.headSha,
          files: Object.fromEntries(input.files.map(({ path, viewed }) => [path, viewed])),
        },
      }),
    ),
    setFileViewed: Effect.fn("GiteaPullRequestApi.setFileViewed")((input) =>
      write({
        ...input,
        operation: "setFileViewed",
        method: "PUT",
        path: `${basePath(input.repository)}/pulls/${input.number}/viewed-files`,
        body: { head_sha: input.headSha, files: { [input.path]: input.viewed } },
      }),
    ),
    updatePullRequest: Effect.fn("GiteaPullRequestApi.updatePullRequest")((input) =>
      write({
        operation: "updatePullRequest",
        host: input.host,
        repository: input.repository,
        method: "PATCH",
        path: `${basePath(input.repository)}/pulls/${input.number}`,
        body: {
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.body === undefined ? {} : { body: input.body }),
        },
      }),
    ),
    comment: Effect.fn("GiteaPullRequestApi.comment")((input) =>
      write({
        operation: "comment",
        host: input.host,
        repository: input.repository,
        method: "POST",
        path: `${basePath(input.repository)}/issues/${input.number}/comments`,
        body: { body: input.body },
      }),
    ),
    updateComment: Effect.fn("GiteaPullRequestApi.updateComment")((input) => {
      const id = editableCommentId(input.commentId);
      if (id === null) {
        return Effect.fail(
          new GiteaPullRequestApiError({
            operation: "updateComment",
            reason: "failed",
            detail: "Gitea cannot edit pull request review summaries through this API.",
          }),
        );
      }
      return write({
        operation: "updateComment",
        host: input.host,
        repository: input.repository,
        method: "PATCH",
        path: `${basePath(input.repository)}/issues/comments/${id}`,
        body: { body: input.body },
      });
    }),
    submitReview: Effect.fn("GiteaPullRequestApi.submitReview")((input) =>
      write({
        operation: "submitReview",
        host: input.host,
        repository: input.repository,
        method: "POST",
        path: `${basePath(input.repository)}/pulls/${input.number}/reviews`,
        body: {
          event:
            input.verdict === "approve"
              ? "APPROVED"
              : input.verdict === "request-changes"
                ? "REQUEST_CHANGES"
                : "COMMENT",
          // Gitea requires a summary for change requests even when inline comments are present.
          body:
            input.verdict === "request-changes" &&
            input.body.trim().length === 0 &&
            input.comments.length > 0
              ? "See inline comments."
              : input.body,
          comments: input.comments.map((comment) => ({
            body: comment.body,
            path: comment.path,
            ...(comment.position.kind === "deleted"
              ? { old_position: comment.position.oldLine }
              : { new_position: comment.position.newLine }),
          })),
        },
      }),
    ),
    listReviewerCandidates: Effect.fn("GiteaPullRequestApi.listReviewerCandidates")((input) =>
      Effect.all(
        {
          pr: getPullRequest(input),
          result: readUnknownSlice({
            operation: "listReviewerCandidates",
            ...input,
            path: query(`${basePath(input.repository)}/reviewers`, {
              page: 1,
              limit: PAGE_SIZE,
            }),
            limit: PAGE_SIZE,
          }),
          teamRows: Effect.gen(function* () {
            yield* validateHost(input.host);
            if (repositoryPath(unmounted(input.repository)) === null) {
              return yield* new GiteaPullRequestApiError({
                operation: "listTeamReviewerCandidates",
                reason: "failed",
                detail: "Gitea repositories must be written as owner/name.",
              });
            }
            const response = yield* gitea
              .request({
                operation: "listTeamReviewerCandidates",
                ...input,
                method: "GET",
                path: `${basePath(input.repository)}/teams`,
              })
              .pipe(Effect.mapError((error) => failure("listTeamReviewerCandidates", error)));
            const rows = yield* decode(
              "listTeamReviewerCandidates",
              Schema.NullOr(Schema.Array(Schema.Unknown)),
              response,
            );
            return rows ?? [];
          }).pipe(
            Effect.catchIf(
              (error: GiteaPullRequestApiError) =>
                isGiteaCliError(error.cause) && error.cause.status === 405,
              () => Effect.succeed<ReadonlyArray<unknown>>([]),
            ),
          ) as Effect.Effect<ReadonlyArray<unknown>, GiteaPullRequestApiError, never>,
        },
        { concurrency: 3 },
      ).pipe(
        Effect.map(({ pr, result, teamRows }) => {
          const requested = new Set(pr.reviewRequestLogins.map((login) => login.toLowerCase()));
          const requestedTeams = new Set(
            pr.reviewRequestTeamNames.map((name) => name.toLowerCase()),
          );
          return {
            candidates: [
              ...result.rows.flatMap((row) => {
                const raw = decodeUser(row);
                if (Option.isNone(raw)) return [];
                const mapped = actor(raw.value);
                if (
                  mapped === null ||
                  mapped.login.toLowerCase() === pr.author?.login.toLowerCase()
                )
                  return [];
                return [
                  {
                    ...mapped,
                    id: mapped.login,
                    kind: "user" as const,
                    isRequested: requested.has(mapped.login.toLowerCase()),
                  },
                ];
              }),
              ...teamRows.flatMap((row) => {
                const raw = decodeTeam(row);
                if (Option.isNone(raw)) return [];
                const name = raw.value.name?.trim();
                if (!name) return [];
                return [
                  {
                    id: name,
                    kind: "team" as const,
                    login: name,
                    name: raw.value.organization?.username?.trim() || null,
                    avatarUrl: null,
                    isRequested: requestedTeams.has(name.toLowerCase()),
                  },
                ];
              }),
            ],
            truncated: result.truncated,
          };
        }),
      ),
    ),
    setReviewerRequest: Effect.fn("GiteaPullRequestApi.setReviewerRequest")((input) =>
      write({
        operation: "setReviewerRequest",
        host: input.host,
        repository: input.repository,
        method: input.requested ? "POST" : "DELETE",
        path: `${basePath(input.repository)}/pulls/${input.number}/requested_reviewers`,
        body: {
          reviewers: input.reviewers
            .filter((reviewer) => reviewer.kind === "user")
            .map((reviewer) => reviewer.id),
          team_reviewers: input.reviewers
            .filter((reviewer) => reviewer.kind === "team")
            .map((reviewer) => reviewer.id),
        },
      }),
    ),
    listLabelCandidates: Effect.fn("GiteaPullRequestApi.listLabelCandidates")((input) =>
      Effect.all(
        [
          getPullRequest(input),
          readUnknownSlice({
            operation: "listLabelCandidates",
            ...input,
            path: query(`${basePath(input.repository)}/labels`, {
              page: 1,
              limit: PAGE_SIZE,
            }),
            limit: PAGE_SIZE,
          }),
        ],
        { concurrency: 2 },
      ).pipe(
        Effect.map(([pr, result]) => {
          const applied = new Set(pr.labels.map((label) => label.name.toLowerCase()));
          return {
            candidates: result.rows.flatMap((row) => {
              const raw = decodeLabel(row);
              const name = Option.isSome(raw) ? raw.value.name?.trim() : undefined;
              return Option.isSome(raw) && name
                ? [
                    {
                      name,
                      color: raw.value.color?.trim() || null,
                      description: raw.value.description ?? null,
                      isApplied: applied.has(name.toLowerCase()),
                    },
                  ]
                : [];
            }),
            truncated: result.truncated,
          };
        }),
      ),
    ),
    setLabels: Effect.fn("GiteaPullRequestApi.setLabels")((input) =>
      getPullRequest(input).pipe(
        Effect.flatMap((pr) => {
          const labels = new Set(pr.labels.map((label) => label.name));
          for (const label of input.labels) {
            if (input.applied) labels.add(label);
            else labels.delete(label);
          }
          return write({
            operation: "setLabels",
            host: input.host,
            repository: input.repository,
            method: "PUT",
            path: `${basePath(input.repository)}/issues/${input.number}/labels`,
            body: { labels: [...labels] },
          });
        }),
      ),
    ),
    replyToThread: Effect.fn("GiteaPullRequestApi.replyToThread")((input) =>
      write({
        operation: "replyToThread",
        host: input.host,
        repository: input.repository,
        method: "POST",
        path: `${basePath(input.repository)}/pulls/${input.number}/comments/${encodeURIComponent(input.threadId)}/replies`,
        body: { body: input.body },
      }),
    ),
    setThreadResolution: Effect.fn("GiteaPullRequestApi.setThreadResolution")((input) =>
      write({
        operation: "setThreadResolution",
        host: input.host,
        repository: input.repository,
        method: "POST",
        path: `${basePath(input.repository)}/pulls/comments/${encodeURIComponent(input.threadId)}/${input.resolved ? "resolve" : "unresolve"}`,
      }),
    ),
    setReaction: Effect.fn("GiteaPullRequestApi.setReaction")((input) => {
      const target = reactionTarget(input.subjectId);
      if (target === null) {
        return Effect.fail(
          new GiteaPullRequestApiError({
            operation: "setReaction",
            reason: "failed",
            detail: "Gitea cannot react to pull request review summaries through this API.",
          }),
        );
      }
      return Effect.gen(function* () {
        if (
          target.kind === "review" &&
          !(yield* getFeatures.pipe(
            Effect.orElseSucceed((): ReadonlyArray<string> => []),
          )).includes("pull-review-reactions")
        ) {
          return yield* new GiteaPullRequestApiError({
            operation: "setReaction",
            reason: "failed",
            detail: "Gitea cannot react to pull request review summaries through this API.",
          });
        }
        const path =
          target.kind === "pull-request"
            ? `${basePath(input.repository)}/issues/${input.number}/reactions`
            : target.kind === "review"
              ? `${basePath(input.repository)}/pulls/${input.number}/reviews/${target.id}/reactions`
              : `${basePath(input.repository)}/issues/comments/${target.id}/reactions`;
        return yield* write({
          operation: "setReaction",
          host: input.host,
          repository: input.repository,
          method: input.reacted ? "POST" : "DELETE",
          path,
          body: { content: nativeReactionContent(input.content) },
        });
      });
    }),
  });
});

export const layer = Layer.effect(GiteaPullRequestApi, make);
