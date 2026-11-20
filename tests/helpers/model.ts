import type { CompactionConfig } from "../../src/loop.js";
import { type PreparedModel, prepareModel } from "../../src/model.js";
import type { Provider } from "../../src/provider.js";

export function testModel(
  provider: Provider,
  compaction?: CompactionConfig,
  modelLocator = provider.model,
): PreparedModel {
  return prepareModel(
    { provider, modelLocator, contextWindow: compaction?.window ?? 100000 },
    compaction,
  );
}
