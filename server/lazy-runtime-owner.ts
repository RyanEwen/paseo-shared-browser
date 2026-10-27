import { randomUUID } from "node:crypto";
import { CdpUnknownOutcomeError } from "./cdp";
import { RuntimeLostError } from "./runtime-protocol";
import type { RuntimeInstance, RuntimeOwner } from "./supervisor";

interface StartedRuntime<Runtime extends RuntimeInstance> {
  owner: RuntimeOwner<Runtime>;
  runtime: Runtime;
}

interface LazyRuntime<Runtime extends RuntimeInstance> extends RuntimeInstance {
  workspaceId: string;
  started: StartedRuntime<Runtime> | null;
  failure: boolean;
  /** The process owner uses AggregateError when failed-start cleanup is unconfirmed. */
  cleanupFailure: AggregateError | null;
  stopped: boolean;
  opening: Promise<void>;
}

/** Reserve a workspace identity without creating Chromium, a display, a profile or a page.
 * Only explicit page creation invokes launch. A failed launch is lost, never silently retried.
 */
export function createLazyRuntimeOwner<Runtime extends RuntimeInstance>(
  launch: (
    workspaceId: string,
    url: string,
    beforeLaunch: () => void,
  ) => Promise<StartedRuntime<Runtime>>,
): RuntimeOwner<LazyRuntime<Runtime>> {
  return {
    async create(workspaceId) {
      return {
        workspaceId,
        runtimeId: randomUUID(),
        started: null,
        failure: false,
        cleanupFailure: null,
        stopped: false,
        opening: Promise.resolve(),
      };
    },
    async request(reservation, operation, input, beforeMutation) {
      if (reservation.stopped || reservation.failure)
        throw new RuntimeLostError(
          "Workspace browser is no longer available; reconnect explicitly",
        );
      if (operation === "tabs.open" || operation === "tabs.create") {
        const previous = reservation.opening;
        const completed = Promise.withResolvers<void>();
        reservation.opening = completed.promise;
        try {
          await previous;
          if (reservation.stopped || reservation.failure)
            throw new RuntimeLostError("Workspace browser is no longer available");
          beforeMutation?.();
          if (reservation.started)
            return await reservation.started.owner.request(
              reservation.started.runtime,
              operation,
              input,
              beforeMutation,
            );
          const data = input && typeof input === "object" && !Array.isArray(input) ? input : {};
          const url = operation === "tabs.open" ? String(data.url) : "about:blank";
          let refusal: unknown;
          try {
            reservation.started = await launch(reservation.workspaceId, url, () => {
              try {
                if (reservation.stopped) throw new Error("Workspace browser stopped before launch");
                beforeMutation?.();
              } catch (error) {
                refusal = error;
                throw error;
              }
            });
            // The reservation identifies this generation, including its first launch.
            reservation.started.runtime.runtimeId = reservation.runtimeId;
          } catch (error) {
            if (error === refusal) throw error;
            reservation.failure = true;
            if (error instanceof AggregateError) reservation.cleanupFailure = error;
            throw new RuntimeLostError(
              `Browser startup failed; reconnect explicitly before retrying: ${error instanceof Error ? error.message : "unknown failure"}`,
            );
          }
          try {
            beforeMutation?.();
            const identity = await reservation.started.owner.request(
              reservation.started.runtime,
              "identity",
              null,
            );
            beforeMutation?.();
            if (reservation.stopped) throw new Error("Workspace browser stopped during startup");
            const targetId =
              identity && typeof identity === "object" && !Array.isArray(identity)
                ? identity.targetId
                : null;
            if (typeof targetId !== "string") throw new Error("First page identity unavailable");
            return { targetId };
          } catch {
            throw new CdpUnknownOutcomeError(
              "First browser page was created, but publication could not be confirmed; inspect tabs before another action",
            );
          }
        } finally {
          completed.resolve();
        }
      }
      if (reservation.started)
        return reservation.started.owner.request(
          reservation.started.runtime,
          operation,
          input,
          beforeMutation,
        );
      if (operation === "identity") return { empty: true, userAgent: "Chromium" };
      if (operation === "state")
        return { empty: true, url: "", title: "", canGoBack: false, canGoForward: false };
      if (operation === "tabs.list") return [];
      if (["emulate", "screencast.stop", "video.stop"].includes(operation)) return null;
      throw new Error("No page is open. Open a URL or new tab first.");
    },
    async stop(reservation) {
      reservation.stopped = true;
      await reservation.opening;
      if (reservation.cleanupFailure)
        throw new RuntimeLostError(
          "Browser startup cleanup is unconfirmed; replacement is refused",
        );
      if (reservation.started) await reservation.started.owner.stop(reservation.started.runtime);
    },
  };
}
