// Lets node run the plugin's extensionless TypeScript imports (src/loop.ts imports "./config").
import { register } from "node:module";
register("./resolve-ts.mjs", import.meta.url);
