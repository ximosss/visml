# Inactive upstream workflow archive

All 15 inherited gradio-app/trackio workflows are preserved byte-for-byte here,
with `.disabled` appended to their original filenames. GitHub Actions only
loads `.yml`/`.yaml` workflows directly in `.github/workflows/`; these files
are neither discovered nor callable workflows. This also disables privileged
`workflow_run` consumers, not just their PR producers.

Only `../visml-ci.yml` is active for VisML. It runs credential-free CPU checks
on pushes and pull requests targeting `main`, via the fixed Makefile targets.
Its backend and web jobs together cover the installed-environment checks of
`make ci`, without installing both toolchains in each job. Dependency selection,
frozen installation and test/lint scope belong to the Makefile, not this YAML.

## Archived inventory

| Original filename | Disabled behavior |
| --- | --- |
| `build_documentation.yml` | Upstream HF documentation publishing |
| `build_pr_documentation.yml` | Upstream PR documentation build |
| `upload_pr_documentation.yml` | Privileged workflow-run HF upload/comments |
| `cleanup-e2e-spaces.yml` | PR-target HF Space/bucket deletion |
| `trigger-e2e-spaces.yml` | PR metadata artifact producer |
| `e2e-spaces.yml` | Privileged workflow-run HF tests/status writes |
| `comment-queue.yml` | Reusable external-token PR comments |
| `trigger-changeset.yml` | Changeset event producer |
| `generate-changeset.yml` | Privileged workflow-run changesets/comments/statuses |
| `pr-wheel-preview-build.yml` | Legacy Python 3.10 wheel preview producer |
| `pr-wheel-preview-deploy.yml` | Privileged workflow-run HF uploads/comments |
| `publish.yml` | Automatic main-push versioning, tagging and PyPI publishing |
| `format.yml` | Legacy Python 3.10 broad upstream lint/old frontend |
| `test.yml` | Legacy Python 3.10/HF runners/broad tests |
| `test-gpu.yml` | HF GPU runner tests |

## Release policy

There is intentionally no active release workflow, automatic publish, cloud
job, or external-token PR comment integration. Do not simply restore these
files or their reusable workflow paths. Any future release requires explicit
manual configuration and review: a new `workflow_dispatch`-only workflow,
fork-owned destinations, narrowly scoped permissions, protected environments
and deliberately provisioned credentials/OIDC trust. No secrets are needed
for VisML CI, including fork pull requests.

The archived files retain upstream references and secret names for audit only;
none are configuration instructions for this fork. Their original versions
also remain accessible in Git history.
