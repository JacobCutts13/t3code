import {
  McpAppRequestError,
  type McpAppCallToolInput,
  type McpAppCallToolResult,
  type McpAppReadResourceInput,
  type McpAppReadResourceResult,
  type McpAppToolInfo,
  type McpAppToolInfoInput,
  type McpAppUpdateModelContextInput,
  type OrchestrationV2AppThread,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import { mcpAppToolCallableByApp, type McpAppReference } from "@t3tools/shared/mcpApp";
import { mcpAppFromToolItem } from "@t3tools/shared/toolOutput";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Scope from "effect/Scope";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";

import * as ServerSettings from "../serverSettings.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as McpAppModelContext from "./McpAppModelContext.ts";

/** App views must not spend provider turns. */
export class McpAppRequests extends Context.Service<
  McpAppRequests,
  {
    readonly callTool: (
      input: McpAppCallToolInput,
    ) => Effect.Effect<McpAppCallToolResult, McpAppRequestError>;
    readonly toolInfo: (
      input: McpAppToolInfoInput,
    ) => Effect.Effect<McpAppToolInfo, McpAppRequestError>;
    readonly readResource: (
      input: McpAppReadResourceInput,
    ) => Effect.Effect<McpAppReadResourceResult, McpAppRequestError>;
    readonly updateModelContext: (
      input: McpAppUpdateModelContextInput,
    ) => Effect.Effect<void, McpAppRequestError>;
  }
>()("t3/mcpApps/McpAppRequests") {}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const utf8 = new TextEncoder();

const readOnlyHint = (tool: ProviderAdapter.ProviderAdapterV2McpTool) =>
  Predicate.isObject(tool.annotations) && tool.annotations.readOnlyHint === true;

const toolTitle = (tool: ProviderAdapter.ProviderAdapterV2McpTool) =>
  Predicate.isObject(tool.annotations) && typeof tool.annotations.title === "string"
    ? tool.annotations.title
    : undefined;

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  type Open = ProviderAdapter.OpenMcpAppTool;
  const documents = new Map<string, ThreadId>();
  const documentScope = yield* Effect.scope;
  const connections = yield* RcMap.make({
    lookup: ({ open, ...input }: Parameters<Open>[0] & { readonly open: Open }) => open(input),
    idleTimeToLive: "30 seconds",
  });
  const modelContext = yield* McpAppModelContext.McpAppModelContext;

  const fail = (threadId: ThreadId, reason: McpAppRequestError["reason"], cause?: unknown) =>
    new McpAppRequestError({ threadId, reason, ...(cause === undefined ? {} : { cause }) });
  const adapterFailure = (threadId: ThreadId) => (cause: ProviderAdapter.ProviderAdapterV2Error) =>
    fail(
      threadId,
      cause._tag === "ProviderAdapterSessionStoppedError" ? "session-stopped" : "request-failed",
      cause,
    );

  const resolveApp = Effect.fn("McpAppRequests.resolveApp")(function* (input: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
  }) {
    const item = yield* orchestrator
      .getTurnItem({ threadId: input.threadId, itemId: input.itemId })
      .pipe(Effect.mapError((cause) => fail(input.threadId, "request-failed", cause)));
    const app: McpAppReference | undefined =
      item?.type === "dynamic_tool" ? mcpAppFromToolItem(item) : undefined;
    if (item === null || app === undefined || item.providerThreadId === null) {
      return yield* fail(input.threadId, "not-an-app");
    }
    return { app, providerThreadId: item.providerThreadId };
  });

  const resolve = Effect.fn("McpAppRequests.resolve")(function* (input: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
    readonly name?: string;
  }) {
    const { app, providerThreadId } = yield* resolveApp(input);
    const projection = yield* threadManagement
      .getThreadRecords(input.threadId, ["providerThreads"])
      .pipe(Effect.mapError((cause) => fail(input.threadId, "request-failed", cause)));
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === providerThreadId,
    );
    if (!providerThread) return yield* fail(input.threadId, "session-stopped");
    const { name } = input;
    const runtime =
      providerThread.providerSessionId == null
        ? undefined
        : Option.getOrUndefined(
            yield* providerSessions
              .get(providerThread.providerSessionId)
              .pipe(Effect.mapError((cause) => fail(input.threadId, "request-failed", cause))),
          );
    const mcpApps: ProviderAdapter.ProviderAdapterV2McpApps | undefined = runtime?.mcpApps;
    const tools =
      mcpApps && name !== undefined
        ? yield* mcpApps
            .listTools({ providerThread, server: app.server })
            .pipe(Effect.mapError(adapterFailure(input.threadId)))
        : [];
    const tool = tools.find((candidate) => candidate.name === name);
    const loadDocument =
      name === app.tool &&
      app.tool === "showThread" &&
      !tools.some((candidate) => candidate.name === "graphql");
    const open =
      (tool !== undefined && !loadDocument) || name === undefined
        ? undefined
        : yield* adapters.get(providerThread.providerInstanceId).pipe(
            Effect.map((adapter) =>
              adapter.mcpAppTool?.({ ...app, name: loadDocument ? "graphql" : name }),
            ),
            Effect.orElseSucceed(() => undefined),
          );
    // A server configured in T3 can shadow one of the same name in the provider profile.
    const managed =
      open &&
      Option.isSome(settings) &&
      (yield* settings.value.getSettings.pipe(
        Effect.map(
          (current) =>
            current.mcpServers[app.server] !== undefined ||
            current.projectSettingsOverrides[projection.thread.projectId]?.mcpServers?.[
              app.server
            ] !== undefined,
        ),
        Effect.mapError(() => fail(input.threadId, "request-failed")),
      ));
    if (open && !managed) {
      if (projection.thread.toolOverrides?.mcpServers?.[app.server] === false)
        return yield* fail(input.threadId, "tool-not-callable");
      const cwd =
        projection.thread.worktreePath ??
        Option.getOrUndefined(
          yield* projects
            .get(projection.thread.projectId)
            .pipe(Effect.mapError(() => fail(input.threadId, "request-failed"))),
        )?.workspaceRoot;
      if (!cwd) return yield* fail(input.threadId, "session-stopped");
      const key = { open, threadId: input.threadId, cwd };
      const connection = yield* RcMap.get(connections, key).pipe(
        Effect.onError(() => RcMap.invalidate(connections, key)),
        Effect.mapError(adapterFailure(input.threadId)),
      );
      return { connection, key, loadDocument, tool };
    }
    if (!mcpApps)
      return yield* fail(input.threadId, runtime ? "provider-unsupported" : "session-stopped");
    return { app, providerThread, mcpApps, tool };
  });

  const toolInfo = Effect.fn("McpAppRequests.toolInfo")(function* (input: McpAppToolInfoInput) {
    const resolved = yield* resolve(input);
    if (resolved.connection) {
      const { connection, key } = resolved;
      if (resolved.loadDocument) {
        const documentAttachmentId = yield* connection.documentAttachmentId.pipe(
          Effect.provideService(Scope.Scope, documentScope),
          Effect.onError(() => RcMap.invalidate(connections, key)),
          Effect.mapError(adapterFailure(input.threadId)),
        );
        documents.set(documentAttachmentId, input.threadId);
        return {
          callable: false,
          readOnly: false,
          documentAttachmentId,
          ...(resolved.tool ? { tool: resolved.tool } : {}),
        };
      }
      const permission = yield* connection.permission(input.arguments ?? {}).pipe(
        Effect.onError(() => RcMap.invalidate(connections, key)),
        Effect.mapError(adapterFailure(input.threadId)),
      );
      return {
        callable: true,
        readOnly: permission === "read",
        allowUserAction: permission === "user-action",
      };
    }
    const { tool } = resolved;
    const title = tool === undefined ? undefined : toolTitle(tool);
    return {
      callable: tool !== undefined && mcpAppToolCallableByApp(tool._meta),
      readOnly: tool !== undefined && readOnlyHint(tool),
      ...(title === undefined ? {} : { title }),
      ...(tool === undefined ? {} : { tool }),
    } satisfies McpAppToolInfo;
  }, Effect.scoped);

  const callTool = Effect.fn("McpAppRequests.callTool")(function* (input: McpAppCallToolInput) {
    const resolved = yield* resolve(input);
    if (resolved.connection) {
      const { connection, key } = resolved;
      if (
        resolved.loadDocument ||
        !input.documentAttachmentId ||
        documents.get(input.documentAttachmentId) !== input.threadId
      )
        return yield* fail(input.threadId, "tool-not-callable");
      return yield* connection
        .call(
          input.arguments,
          input.approved ? "confirmed" : input.userActivated ? "user-action" : undefined,
        )
        .pipe(
          Effect.onError(() => RcMap.invalidate(connections, key)),
          Effect.mapError(adapterFailure(input.threadId)),
        );
    }
    // Enforce hidden-tool restrictions server-side; client checks cannot enforce the spec.
    const { tool } = resolved;
    if (tool === undefined || !mcpAppToolCallableByApp(tool._meta)) {
      return yield* fail(input.threadId, "tool-not-callable");
    }
    return yield* resolved.mcpApps
      .callTool({
        providerThread: resolved.providerThread,
        server: resolved.app.server,
        tool: input.name,
        arguments: input.arguments,
      })
      .pipe(Effect.mapError(adapterFailure(input.threadId)));
  }, Effect.scoped);

  const readResource = Effect.fn("McpAppRequests.readResource")(function* (
    input: McpAppReadResourceInput,
  ) {
    const resolved = yield* resolve(input);
    if (resolved.connection) return yield* fail(input.threadId, "unsupported-content");
    return yield* resolved.mcpApps
      .readResource({
        providerThread: resolved.providerThread,
        server: resolved.app.server,
        uri: input.uri,
      })
      .pipe(Effect.mapError(adapterFailure(input.threadId)));
  }, Effect.scoped);

  const descendsFrom = Effect.fn("McpAppRequests.descendsFrom")(function* (
    threadId: ThreadId,
    ancestorId: ThreadId,
  ) {
    const seen = new Set<ThreadId>();
    let current: ThreadId | null = threadId;
    while (current !== null && !seen.has(current)) {
      if (current === ancestorId) return true;
      seen.add(current);
      const records: { readonly thread: OrchestrationV2AppThread } = yield* threadManagement
        .getThreadRecords(current, [])
        .pipe(Effect.mapError((cause) => fail(threadId, "request-failed", cause)));
      const { lineage } = records.thread;
      current = lineage.relationshipToParent === "fork" ? lineage.parentThreadId : null;
    }
    return false;
  });

  const updateModelContext = Effect.fn("McpAppRequests.updateModelContext")(function* (
    input: McpAppUpdateModelContextInput,
  ) {
    const { app } = yield* resolveApp(input);
    // Context belongs only to the app's thread or its descendants.
    if (!(yield* descendsFrom(input.conversationThreadId, input.threadId))) {
      return yield* fail(input.threadId, "not-an-app");
    }
    const texts: Array<string> = [];
    for (const block of input.content ?? []) {
      if (!Predicate.isObject(block) || block.type !== "text" || typeof block.text !== "string") {
        return yield* fail(input.threadId, "unsupported-content");
      }
      texts.push(block.text);
    }
    if (input.structuredContent !== undefined) {
      texts.push(encodeJson(input.structuredContent));
    }
    const text = texts.join("\n");
    if (utf8.encode(text).byteLength > McpAppModelContext.MCP_APP_MODEL_CONTEXT_MAX_BYTES) {
      return yield* fail(
        input.threadId,
        "request-failed",
        new Error("Model context is too large."),
      );
    }
    yield* modelContext
      .set({
        threadId: input.conversationThreadId,
        itemId: input.itemId,
        server: app.server,
        tool: app.tool,
        text,
      })
      .pipe(Effect.mapError((cause) => fail(input.threadId, "request-failed", cause)));
  });

  return McpAppRequests.of({ callTool, toolInfo, readResource, updateModelContext });
});

export const layer = Layer.effect(McpAppRequests, make);
