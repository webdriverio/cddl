## Release

| Package | Current | New |
|---|---|---|
{{packages}}

Started by @{{actor}} with `releaseType: {{releaseType}}`.

## Next steps
- [ ] Review the versions and the release notes below.
- [ ] If a `feat`, `fix` or breaking PR merges on `main` before this PR, run Prepare Release again: it updates this PR.
- [ ] Squash merge this PR when `unit (24.x)` passes.
- [ ] The merge starts NPM Publish. Open its newest run: [NPM Publish runs]({{publishUrl}}).
- [ ] On that run, click **Review deployments**, select `release`, then click **Approve and deploy**. Only a `project-publishers` member can approve. The run waits until someone approves.
- [ ] Wait for the jobs: the first package publishes first, then the others.
- [ ] Check npm, the tags {{tags}}, and the GitHub releases.

If a job fails, open the run and click **Re-run failed jobs**. Each step skips itself when it is already done.

## Release notes preview

{{notes}}
