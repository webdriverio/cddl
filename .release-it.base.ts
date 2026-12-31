import type { Config } from 'release-it';

const baseConfig = (name: string): Config => ({
  plugins: {
    "@release-it/conventional-changelog": {
      infile: false,
      // This mimics changelogithub categories/emojis
      preset: {
        name: "conventionalcommits",
        types: [
          { type: "feat", section: "🚀 Features" },
          { type: "fix", section: "🐞 Bug Fixes" },
          { type: "perf", section: "🏎 Performance" },
          { type: "chore", section: "🏡 Other Changes" },
          { type: "docs", section: "🏡 Other Changes" },
          { type: "refactor", section: "🏡 Other Changes" },
          { type: "test", section: "🏡 Other Changes" },
          { type: "ci", section: "🏡 Other Changes" },
          { type: "style", section: "🏡 Other Changes" },
          { type: "build", section: "🏡 Other Changes" },
          { type: "revert", section: "🏡 Other Changes" },
          { type: "ops", section: "🏡 Other Changes" },
        ],
      },
      // This maps the breaking change (eg. `!` like `feat!: ...`) section to your custom title
      presetConfig: {
         header: "🚨 Breaking Changes"
      },
      // Path filtering that changelogithub does not support for scoped release notes per package.
      gitRawCommitsOpts: {
        path: [".", "../../tsconfig.json"]
      },
      // Scope the bump recommendation the same way, or it's computed from every package's commits.
      commitsOpts: {
        path: [".", "../../tsconfig.json"]
      }
    }
  },
  // The release workflows use release-it only for the release notes (--changelog); npm publish is a
  // separate step, so the npm plugin (which checks for an npm login) is off.
  npm: false,
  git: {
    requireCleanWorkingDir: false,
    addUntrackedFiles: true,
    tagName: `${name}-v\${version}`,
    commitMessage: `chore(${name}): release v\${version}`,
  },
  github: {
    release: true,
    releaseName: `${name} \${version}`,
  }
});

export default baseConfig;
