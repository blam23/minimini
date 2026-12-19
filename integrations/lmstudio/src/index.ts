import type { PluginContext } from "@lmstudio/sdk";
import { configSchematics } from "./config";
import { predictionLoop } from "./loop";

export async function main(context: PluginContext) {
	context.withConfigSchematics(configSchematics);
	context.withPredictionLoopHandler(predictionLoop);
}
