# Manual InstaBox validation

This opt-in rehearsal builds and validates the current `main` commit without publishing artifacts or deploying. Public PR checks, Cloudflare Pages and Worker deployments, and scheduled workflows are unchanged. No persistent GitHub runner is registered in this public repository.

## Provision before enabling

1. On the existing InstaBox instance, create a dedicated unprivileged OS user for Atlas, separate from the Raksara runner and with no deployment credentials or sudo. Install Git, GNU coreutils, Bash, Node 22.12+ (major 22), npm and Playwright's Chromium OS dependencies. Make sure the VM can fetch GitHub, npm packages and Playwright browsers. Allow adequate free space for the repository, dependencies, browser and build.
2. Install `scripts/ci/instabox-build.sh` as a service-managed read-only launcher outside any checkout. Configure the authenticated HTTPS private-port dispatcher to run only this script as the Atlas user, with the submitted SHA as its only argument. Run one Atlas job at a time (browser tests use loopback port 4173), and clean up the entire process group on timeout/cancellation. The HTTP service and its secrets must run under a different account; the build user must not be able to read them or other projects' workspaces.
3. In this repository, create the `instabox-ci` environment, restrict deployments to branch `main` only, and require reviewer approval if available. Set per-repo environment secrets `INSTABOX_CI_URL` to the dedicated HTTPS private-port **base URL** and `INSTABOX_CI_TOKEN` to the matching private-port bearer/application token. Neither should be an account-level VM credential. Only after the service is provisioned, set repository variable `INSTABOX_CI_ENABLED=true`.

Before submitting a build, the workflow polls authenticated `GET /readyz` for up to three minutes. The dispatcher returns `200` with `{"ready":true}` without creating a build. It must be running the version of `scripts/ci/instabox-service.py` in this PR before enabling the workflow. A missing endpoint, invalid response, or auth failure stops the run before submission. For the cold rehearsal, confirm natural auto-pause before dispatch (do not manually pause the VM), then check the readiness time in the workflow log before the single build submission.

The workflow POSTs only `{"sha":"<40 lower-case hex>"}` to `/v1/builds`. The service returns HTTP 202 and `{"id":"<32 lower-case hex>"}`; status GETs at `/v1/builds/<id>` return a JSON object with `sha`, `status` (`queued`, `running`, `passed`, or `failed`) and `exit_code` (null before completion, 0 on success, non-zero on failure). Both requests carry `Authorization: Bearer` and `X-Instabox-CI-Token` headers. The server must enforce authentication for both methods and must not accept a repository URL, branch, command, or environment from a request. Keep full logs on the service side, not in public API responses.

## Rehearse and roll back

Run **Validate Atlas on InstaBox (no deploy)** on `main` after approval; confirm a passing run, that the build SHA matches main, and that no deployment ran. Separately repeat after InstaBox naturally auto-pauses to verify cold wake. A main SHA superseded before fetch is deliberately rejected; retry from the new main. Unset `INSTABOX_CI_ENABLED` to disable the rehearsal. Production migration and artifact handoff are out of scope.
