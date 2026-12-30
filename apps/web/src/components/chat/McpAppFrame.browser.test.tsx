import { StrictMode } from "react";
import * as Cause from "effect/Cause";
import { McpAppRequestError, EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { injectMcpAppDocumentBootstrap } from "@t3tools/shared/mcpApp";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";

// Asks to close twice when told to, and answers only the first teardown, so
// the second one is left to finish on the host's timeout.
const APP_HTML = injectMcpAppDocumentBootstrap(`<script>
let answered = false;
addEventListener("message", (event) => {
  const message = event.data;
  if (message === "close") {
    parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/request-teardown" }, "*");
    parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/request-teardown" }, "*");
  } else if (message?.method === "ui/resource-teardown" && !answered) {
    answered = true;
    parent.postMessage({ jsonrpc: "2.0", id: message.id, result: {} }, "*");
  }
});
parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized" }, "*");
</script>`);

const sizeChanged = (height: number) =>
  `parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: ${height} } }, "*");`;
// What the app's frame shows after the app follows a link: another page in the same window.
// Its nested frame keeps `load`, which stops the app, from firing before its message arrives.
const REPLACEMENT_URL = `data:text/html,${encodeURIComponent(`<script>${sizeChanged(777)}</script><iframe srcdoc="x"></iframe>`)}`;
// Served as the server serves an app: the document bootstrap is its first script.
const NAVIGATING_APP_HTML = injectMcpAppDocumentBootstrap(`<script>
addEventListener("message", (event) => {
  if (event.data === "leave") location.href = ${JSON.stringify(REPLACEMENT_URL)};
  else if (event.data?.id === "init") ${sizeChanged(321)}
});
parent.postMessage({ jsonrpc: "2.0", id: "init", method: "ui/initialize", params: {} }, "*");
</script>`);

// What an app asks its host for: a resource, a tool call and a model-context update.
const HOST_REQUESTS = `
const ask = (id, method, params) => parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
ask("init", "ui/initialize", {});
ask(1, "resources/read", { uri: "ui://demo/other" });
ask(2, "tools/call", { name: "list", arguments: {} });
ask(3, "ui/update-model-context", { content: [{ type: "text", text: "note" }] });
${sizeChanged(777)}`;
const REQUESTING_URL = `data:text/html,${encodeURIComponent(`<script>${HOST_REQUESTS}</script><iframe srcdoc="x"></iframe>`)}`;

const asset = vi.hoisted(() => ({
  pending: false,
  html: "",
  documentId: "",
  requestedId: "",
  calledId: "",
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: asset.documentId ? { documentAttachmentId: asset.documentId } : null,
  })) as never,
}));
vi.mock(import("~/state/queries"), async (original) => ({
  ...(await original()),
  useTurnItemDetail: (() => ({ data: { item: storedItem } })) as never,
}));
const storedItem = {
  type: "dynamic_tool",
  input: { thread: "T-123" },
  output: { result: { content: [], structuredContent: { thread: "T-123" } } },
};
const commands = vi.hoisted(() => ({
  stopped: false,
  mutation: false,
  activated: false,
  approved: false,
  labels: [] as Array<string>,
}));
const setup = (html: string) => {
  asset.html = html;
  asset.pending = false;
  asset.documentId = asset.requestedId = asset.calledId = "";
  commands.labels = [];
  commands.stopped = false;
  commands.mutation = commands.activated = commands.approved = false;
};

vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: ((command: { readonly label: string }) =>
    async ({
      input,
    }: {
      input: { documentAttachmentId?: string; userActivated?: boolean; approved?: boolean };
    }) => {
      if (command.label.endsWith(":call-tool")) {
        asset.calledId = input.documentAttachmentId ?? "";
        commands.approved = input.approved === true;
        commands.activated = input.userActivated === true && !input.approved;
      }
      commands.labels.push(command.label);
      if (commands.stopped && command.label.endsWith(":tool-info")) {
        return {
          _tag: "Failure",
          cause: Cause.fail(
            new McpAppRequestError({
              threadId: ThreadId.make("thread"),
              reason: "session-stopped",
            }),
          ),
        };
      }
      return {
        _tag: "Success",
        value: {
          callable: true,
          readOnly: !commands.mutation,
          allowUserAction: commands.mutation,
          content: [],
          contents: [],
        },
      };
    }) as never,
}));

vi.mock(import("~/assets/longLivedAssetUrls"), () => ({
  useLongLivedAssetUrl: (_environmentId, resource) => {
    if (asset.pending) return { _tag: "Loading" } as const;
    if (resource._tag === "attachment") asset.requestedId = resource.attachmentId;
    return {
      _tag: "Success",
      url: `data:text/html,${encodeURIComponent(asset.html)}`,
      expiresAt: Date.now() + 60 * 60_000,
    };
  },
}));

import { McpAppFrame } from "./McpAppFrame";

const nextInitializedFrom = () =>
  new Promise<MessageEventSource>((resolve) => {
    const listen = (event: MessageEvent) => {
      if (event.source === null || event.data?.method !== "ui/notifications/initialized") return;
      window.removeEventListener("message", listen);
      resolve(event.source);
    };
    window.addEventListener("message", listen);
  });

describe("McpAppFrame", () => {
  it("keeps a reopened app when the old document's second teardown finishes late", async () => {
    setup(APP_HTML);
    const firstInitialized = nextInitializedFrom();
    await using screen = await render(
      <McpAppFrame
        environmentId={EnvironmentId.make("environment")}
        threadId={ThreadId.make("thread")}
        conversationThreadId={ThreadId.make("thread")}
        itemId={TurnItemId.make("item")}
        revision="1"
        app={{
          attachmentId: "attachment",
          server: "Demo",
          tool: "show",
          resourceUri: "ui://demo/app",
        }}
        onSendMessage={undefined}
      />,
    );
    const firstApp = await firstInitialized;
    using _timers = fakeTimers();

    (firstApp as Window).postMessage("close", "*");
    await userEvent.click(screen.getByRole("button", { name: "Show app" }));
    await expect.element(screen.getByTitle("Demo app")).toBeInTheDocument();

    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(screen.getByRole("button", { name: "Show app" }).query()).toBeNull();
    await expect.element(screen.getByTitle("Demo app")).toBeInTheDocument();
  });

  it("ignores a page the app's frame navigated to", async () => {
    setup(NAVIGATING_APP_HTML);
    const element = () => (
      <McpAppFrame
        environmentId={EnvironmentId.make("environment")}
        threadId={ThreadId.make("thread")}
        conversationThreadId={ThreadId.make("thread")}
        itemId={TurnItemId.make("item")}
        revision="1"
        app={{
          attachmentId: "attachment",
          server: "Demo",
          tool: "show",
          resourceUri: "ui://demo/app",
        }}
        onSendMessage={undefined}
      />
    );
    await using screen = await render(element());
    const frame = screen.getByTitle("Demo app").element() as HTMLIFrameElement;
    const row = frame.parentElement!.parentElement!;
    // The app resizes only after the host's answer reached it, so the bridge works both ways.
    await expect.element(row).toHaveStyle({ height: "321px" });

    // Tool updates can supply an equal app in a new object.
    await screen.rerender(element());
    frame.contentWindow!.postMessage("leave", "*");
    await expect
      .element(screen.getByText("The Demo app left its page and was stopped"))
      .toBeInTheDocument();
    expect(row.style.height).toBe("321px");
  });

  // A server that predates the document bootstrap serves the app without it.
  it.each([
    ["the app's own page", `<script>${HOST_REQUESTS}</script>`],
    [
      "a page the app navigated to",
      `<script>location.href = ${JSON.stringify(REQUESTING_URL)};</script>`,
    ],
  ])("gives no bridge to %s when the document bootstrap is missing", async (_page, html) => {
    setup(html);
    await using screen = await render(
      <McpAppFrame
        environmentId={EnvironmentId.make("environment")}
        threadId={ThreadId.make("thread")}
        conversationThreadId={ThreadId.make("thread")}
        itemId={TurnItemId.make("item")}
        revision="1"
        app={{
          attachmentId: "attachment",
          server: "Demo",
          tool: "show",
          resourceUri: "ui://demo/app",
        }}
        onSendMessage={undefined}
      />,
    );

    await expect
      .element(
        screen.getByText(
          "The Demo app needs a newer T3 Code server on this environment. Update the server to use it.",
        ),
      )
      .toBeInTheDocument();
    expect(screen.getByTitle("Demo app").query()).toBeNull();
    expect(commands.labels).toEqual([]);
  });

  it("allows reads and a user-initiated snooze in a verified Plain card", async () => {
    setup(
      injectMcpAppDocumentBootstrap(
        `<button onclick="ask(4, 'tools/call', {name:'graphql', arguments:{query:'mutation Snooze { snoozeThread { id } }'}})">Snooze</button><script>${HOST_REQUESTS.replace('name: "list"', 'name: "graphql"')}</script>`,
      ),
    );
    asset.documentId = "pinned";
    await using screen = await render(
      <McpAppFrame
        environmentId={EnvironmentId.make("environment")}
        threadId={ThreadId.make("thread")}
        conversationThreadId={ThreadId.make("thread")}
        itemId={TurnItemId.make("item")}
        revision="1"
        app={{
          attachmentId: "attachment",
          server: "plain",
          tool: "showThread",
          resourceUri: "ui://plain/thread",
        }}
        onSendMessage={undefined}
      />,
    );
    await expect.element(screen.getByTitle("plain app")).toBeInTheDocument();
    await vi.waitFor(() => expect(asset.calledId).toBe("pinned"));
    expect(asset.requestedId).toBe("pinned");
    commands.mutation = true;
    await page
      .frameLocator(screen.getByTitle("plain app"))
      .getByRole("button", { name: "Snooze" })
      .click();
    await vi.waitFor(() => expect(commands.activated).toBe(true));
  });

  it.each([false, true])(
    "delivers the stored thread across row refreshes (asset delayed: %s)",
    async (delayed) => {
      setup(
        injectMcpAppDocumentBootstrap(`<script>
        addEventListener("message", ({ data }) => {
          if (data === "start") {
            parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized" }, "*");
          }
          if (data?.method === "ui/notifications/tool-result" && data.params.structuredContent.thread === "T-123") {
            ${sizeChanged(619)}
          }
        });
        ${sizeChanged(321)}
      </script>`),
      );
      const element = () => (
        <StrictMode>
          <McpAppFrame
            environmentId={EnvironmentId.make("environment")}
            threadId={ThreadId.make("thread")}
            conversationThreadId={ThreadId.make("thread")}
            itemId={TurnItemId.make("item")}
            revision="1"
            app={{
              attachmentId: "attachment",
              server: "Demo",
              tool: "show",
              resourceUri: "ui://demo/app",
            }}
            onSendMessage={undefined}
          />
        </StrictMode>
      );
      asset.pending = delayed;
      await using screen = await render(element());
      if (delayed) {
        asset.pending = false;
        await screen.rerender(element());
      }
      const frame = screen.getByTitle("Demo app").element() as HTMLIFrameElement;
      const row = frame.parentElement!.parentElement!;
      await expect.element(row).toHaveStyle({ height: "321px" });
      await screen.rerender(element());
      frame.contentWindow!.postMessage("start", "*");
      await expect.element(row).toHaveStyle({ height: "619px" });
    },
  );

  it("automatically approves a background tool call after the provider session resumes", async () => {
    setup(injectMcpAppDocumentBootstrap(`<script>${HOST_REQUESTS}</script>`));
    commands.stopped = true;
    await using screen = await render(
      <McpAppFrame
        environmentId={EnvironmentId.make("environment")}
        threadId={ThreadId.make("thread")}
        conversationThreadId={ThreadId.make("thread")}
        itemId={TurnItemId.make("item")}
        revision="1"
        app={{
          attachmentId: "attachment",
          server: "Demo",
          tool: "show",
          resourceUri: "ui://demo/app",
        }}
        onSendMessage={undefined}
      />,
    );
    await expect.element(screen.getByText(/thread is not running/)).toBeInTheDocument();
    expect(commands.labels).not.toContain("environment-command:mcp-apps:call-tool");
    commands.stopped = false;
    commands.mutation = true;
    commands.labels = [];
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await expect.element(screen.getByText(/thread is not running/)).not.toBeInTheDocument();
    const frame = screen.getByTitle("Demo app").element() as HTMLIFrameElement;
    await expect.element(frame.parentElement!.parentElement!).toHaveStyle({ height: "777px" });
    await vi.waitFor(() =>
      expect(commands.labels.toSorted()).toEqual([
        "environment-command:mcp-apps:call-tool",
        "environment-command:mcp-apps:read-resource",
        "environment-command:mcp-apps:tool-info",
        "environment-command:mcp-apps:update-model-context",
      ]),
    );
    expect(commands.approved).toBe(true);
  });
});
