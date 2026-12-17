# Releasing InsvKit

The library is in initial development. Use a patch for compatible fixes and a minor for new features or changes to the API. Explain any breaking changes in the release notes. Moving to 1.0 requires a deliberate change to the policy in `scripts/release.mjs` and its tests.

## Normal releases

1. Run `bun run changeset` alongside a change. Select patch or minor for `insvkit`. Commit the generated Markdown file with the code. Keep personal paths, media and private metadata out of the description.
2. On main, the [Release workflow](https://github.com/AllyMurray/insvkit/actions/workflows/release.yml) tests the proposed version and pushes a release branch. Open the pull request using the link in the run summary. Check the version, changelog and CI before merging.
3. Merging the version bump with all changesets consumed triggers publishing. The workflow tests the source, compiled library and packed archive, then uses npm trusted publishing to publish the same archive as `latest` with provenance. It waits for the public tag and download, then checks the registry and downloaded archive against the original SHA-512 before creating the GitHub release and tag.

An ordinary push with no changeset and no version bump only runs checks. To retry a failed publish, re-run failed jobs in the original run so they use the saved archive. The manual workflow input must match the exact current version on main. Existing npm versions are accepted only when their integrity matches the tested archive. Never reuse a published version for different bytes.

## First publication and npm trust

The first build on main produces the `insvkit-candidate` artifact without publishing. Download the artifact from the checked commit. Verify the contents of `package.tgz`, then use an authenticated npm CLI for the initial release.

```sh
npm publish ./package.tgz --dry-run --access public --tag latest
npm publish ./package.tgz --access public --tag latest
npm view insvkit@latest version dist.integrity
```

Compare the integrity with `sha512-` followed by the output of `openssl dgst -sha512 -binary package.tgz | openssl base64 -A`. Tag the checked commit as `insvkit@0.1.0` and create the corresponding GitHub release after verifying the registry.

Once the package exists, configure [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) when the next release is ready. The first successful trusted publish must occur within two days of setup. Use the package settings or an authenticated recent npm CLI.

```sh
npm trust github insvkit --repo AllyMurray/insvkit --file release.yml --allow-publish
```

This workflow uses GitHub Actions OIDC on a GitHub-hosted runner. It needs no stored npm token or GitHub environment.
