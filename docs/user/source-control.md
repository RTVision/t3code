# Git, diffs and pull requests

## Connect an account

Install Git and sign in on the machine running your agents. Enable the host in **Settings → Source control & issues** and choose **Rescan**. Git clone, fetch and push need their own SSH or HTTPS credentials.

| Host                      | Setup                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **GitHub**                | 1) Save a token in **Settings → Source control & issues → GitHub**, 2) set `GH_TOKEN` (`GH_ENTERPRISE_TOKEN` + `GH_HOST` for Enterprise), or 3) sign in with [GitHub CLI](https://cli.github.com/) 2.81.0+ (`gh auth login`; use `--hostname` for Enterprise). Pick accounts or disable hosts in Settings when multiple `gh` logins exist.                                                                                                                 |
| **GitLab**                | Install [GitLab CLI](https://gitlab.com/gitlab-org/cli) and run `glab auth login`. Images and videos uploaded to a private project's merge requests load through this login on GitLab 17.4+; older versions show them as unavailable.                                                                                                                                                                                                                      |
| **Forgejo / Gitea**       | Install [`fj`](https://codeberg.org/forgejo-contrib/forgejo-cli) (`fj --host https://your-server auth add-token`) or [`gt`](https://gitea.com/gitea/cli) 2.0+ (`gt auth login --host https://your-server`; it replaces the archived `tea`, so sign in again). RTVision’s additional Gitea review integration uses separate setup below. Prefers `fj`, falls back to `gt` (use `gt` for subpath-hosted servers). Use full URLs when multiple servers exist. |
| **Bitbucket Cloud**       | Save a repo/project/workspace **Access token** or **Atlassian email + API token** (see [Bitbucket tokens](#bitbucket-tokens) for what access each token needs) in **Settings → Source control & issues → Bitbucket Cloud**, or set `T3CODE_BITBUCKET_ACCESS_TOKEN` / `T3CODE_BITBUCKET_EMAIL` + `T3CODE_BITBUCKET_API_TOKEN` in the server env (or [`service.env`](./background-service.md#configure-the-service-environment)).                            |
| **Bitbucket Data Center** | Save your **Server URL** and an **HTTP access token** in **Settings → Source control & issues → Bitbucket Data Center** (see [Bitbucket Data Center](#bitbucket-data-center)).                                                                                                                                                                                                                                                                             |
| **Azure DevOps**          | Install [Azure CLI](https://learn.microsoft.com/en-us/cli/azure/), run `az extension add --name azure-devops`, then `az login`.                                                                                                                                                                                                                                                                                                                            |
| **GitCafe**               | Save a token in Settings, set `CAFE_TOKEN` (+ `CAFE_HOST`), or install `@gitcafe/cli` and run `cafe auth login --host https://git.cafe/api`. Line comments are not yet supported; stack merges/updates are native.                                                                                                                                                                                                                                         |
| **Cursor Origin**         | Install [Origin CLI](https://cursor.com/docs/origin/cli) and run `origin auth login` (`origin auth setup-git` if push prompts for credentials). Uses private HTTPS repos; GitHub-mirrored PRs stay on GitHub.                                                                                                                                                                                                                                              |
| **TanStack Source**       | Save a token in Settings, set `SRC_TOKEN`, or run `src auth login --web`. Supports live CI logs, private PRs on public repos, and issues.                                                                                                                                                                                                                                                                                                                  |

### Several GitHub accounts

Update all clients first. On web or desktop select a `gh` account per owner in **Source control & issues → GitHub** or per repository in project **Source control**. Saved tokens and `GH_TOKEN` override these choices. Otherwise T3 tries repository, owner, host, then active `gh` login.

Restart agent sessions after switching and verify the account before writing. Explicit provider credentials, external OpenCode, Grok Build, Copilot and Enterprise Server can use different logins. See [Copilot](./providers-copilot.md).

### Bitbucket tokens

In **Source control & issues → Bitbucket Cloud**, prefer a repository, project or workspace access token. Grant repository and PR read/write, pipeline read for logs or write for reruns. Publishing requires a workspace token with `repository:admin`.

For account-wide access, clear **Access token** first and use your Atlassian email and **Create an API token**. Review the preselected permissions and expiry. Server equivalents are `T3CODE_BITBUCKET_ACCESS_TOKEN` or `T3CODE_BITBUCKET_EMAIL` and `T3CODE_BITBUCKET_API_TOKEN`.

### Bitbucket Data Center

For version 8+, save the server's web URL including any subpath and a repository-write token from **Manage account → HTTP access tokens**. Use `PROJECT/repository` or `~user/repository`. Creating repositories needs project admin access.

### RTVision Gitea review features

Install [tea 0.16 or later](https://gitea.com/gitea/tea/releases) on the machine running
T3 Code. Run `tea login add` as the same OS user that runs the T3 daemon, enter your Gitea
web address and personal access token, then select that login with
`tea login default <login-name>`. The daemon must find this version of `tea` on its `PATH` and use the same home/config
directory where the login was saved. Tea stores personal access tokens in its local config file.

Existing installations can reuse their `T3CODE_GITEA_TOKEN` when creating the tea login.
T3 no longer reads that environment variable; tea stores and supplies the credentials.
The token needs user read access for account discovery, repository access for pull requests,
and issue access for comments and labels. Grant write access to repositories and issues
for review and lifecycle actions.

Optionally keep the Gitea web root in the daemon environment to select a server explicitly.
It must match the tea login URL, including any reverse proxy subpath:

```bash
export T3CODE_GITEA_BASE_URL="https://gitea.example.com"
```

Without an explicit web root, T3 uses the default tea login, or the only saved login.
Restart the server after changing its configuration, then choose
**Settings → Source Control → Rescan**.

RTVision's additional review features use one Gitea server per T3 environment. HTTPS remotes
must use that web root. SSH remotes can use the same hostname, tea's saved SSH hostname,
or an explicitly configured alias:

```bash
export T3CODE_GITEA_SSH_HOSTS="git.example.com,work-forge"
```

Use SSH aliases as `git@work-forge:owner/repository.git` or
`ssh://git@work-forge/owner/repository.git`. Git authentication remains separate:
SSH remotes need the daemon's SSH key or agent; HTTPS remotes need a Git credential helper.
Tea can register its helper with `tea login helper setup`.

Gitea drafts use a title prefix. If your server uses custom work-in-progress prefixes, configure
`T3CODE_GITEA_DRAFT_PREFIXES` with the same comma-separated values and restart T3. T3 verifies
that draft/ready changes take effect. Auto-merge uses Gitea's own scheduler and can merge immediately
when the request already satisfies its requirements.

## Show Git actions

On web and desktop enable **Settings → Appearance → Thread details → Git actions**. Canceling a push leaves completed commits and any accepted push in place.

## Start, clone, or publish a project

Choose **Add Project** to select a host or paste a Git URL. **New project** initializes a repository under `~/.t3/projects`. For a local repo without a remote, **Git actions → Publish Repository** adds `origin` and pushes your commits.

## Review turn changes

On web or desktop open **Diff** in the right panel. In the source picker choose **Latest turn** or **Turn** and a number. Select lines and leave comments, then send the collected feedback from the composer. These comments go to the agent.

- **Uncommitted** shows working changes. **Changes** compares against the base branch. **Commits** lists up to 100 recent local commits. Use the repository picker for [multi-repo projects](./multi-repo-projects.md).
- Search loaded files with `Cmd/Ctrl+F`. Change layout, colors or whitespace handling in **Settings → Diffs & pull requests**.
- Open workspace files from the diff or chat. Edits save automatically and require `filesystem:write` remotely. Outside files are read-only. Use **Open in panel** to keep a file beside chat.

## Create, review, and merge pull requests

Use **Git actions** to commit, push and open a PR. In **Pull requests**, draft comments stay local until submitted. **Load new commits** before submitting or merging if the branch changed. On mobile choose **Work on PR** to start a worktree on that branch.

- Enable **Settings → Source control & issues → Review guides**, then **Guide → Write guide** for a Claude or Codex walkthrough. Use **Rewrite guide** after pushes.
- To route PRs through another machine signed into the same account, enable **Settings → Environments → Pull request sharing** (**Pull request routing** on mobile) on both. Grant **Read and act** only to machines you control.

## Linked pull requests and watching

Manage PRs in **Linked items**. Ask the parent agent to watch a PR or toggle the eye in thread details. Required checks passing, failures, approval requests, reviews, comments, conflicts and merge or closure can wake the agent. Toggle off to stop watching without stopping the thread.

Watching also ends on merge, close, Stop, settlement, archive, ten consecutive comment-only wakes or eight consecutive read failures. Unsupported hosts can save links without tracking status.

## GitHub stacks

**Merge stack** includes every open layer below the selected PR. **Rebase stack** rewrites remote branches bottom-up and can restart checks. It leaves your checkout alone.

## Issues

Choose **Open issues** in the command palette and **Link to this thread** to track one. Remote writes require `source-control:write`. In **Settings → Source control & issues** connect:

- **Linear** with an API key and project teams. New issues default to the first team. Full URLs can reach other issues your account can access.
- **Jira Cloud** with site, email and [API token](https://id.atlassian.com/manage-profile/security/api-tokens), then bind projects. Service Management comments default to **Internal note**. Choose **Reply to customer** for a public reply.

Gitea supports PR tracking, comments, reviews, diffs, reviewer and label updates, merge methods,
branch updates, close/reopen, draft/ready changes, auto-merge controls, comment editing, and
reactions. Workflow approval and revert PRs are available when your Gitea server advertises
support for them.

In a pull request's checks, expand **CI runs** to see GitHub Actions or Gitea Actions runs and
jobs for the current revision. You can open their details or rerun a completed run, its failed
jobs, or a selected job when your account has write access. A job rerun may also run dependent
jobs. Use **Refresh CI** to see subsequent progress. On mobile, open the thread's Git sheet and
expand **CI runs and checks**.

## Troubleshooting

- **Background fetch or start from origin cannot authenticate, but `git fetch` works**: These fetches never prompt, so T3 Code clears `GIT_ASKPASS` for them. For a noninteractive helper, set both `GIT_ASKPASS` to the helper path and `T3CODE_GIT_PRESERVE_ASKPASS=1` on the host, then restart. This preserves only Git’s helper. SSH prompts and interactive Git Credential Manager dialogs stay disabled, including on Windows. See [service.env](./background-service.md#configure-the-service-environment).
- **Fork PR badge missing**: Set upstream with `git branch --set-upstream-to=<remote>/<branch>`.
