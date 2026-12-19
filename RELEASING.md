# Releasing

For the maintainers. A release is a version tag: pushing it runs `.github/workflows/release.yml`, which repeats every check,
publishes the package to npm with provenance, creates the GitHub release, and publishes the Official MCP Registry entry via GitHub Actions OIDC.

## One-time setup

1. **GitHub**: the repository `mediawisp/silence-remover-mcp`, public. Set its website to `https://mediawisp.com/`, add the topics
   (`mcp`, `mcp-server`, `model-context-protocol`, `silero-vad`, `audio-processing`, `silence-remover`, `agent-skills`), and turn
   on private vulnerability reporting (Settings → Code security), which `SECURITY.md` points to.
2. **npm**: a user that can publish to the `@mediawisp` scope, and an automation token saved as the repository secret `NPM_TOKEN`
   (Settings → Secrets and variables → Actions). After the first release you can switch to npm trusted publishing instead (package
   settings on npmjs.com → Trusted publisher → this repository and `release.yml`) and empty the secret.
3. **MCP Registry**: no secret or token is required. `.github/workflows/release.yml` authenticates as this repository with GitHub
   Actions OIDC (`id-token: write`, `mcp-publisher login github-oidc`), which proves membership in the `mediawisp` organization
   for `io.github.mediawisp/silence-remover-mcp`. (The interactive `mcp-publisher login github` flow does not cover GitHub
   organization namespaces.)

## Each release

1. Pick the version and set it everywhere. `package.json` and `package-lock.json` change with
   `npm version <x.y.z> --no-git-tag-version`; then set both `"version"` fields in `server.json` to the same number.
2. In `CHANGELOG.md`, turn the entry into `## [<x.y.z>] - <YYYY-MM-DD>` (today's date).
3. Run everything locally:

   ```bash
   npm ci
   npm run check          # lint, types, formatting, unit tests
   npm run test:e2e       # builds, installs the packed tarball into a clean folder, drives it, checks the license notices
   node scripts/release.mjs check v<x.y.z>
   ```

   If a dependency changed, `npm run notices` refreshes `THIRD-PARTY-NOTICES.md`. If speed or memory could have changed,
   `node scripts/bench-cli.mjs --say --write` refreshes the table in `docs/performance.md` (macOS, needs ffmpeg, about 15 minutes
   on a quiet machine); put the numbers in the README too.

4. Commit, tag and push:

   ```bash
   git commit -am "Release <x.y.z>"
   git tag v<x.y.z>
   git push origin main --tags
   ```

   The workflow stops before publishing anything if the tag, the versions in the files or the changelog do not agree, or if a
   check fails. Never publish the same version twice: if only the last step (the GitHub release) failed, create the release by
   hand with `gh release create`.

5. Verify the Official MCP Registry entry once the workflow finishes (the registry checks that the package exists on npm and
   names this server in its `mcpName`). To re-run only the MCP Registry publish step without re-publishing npm or the GitHub
   release, trigger `workflow_dispatch` on `.github/workflows/release.yml`:

   ```bash
   gh workflow run release.yml --ref main
   ```

6. Check it from an empty folder, the way a user would meet it:

   ```bash
   cd "$(mktemp -d)"
   npx -y @mediawisp/silence-remover-mcp@<x.y.z> --version
   npx -y @mediawisp/silence-remover-mcp@<x.y.z> presets
   npx -y @mediawisp/silence-remover-mcp@<x.y.z> doctor
   ```

   Then add the server to an MCP client with the JSON from the README and call `list_presets`.

Directories that list MCP servers and Agent Skills (Smithery, Glama, mcp.so, PulseMCP, awesome-mcp-servers, skills.sh) either read
the registry entry and the repository by themselves or take a submission; do those after step 6, when the links work.
