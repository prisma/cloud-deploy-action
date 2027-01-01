# Deploy to Prisma Cloud

The official GitHub Action for deploying to [Prisma Cloud](https://www.prisma.io/). Push to your repository and the action installs dependencies, runs your build, and deploys the result from your own CI. The default branch deploys to production. Every other branch gets its own preview deployment, and deleting a branch tears its preview down.

Prisma also runs [Prisma Postgres](https://www.prisma.io/postgres) (managed Postgres) and [Prisma Compute](https://www.prisma.io/compute) (app hosting).

> The action's interface can change between minor versions.

## Quick start

For a repository connected through the Prisma Console, no credential setup is needed: the action authenticates with the OIDC token GitHub mints for the run and exchanges it for a short-lived Prisma workspace token. Give each job `id-token: write` permission and add the workflow:

```yaml
name: prisma-deploy

on:
  push:
  delete:

concurrency:
  group: prisma-deploy-${{ github.ref }}
  cancel-in-progress: false

permissions:
  contents: read
  id-token: write

jobs:
  deploy:
    if: github.event_name == 'push'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
      - uses: oven-sh/setup-bun@v2
      - uses: prisma/cloud-deploy-action@v1
        with:
          build-command: npm run build

  teardown:
    # NOTE: destroy currently fails against the current CLI — see Known limitations.
    # The delete event also fires for tags; only branch deletions map to a preview.
    if: github.event_name == 'delete' && github.event.ref_type == 'branch'
    runs-on: ubuntu-latest
    steps:
      # The deleted ref no longer exists, so checkout gives the default branch.
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
      - uses: oven-sh/setup-bun@v2
      - uses: prisma/cloud-deploy-action@v1
        with:
          mode: destroy
          environment: ${{ github.event.ref }}
```

Connecting a repository through the Prisma Console creates this setup for you with a pull request.

### Using a service token instead

Repositories that are not connected in the Console can deploy with an explicit credential. Create a service token in the Console, add it as an Actions secret named `PRISMA_SERVICE_TOKEN`, and pass it to the action step:

```yaml
      - uses: prisma/cloud-deploy-action@v1
        with:
          build-command: npm run build
        env:
          PRISMA_SERVICE_TOKEN: ${{ secrets.PRISMA_SERVICE_TOKEN }}
```

An explicit token always wins over the OIDC exchange.

## Deploying a repository with no Composer module

> This mode needs a `prisma` CLI release that deploys a repository with no `composer` section. No such release exists yet. Until one does, the CLI fails in this mode with an error about the missing `composer` section.

A repository with no Composer module deploys as one Service. The action calls this single-app mode. The workflow needs no inputs:

```yaml
      - uses: prisma/cloud-deploy-action@v1
```

A workflow that the Prisma Console writes names the Project, so that the deploy goes into the Project the repository is connected to:

```yaml
      - uses: prisma/cloud-deploy-action@v1
        with:
          name: my-shop
        env:
          PRISMA_REGION: eu-central-1
```

The action runs in this mode when the `module` input is empty, the working directory has no `module.ts`, and no `prisma.config.ts` holds a Composer app (see [An app written in `prisma.config.ts`](#an-app-written-in-prismaconfigts)). It then runs one phase, `prisma deploy`:

```sh
npx --yes prisma@latest deploy --name <name> --environment <environment>
```

The Prisma CLI does the rest. It works out how to build and start the Service, builds it, and hands the result to Composer. Composer deploys it as it deploys a Composer module.

- The action runs no install and no build of its own, and does not use the `install-command` and `build-command` inputs. A repository with a `prisma.config.ts` is the one exception, described below.
- The `prisma-version` input sets the CLI version. Set it to an exact version. Empty runs the newest release and logs a warning, because no lockfile pins the CLI in this mode.
- **A repository with a `prisma.config.ts` is installed first.** The CLI reads that file before it runs, and the file imports the repository's own packages. So the action runs the install command (`install-command`, else from the lockfile: npm, bun, pnpm or yarn), and the CLI then installs again as part of its build. A detected install runs in the nearest folder that has a lockfile, from the working directory up to the repository root, because the CLI also reads a config file above the working directory. The `install-command` input runs in the working directory. When the install gives the repository its own `prisma` at 8.0.0-rc.37 or later and `prisma-version` is empty, the action runs that CLI (`npx --no-install prisma deploy`), because a config file must be read by the CLI from the same install.
- A `prisma.config.ts` written for Prisma ORM 7 stops the deploy with `CLI.CONFIG_MISSING_MARKER`. The CLI refuses a config file that was not made with `definePrismaConfig`.
- A push to the default branch deploys to production, with no `--environment` argument.
- The Service deploys into the Project that has its name. The `name` input sets that name. Empty uses the `name` in `package.json`, else the folder name.
- The first deploy creates the Project when no Project has that name. It then needs a region in the `PRISMA_REGION` environment variable of the step.
- The `url` and `urls` outputs are read the same way as for a Composer module.

## How it works

This section describes a deploy with a Composer app, in a module file or in `prisma.config.ts`. When the repository has neither, the action runs a single phase instead, described in [Deploying a repository with no Composer module](#deploying-a-repository-with-no-composer-module): the action does not install, build, check Bun or look for the repository's own `prisma` CLI.

Each run has three phases: install, build, and deploy. Your workflow owns checkout and the toolchain. The action runs your install and build commands exactly as configured, and it never inspects your repository to decide how to build. A repository with no build script — one that runs its source directly — sets `build-command: none` to skip the build phase. The deploy phase hands your built app to the top-level `deploy` command of the unified [`prisma` CLI](https://www.npmjs.com/package/prisma) (`prisma deploy`, since `8.0.0-rc.8`; earlier versions used the removed `prisma composer` prefix and are not supported), running it under Bun. The action runs the repository's own `prisma` CLI, which the repository must carry as a devDependency: the CLI and the app must be on the same Composer version, and only the repository's lockfile can guarantee that. The action looks for it in the working directory and its parents up to the repository root, so a monorepo can install it at the root. A repository without it fails with an error that says so, unless it sets `prisma-version` (use an exact version: the npm `next` tag is not the newest release). A repository whose own `prisma` is older than 8 needs `prisma-version` too, as [Repositories on Prisma ORM 6 or 7](#repositories-on-prisma-orm-6-or-7) describes. Bun `1.3.10` or newer must be on the runner PATH — add `oven-sh/setup-bun@v2` before this action (it installs the latest by default). The generated Prisma deploy workflow includes that step automatically.

### An app written in `prisma.config.ts`

From `prisma` 8.0.0-rc.42 (Composer 0.42.0), a Composer app can live in `prisma.config.ts` with no module file:

```ts
export default definePrismaConfig({
  deploy: defineConfig({
    app: appRoot("shop", ({ provision }) => { /* … */ }),
    extensions: [prismaCloud(), nodeBuild()],
    state: prismaState(),
  }),
});
```

The action deploys such an app as it deploys a Composer module: install, build, then `prisma deploy`, under Bun. It passes no `--entry`, so the CLI reads the app from the config file.

The action chooses the mode this way:

1. The `module` input is set, or the working directory has `module.ts`: the action passes the module as `--entry`.
2. Otherwise, a config file in the chain the CLI reads has a `deploy` section, or a `composer` section (its former name): the action runs `prisma deploy` with no `--entry`.
3. Otherwise, the action runs in [single-app mode](#deploying-a-repository-with-no-composer-module). A config with only `orm`, `service` or other sections stays in this mode.

The action follows the CLI's chain of config files. The chain starts at the nearest `prisma.config.ts` in the working directory or a folder above it, up to the repository root. Each file's top-level `parent` key picks the next file: `parent: false` ends the chain, a string names the next file relative to that file's folder, and no `parent` continues the search in the folders above. The chain never leaves the repository. A file in the chain that cannot be read, and a `parent` that is not `false` or a string literal, stop the run with an error.

The action reads each file as text, because the dependencies are not installed yet. It recognises a key written as `deploy: …`, `composer: …` or `parent: …` at the top level of the exported config object: the object in `export default definePrismaConfig({…})` or `export default {…}`, else the `definePrismaConfig({…})` assigned to the name that `export default` names, else the first `definePrismaConfig({…})` in the file. A key with one of these names inside another section, or in another object of the file, does not count. Neither does a key in a comment or a string, a quoted key (`"deploy": …`), or the shorthand `{ deploy }`. A regex literal that contains a brace or a quote can hide a key. When the working directory is outside the repository, the action reads no `prisma.config.ts`. The first log line names the mode and the file.

The install runs where the lockfile is: in the working directory, or else in the nearest folder above it, up to the repository root. An `install-command` input runs in the working directory.

Deploy targets follow your branches:

- A push to the default branch deploys to production.
- A push to any other branch deploys to a preview environment named after the branch.
- Deleting a branch destroys its preview environment (`mode: destroy` — currently broken against the CLI, see Known limitations; Console-connected repositories get teardown from the platform's branch automation instead).

The credential resolves in order: an explicit `PRISMA_SERVICE_TOKEN` from the environment wins; otherwise the action requests the run's GitHub OIDC token and exchanges it with Prisma for a workspace token that expires after 30 minutes. When neither path yields a credential, or the exchange refuses the repository, the run prints a notice, sets its `outcome` output to `skipped-no-credential`, and exits successfully without deploying. Forks and unconnected repositories keep a green CI. A failure of the exchange itself, such as an outage, fails the run instead of skipping it.

## Repositories on Prisma ORM 6 or 7

An app can deploy while it still uses Prisma ORM 6 or 7 for its queries. Its installed `prisma` CLI has no `deploy` command, and its `prisma.config.ts`, if it has one, belongs to that older CLI. So the workflow names the `prisma` 8 CLI, and a separate config file for it when the repository has a `prisma.config.ts`:

```yaml
      - uses: prisma/cloud-deploy-action@v1
        with:
          prisma-version: 8.0.0-rc.35
          config: prisma.compute.config.ts
```

With a Composer module, `prisma-version` must be the `prisma` 8 release whose `@prisma/composer-cli` dependency matches the `@prisma/composer` version the app installs. The action logs that it found the older CLI and runs the named version through bunx instead. Without `prisma-version`, the run fails with an error that names the installed version. Without a Composer module, the action already runs the named version through npx, and the newest release when the input is empty.

`config` points the `prisma` 8 CLI at its own file, so `prisma.config.ts` stays as the older CLI expects it, or stays absent. Write the file with `definePrismaConfig` from `@prisma/cli-engine`, added as a devDependency: in such a repository `prisma/config` resolves to the older package, which has no `definePrismaConfig`. A repository without a Composer module can export `definePrismaConfig({})`.

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `build-command` | `npm run build` | Your build command, run verbatim. It runs in both modes, because destroy evaluates the built app to know what to remove. The exact value `none` skips the build phase in both modes, for repositories with no build script; an empty value keeps the default. |
| `install-command` | auto | Detected from the lockfile: `npm ci` for `package-lock.json`, `bun install --frozen-lockfile` for a bun lockfile. Set this to override. pnpm and yarn are not supported yet. |
| `module` | `module.ts` when it exists | Path to your app's Composer module. On `prisma` 8.0.0-rc.28 and later the action passes it as `--entry`, which overrides the `entry` or `app` in `prisma.config.ts`. When the input is empty and the working directory has no `module.ts`, an [app written in `prisma.config.ts`](#an-app-written-in-prismaconfigts) deploys with no `--entry`, and a repository with no app deploys in [single-app mode](#deploying-a-repository-with-no-composer-module). |
| `name` | empty | [Single-app mode](#deploying-a-repository-with-no-composer-module) only. The name to deploy under, which is also the name of the Project. Empty uses the `name` in `package.json`, else the folder name. With a Composer module the input is not used and the action logs a warning, because the module states its own name. |
| `mode` | `deploy` | `deploy` or `destroy`. |
| `environment` | derived | Empty derives the environment from the branch: the default branch deploys to production, any other branch name becomes the environment. `destroy` requires a resolved environment. On `prisma` 8.0.0-rc.30 and later the action passes it as `--environment`; earlier versions get `--stage`. |
| `stage` | empty | The older name for `environment`, kept so existing workflows keep working. Setting both to different values fails the run. |
| `prisma-version` | empty | Runs this `prisma` version via bunx when the repository has no `prisma` devDependency, or when the one it has is older than `prisma` 8 and so has no `deploy` command (see [Repositories on Prisma ORM 6 or 7](#repositories-on-prisma-orm-6-or-7)). Empty refuses to deploy such a repository. Repositories that carry `prisma` 8 as a devDependency always deploy with their own installed version. Single-app mode always runs this version through npx, and the newest release when the input is empty. |
| `config` | empty | Path of the config file the `prisma` CLI reads, relative to the working directory. The action passes it as `--config`, in both modes. Empty lets the CLI discover `prisma.config.ts`. |
| `working-directory` | `.` | Where install, build, and deploy run. |
| `api-url` | `https://api.prisma.io` | Prisma API base URL for the OIDC credential exchange. |

## Outputs

| Output | Values |
| --- | --- |
| `outcome` | `succeeded`, `failed`, or `skipped-no-credential` |
| `build-id` | The build id assigned by the Prisma API when reporting is active. Holds a stable placeholder value when the run has no credential, so downstream steps always receive a value. |
| `url` | After a deploy, the public URL of the app's root service (the service declared in the root module, e.g. `app`). Empty when the deploy exposed no service. |
| `urls` | After a deploy, a JSON object mapping every deployed service's Composer address to its public URL, e.g. `{"app":"https://….prisma.build","login.service":"https://…"}`. `{}` on every other outcome (skipped, failed, destroy). |
| `report-path` | The path of the JSON run report the deploy wrote during this run, on success and on failure. Not set when the deploy wrote no report. |

To get a "View deployment" button on pull requests, point the job's environment at the `url` output:

```yaml
  deploy:
    environment:
      name: ${{ github.ref_name == github.event.repository.default_branch && 'production' || format('preview/{0}', github.ref_name) }}
      url: ${{ steps.deploy.outputs.url }}
    steps:
      # …
      - id: deploy
        uses: prisma/cloud-deploy-action@v1
```

Other services are reachable with `fromJSON(steps.deploy.outputs.urls)['login.service']`.

## Job summary

Every run writes a job summary: the outcome, the commit, the ref, and the build id. After a deploy it lists each service with its URL, the databases by id, and the optional inputs each service left unset. After a failure it shows the cause. Writing the summary never changes the run's outcome.

The summary comes from the run report the Prisma CLI writes to `PRISMA_COMPOSER_REPORT_FILE`. The action sets that variable to a file under `$RUNNER_TEMP` unless your workflow already sets it, and exposes the path as the `report-path` output for later steps. Without a report, the summary still shows the outcome and any service URLs from the CLI's structured deploy result.

## Build status reporting

The action reports build progress and outcomes to the Prisma API so your deploys show up in the Prisma Console. Reporting is active when the run has a credential (service token or OIDC exchange). When no credential is available, no reports are sent.

Progress phases map to two server-side labels: `build` and `deploy`. The install and build commands both fall under `build`; the Composer deploy or destroy step falls under `deploy`. Build states are `running` (stamped when the first phase starts), `succeeded`, `failed`, or `cancelled` (sent by the post step when the runner is interrupted mid-flight).

On a successful deploy, the action also reports the deployed preview URL (`deployedUrl`) so the Console can link the live preview from the build. It is the `url` output: the root service's address, read from the structured `deploy` result the Prisma CLI prints to stdout. A CLI that prints no result line falls back to the first `.prisma.build` address in its output. Reporting the URL is best-effort like every other report: a missing address or a failed report call leaves the deploy successful.

A run that fails before install, such as Bun missing or too old, an install command that cannot be detected, or an invalid `mode` or `environment`, still reports its cause when the run has a credential. The build the platform queued for the run is marked `failed` with a failing step (`config` or `install`) and the error text, so the Console shows why instead of "workflow run finished without reporting to the platform". Like every report, this is best-effort and never changes the run's outcome.

On a failed deploy or destroy, the Prisma CLI reports its own failure to the same build (the action hands it the build via `PRISMA_BUILD_ID`), with the exact failing step and cause. The action and the post step defer to that report: they only send their generic messages when the build has no failure details yet.

When a run has no credential, no `[report-stub]` log lines appear; the run is silent on reporting.

## Requirements

Bun `1.3.10` or newer must be on the runner PATH. Add `oven-sh/setup-bun@v2` before this action step; it installs the latest Bun unless a pin (package.json's `packageManager`, a `.bun-version` file, or the step's `bun-version` input) says otherwise. Bun `1.3.9` and older omit Content-Length on the deploy's artifact upload, failing it with HTTP 411, so the action refuses to run on them with an error naming that bug. The generated Prisma deploy workflow adds the setup step for every project.

Single-app mode does not check for Bun. It needs Node.js with npx on the runner.

## Known limitations

- `mode: destroy` refuses a repository with no Composer module. Delete the branch or the Service in the Prisma Console.
- In single-app mode, the action reports the whole run as the deploy phase, because install and build run inside `prisma deploy`.
- `mode: destroy` does not work against the current CLI: `prisma` up to at least `8.0.0-rc.33` has no `destroy` command, so the destroy invocation fails. Composer removes one environment through the `destroy` operation of `@prisma/composer/control` instead. The action keeps the mode and its invocation shape while the CLI's teardown story is settled. In practice, repositories connected through the Prisma Console get preview teardown from the platform's branch automation when a branch is deleted, without running this action.
- Install detection covers npm and bun lockfiles. Repositories using pnpm or yarn need an explicit `install-command`, and deploys are not tested against them yet.
- Workflow runs triggered from forks receive no OIDC token from GitHub, so they skip deploying unless a `PRISMA_SERVICE_TOKEN` secret is provided.

## Log in to Prisma Postgres

`prisma/cloud-deploy-action/postgres-login` is a separate, smaller action. It gives a job a connection string in its `database-url` output, so you can run migrations or scripts without saving a database password in GitHub. It logs in with the job's GitHub OIDC token. It does not deploy anything.

Turn on **GitHub Actions database login** in your project's settings in the Prisma Console, then add the step right before the one that connects. This example runs Prisma ORM 8 migrations:

```yaml
permissions:
  contents: read
  id-token: write

# ...
      - uses: prisma/cloud-deploy-action/postgres-login@v1
        id: login
      - run: npx prisma db migrate --db "$DATABASE_URL"
        env:
          DATABASE_URL: ${{ steps.login.outputs.database-url }}
```

The connection string is not added to the environment of other steps. Every step in the job can still log in by itself, because `id-token: write` applies to the whole job, so use only steps you trust in it. The job logs in to the database on the project branch with the same name as its Git branch. Only `push` and `schedule` runs can log in. The login is valid for 5 minutes, and connections that are already open keep working.

## Troubleshooting

- Connecting a repository in the Prisma Console runs a setup job that opens a pull request adding the Quick-start workflow above. If that job fails (its install step resolves dependencies from scratch, so it can fail on peer-dependency conflicts a committed lockfile would avoid), no pull request appears and nothing in the Console points back here. Add the Quick-start workflow by hand instead; the OIDC exchange works as soon as the repository is connected, whether or not the setup job succeeded.
- The Console showing "Waiting for GitHub to start the first deployment" means no workflow run has deployed yet. Pushing to the default branch only helps once a workflow with this action exists on that branch; without one, the state never advances.

## Security

The OIDC exchange keeps long-lived credentials out of your repository. GitHub mints a signed token for the specific run, Prisma verifies it against GitHub's keys with a pinned `prisma-cloud` audience, matches the repository by its numeric id against the workspace's connection, and answers with a token that expires after 30 minutes. The minted token is masked in logs.

Branch names reach the action as environment variables and are passed to the `prisma` CLI as single arguments without a shell, so branch names cannot inject commands. Your install and build commands are your own configuration and run through a shell exactly as written.

## Development

Plain Node with zero dependencies and no build step. Inputs arrive as `INPUT_*` environment variables; outputs and state go to `$GITHUB_OUTPUT` and `$GITHUB_STATE`.

CI tests the action in three ways. Unit tests cover the scripts. A matrix runs the exact arguments the action passes against real `prisma` CLIs, including the npm `latest` tag. An end-to-end job runs the action itself (`uses: ./`) on the small app in `e2e/app`: it deploys to a new preview environment, checks the outputs and that the service answers, then destroys the environment. It runs once with the app's pinned versions and once moved to `prisma@latest`. The end-to-end job needs the `PRISMA_SERVICE_TOKEN` and `PRISMA_WORKSPACE_ID` secrets. A sweep step destroys `e2e-*` environments whose run has finished, which are ones an earlier run could not destroy. It fails only when such an environment is more than a day old. To remove one by hand, run `ENVIRONMENT=<name> bun scripts/destroy.ts` in `e2e/app` with `PRISMA_SERVICE_TOKEN` and `PRISMA_WORKSPACE_ID` set. The end-to-end job covers the `bun install` path with the app's own `prisma` devDependency. It does not cover `npm ci` or the `prisma-version` input. A second end-to-end job runs the action on two apps with no Composer module: `e2e/single-app`, with `prisma@latest`, and `e2e/single-app-config`, which has a `prisma.config.ts` and its own `prisma` in its lockfile. The action cannot destroy such a deploy, so each job deploys into a Project of its own, named `cloud-deploy-action-e2e-single-<run id>-<attempt>-<matrix entry>`, and deletes the Project afterwards. A pull request run deploys to an environment named after its branch, and a run on `main` deploys to production. The job also deletes such Projects whose run has finished, and fails only when one is more than a day old. To remove one by hand, run `prisma project delete <project id> --confirm <project id>`. CI also runs every 6 hours. A failed or cancelled job on `main`, on a scheduled run, on a manual run or on a `prisma-released` dispatch posts to Slack through the `SLACK_WEBHOOK_URL` secret.

Publishing a `v1.x.y` release, or promoting a prerelease to one, moves the `v1` tag to the newest published `v1.x.y` release (`.github/workflows/major-tag.yml`). Publishing a prerelease never moves it. To move it by hand, run that workflow.

## License

[Apache-2.0](LICENSE)
