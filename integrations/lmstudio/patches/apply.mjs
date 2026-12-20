// Applies patches/@lmstudio+sdk+1.4.0.patch to redirect @lmstudio/sdk's Zod imports
// from `zod` to `zod/v3`. This pairs with `"overrides": { "zod": "^4.6.6" }` in
// package.json to resolve Dependabot alert #1 (GHSA-mrhx-c7xc-m3w5 / CVE-2023-54404),
// because @lmstudio/sdk still depends on Zod 3 (including v2.1.0) and breaks on Zod 4's
// default export.
//
// Safe to remove (along with the patch file, `postinstall`, and `overrides.zod`) once
// @lmstudio/sdk supports Zod >= 4.6.6 natively (or imports from `zod/v3` itself).

import { spawnSync } from "node:child_process";

const patch = "patches/@lmstudio+sdk+1.4.0.patch";
const check = spawnSync("git", ["apply", "--ignore-whitespace", "--reverse", "--check", patch], {
	stdio: "ignore",
});
if (check.status === 0) {
	process.exit(0);
}

const apply = spawnSync("git", ["apply", "--ignore-whitespace", patch], {
	stdio: "inherit",
});
process.exit(apply.status ?? 1);
