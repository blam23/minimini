// Sets one version everywhere and turns `## Unreleased` into its release notes.
//   node scripts/bump-version.mjs 0.2.0
// Changes Cargo.toml and Cargo.lock, and renames `## Unreleased` in CHANGELOG.md to
// `## v0.2.0`. Commit the result as one commit.
import { readFileSync, writeFileSync } from 'node:fs';

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) {
  console.error('Usage: node scripts/bump-version.mjs X.Y.Z');
  process.exit(1);
}

// Every change is worked out before any file is written, keeping each file's line endings.
const writes = [];
const edit = (path, change) => {
  const raw = readFileSync(path, 'utf8');
  const next = change(raw.replace(/\r\n/g, '\n'));
  writes.push([path, raw.includes('\r\n') ? next.replace(/\n/g, '\r\n') : next]);
};
const replaceOnce = (text, pattern, replacement, what) => {
  if (!pattern.test(text)) {
    console.error(`Could not find ${what}.`);
    process.exit(1);
  }
  return text.replace(pattern, replacement);
};

edit('Cargo.toml', (t) =>
  replaceOnce(t, /(\[workspace\.package\][^[]*?\nversion\s*=\s*")[^"]+(")/, `$1${version}$2`, 'the [workspace.package] version in Cargo.toml'),
);
edit('Cargo.lock', (t) =>
  ['minimini-cli', 'minimini-core'].reduce(
    (text, name) =>
      replaceOnce(text, new RegExp(`(\\[\\[package\\]\\]\\nname = "${name}"\\nversion = ")[^"]+(")`), `$1${version}$2`, `${name} in Cargo.lock`),
    t,
  ),
);
edit('CHANGELOG.md', (t) => {
  if (t.split('\n').includes(`## v${version}`)) {
    console.log(`CHANGELOG.md already has ## v${version}; left as is.`);
    return t;
  }
  return replaceOnce(t, /^## Unreleased$/m, `## v${version}`, "a '## Unreleased' section in CHANGELOG.md");
});
for (const [path, text] of writes) writeFileSync(path, text);
console.log(`Version set to ${version}. Check with: node scripts/release-check.mjs`);
