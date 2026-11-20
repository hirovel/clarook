import { relative, resolve } from "node:path";
import { acquireExtensionCode } from "../cli/extension-code.js";
import { type LifecycleEvent, notifyLifecycle } from "../cli/extension-lifecycle.js";
import { importExtensionModules, loadExtensions } from "../cli/extensions.js";
import { discoverExtensionResources } from "../cli/resource-paths.js";
import { sessionDirectoryError } from "../cli/session-directory.js";
import { freezeJson } from "./json-snapshot.js";
import type { EventLog } from "./log.js";
import type { SdkExtensionOptions, SdkResources } from "./resource-types.js";
import { directoryAt } from "./session-directory.js";
import { cancellable } from "./session-work.js";

/** 文件来源由嵌入应用选择，同一代代码一直持有到最后一个扩展释放。 */
export async function prepareSdkExtensions(
  options: SdkExtensionOptions,
  log: EventLog,
  report: (message: string) => void,
) {
  options.startupSignal?.throwIfAborted();
  if (!options.cwd.trim()) throw new Error("An extension directory is required.");
  const cwd = resolve(options.cwd);
  const recorded = directoryAt(log.events)?.cwd;
  if (recorded && relative(recorded, cwd) !== "")
    throw new Error(`Extension directory ${cwd} differs from the session directory ${recorded}.`);
  const issue = sessionDirectoryError(cwd);
  if (issue) throw new Error(issue);

  const code = acquireExtensionCode();
  let ext: Awaited<ReturnType<typeof loadExtensions>>;
  try {
    const modules = await importExtensionModules(options.paths, cwd, [], code);
    options.startupSignal?.throwIfAborted();
    ext = await loadExtensions(modules, { cwd, log });
  } catch (error) {
    code.dispose();
    throw error;
  }

  const current = Object.freeze({ cwd, ...(log.path && { file: log.path }) });
  const lifetime = new AbortController();
  let started = false;
  let disposing: Promise<void> | undefined;
  let resources: SdkResources = freezeJson({ skills: [], templates: [] });
  const notify = (event: LifecycleEvent, signal?: AbortSignal) =>
    notifyLifecycle(
      ext.lifecycleHandlers,
      event,
      signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal,
      report,
    );
  return {
    cwd,
    tools: ext.tools ?? [],
    slots: ext.slots,
    beforeOperationHandlers: ext.beforeOperationHandlers,
    get resources() {
      return resources;
    },
    notify,
    async start(reason: "new" | "resume") {
      const signal = options.startupSignal
        ? AbortSignal.any([options.startupSignal, lifetime.signal])
        : lifetime.signal;
      signal.throwIfAborted();
      started = true;
      await cancellable(
        () =>
          notifyLifecycle(
            ext.lifecycleHandlers,
            { type: "session_start", reason, current },
            signal,
            report,
          ),
        signal,
      );
      signal.throwIfAborted();
      if (!ext.resourcesDiscoverHandlers.length) return;
      const added = await discoverExtensionResources(
        { skills: { items: [], diagnostics: [] }, templates: { items: [], diagnostics: [] } },
        ext,
        { type: "resources_discover", cwd, reason: "startup", signal },
        ({ message }) => report(message),
      );
      for (const { message } of [...added.skills.diagnostics, ...added.templates.diagnostics])
        report(message);
      signal.throwIfAborted();
      resources = freezeJson({ skills: added.skills.items, templates: added.templates.items });
    },
    dispose(reason: "dispose" | "switch" = "dispose"): Promise<void> {
      lifetime.abort();
      disposing ??= Promise.resolve().then(async () => {
        try {
          if (started)
            await notifyLifecycle(
              ext.lifecycleHandlers,
              { type: "session_shutdown", reason, current },
              undefined,
              report,
            );
        } finally {
          try {
            await ext.dispose();
          } finally {
            code.dispose();
          }
        }
      });
      return disposing;
    },
  };
}
