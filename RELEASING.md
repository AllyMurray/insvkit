# Releasing InsvKit

Use a patch for compatible fixes and a minor for features or API changes. Explain breaking changes in the changelog. The release and packaging checks allow only plain `0.x.y` versions. Moving to 1.0 requires a deliberate change to the policy and tests.

## Prepare a version

1. Run `bun run changeset` with your change. Select patch or minor for `insvkit`. Commit the Markdown file with the code. Keep personal paths, media and private metadata out of the description.
2. On main, the [Release workflow](https://github.com/AllyMurray/insvkit/actions/workflows/release.yml) tests the proposed version and pushes a release branch. Open the pull request from the link in the run summary. Review the version, changelog and CI before merging.
3. Merging the version bump with all changesets consumed triggers staging. The workflow tests the source, compiled library and installed tarball. It waits for the Node 22, Node 24 and documentation jobs in [CI](https://github.com/AllyMurray/insvkit/actions/workflows/ci.yml) to pass on that exact main commit. It saves the tested archive for 90 days and submits it using `npm stage publish` with provenance. The staging job cannot create GitHub releases.

## Documentation and dependency checks

Build the library with `bun run build` before checking the examples. The Astro Starlight site has its own lockfile. From the repository root, run

```sh
(cd docs-site && bun install --frozen-lockfile)
bun run docs:test
bun run docs:build
bun run docs:preview
```

Use `bun run docs:dev` for live editing. Open the printed URL under `/insvkit/`. Edit pages in `docs-site/src/content/docs/` and navigation in `docs-site/astro.config.mjs`. The production build includes the search index. Keep examples self-contained so CI can typecheck them against the compiled library.

Run `bun run test:package` to build, install and test the tarball. This checks the installed JavaScript against budgets of 100 KiB raw and 28 KiB gzipped.

Pull requests build the Starlight site, typecheck its examples and compare both lockfiles with the base commit for new or worsened advisories. The dependency graph workflow generates SPDX inventories for both projects and submits them only from main. Full audits run daily, on main and before releases and Pages deployments.

Changes to `docs-site/` or the Pages workflow deploy after successful CI and release checks on main. Documentation alone needs no changeset. Preparing a release branch uses the triggering main commit for Pages. A staged version refreshes Pages after npm verification and GitHub release creation. Rerunning finalization uses current main for Pages to avoid rolling back later documentation. To rebuild the site independently, run [Deploy Docs](https://github.com/AllyMurray/insvkit/actions/workflows/deploy-docs.yml) on main.

## Approve on npm

For a batch, include `[stage-only]` in each version bump merge commit message. The initial run ends after staging so another version can be queued. The default release flow is unchanged without this marker.

Approve staged versions in ascending order. To finalize each GitHub release automatically, rerun that version's original workflow **after** the version is public as `latest` and before approving the next one. The staging step checks the public digest and skips uploading an already published version. On reruns the finalize job checks the public download and creates the matching tag and release. Never rerun the upload while approval is pending.

Open **Staged Packages** on [npm](https://www.npmjs.com/). Check the package name, version, source and files. The staging job summary includes the SHA-512 integrity of the tested archive. To check a downloaded archive, compare the value after `sha512-` with the output of this command.

```sh
openssl dgst -sha512 -binary package.tgz | openssl base64 -A
```

Approve the intended release with two-factor authentication. Reject the upload if it differs from the tested package. Approval makes the package public. The workflow cannot approve it.

The separate `finalize` job polls npm for about ten minutes. It checks the public version, the `latest` tag and the downloaded tarball against the tested digest. Only then does it create the GitHub tag and release for the original commit.

## Recovery

- To replace a rejected candidate, confirm that npm has removed the pending version and that it was never published. Keep the version unchanged, fix the code, update the changelog and run the tests. Include `[restage insvkit@0.9.0]` on a line of its own in the commit pushed to main, substituting the exact version. Include `[stage-only]` on a separate line to stop at npm approval. Use the new run for subsequent verification.
- If approval or npm processing takes longer, open the original run and rerun **only the failed finalize job** after the package is public. This repeats the checks without another upload.
- If staging itself failed, check Staged Packages before retrying. If the upload is already pending, avoid staging it twice. Never reuse a published version for different bytes.
- An ordinary push with no changeset, version bump or restaging marker skips npm staging. A manual Release run compares the archive built from main with the public npm version without uploading anything or creating tags. Changes to packaged files since publication, including the README, will cause that comparison to fail.

## Trusted publisher settings

Use the GitHub Actions connection for `AllyMurray/insvkit` and workflow filename `release.yml`. Leave the environment empty and both **Allow npm publish** and **Allow npm dist-tag** unchecked. The staging job uses OIDC for npm. Pages uses its own deployment job and environment. No npm secret is needed.

Complete the first trusted release within two days of setting up a new connection. See [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) and [staged publishing](https://docs.npmjs.com/staged-publishing/).
