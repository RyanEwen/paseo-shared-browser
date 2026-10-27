import { createLazyRuntimeOwner } from "./lazy-runtime-owner";
import { createRuntimeOwner } from "./runtime-owner";
import { runStandaloneSupervisor } from "./supervisor";

void runStandaloneSupervisor(
  createLazyRuntimeOwner(async (workspaceId, url, beforeLaunch) => {
    const owner = await createRuntimeOwner({ initialUrl: url, beforeLaunch });
    return { owner, runtime: await owner.create(workspaceId) };
  }),
).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
