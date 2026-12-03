# Cursor

Run Cursor's local agent in T3 Code using your paid Cursor account or `CURSOR_API_KEY`.

## Prerequisites and sign-in

- **Node.js 22.13+** on the environment's machine.
- A **paid Cursor plan** via browser sign-in or `CURSOR_API_KEY`.
- Open **Settings → Providers → Cursor** and choose **Sign in** (works on remote environments and configured mobile instances too).

Each Cursor instance keeps its own login separate from your Cursor editor or CLI. A configured `CURSOR_API_KEY` overrides browser sign-in. **Change account** or **Sign out** stops running threads for that instance while keeping history (to revoke a key early, delete it in your Cursor dashboard).
By default, runs operate in the selected T3 Code workspace through the SDK's local-agent runtime.

## Cursor Cloud agents

Map a project to one of your Cursor Cloud environments, and its Cursor threads run there instead of
on this machine. In **Settings > Providers**, choose the project in **Applying settings for**, open
**Cursor**, and pick an environment under **Cloud environment**. Environments that include the
project's repository are listed first; **Run locally** removes the mapping. The list comes from the
instance's existing sign-in and the team your Cursor CLI is signed in to.

Each new Cursor thread in a mapped project starts a cloud agent with the environment's repositories
and opens a pull request when it finishes; the thread links it. Every Cursor thread in that project
runs this way, including subagent and scheduled-task threads, and follow-up messages continue the
same cloud agent.

- If the project's own repository is in the environment, the agent starts from your current branch.
  T3 Code pushes that branch first when the remote lacks your commits, and stops with git's error
  if the push fails. Uncommitted changes are not included. Other repositories start from their
  default branch.
- Cursor must be able to clone every repository in the environment. When it refuses one, the thread
  shows Cursor's reason, such as a repository its GitHub integration cannot reach.
- Work happens on the VM, so the thread's diff and checkpoints show no local changes. Review the
  pull request instead.
- T3 Code's MCP tools and your machine's MCP servers are not available to cloud agents; the VM uses
  the repositories' own Cursor configuration.
- Compaction, rewinding with **Edit from here**, and conversation snapshots are local-agent
  features. Cloud agents summarize on their own.
- A mapping only affects new threads. Existing threads keep running where they started.

## Capabilities and limits

- Supports streaming text, reasoning, tool activity, plans, image attachments, mid-turn text steering (steers with attachments or mode changes restart the run), and **Edit from here** / checkpoint rewind (rewinding to the first message starts a fresh session).
- **Subagents**: Cursor `task` subagents appear as read-only child threads; message the parent thread to interact.
- **Forking**: Uses a [portable handoff](./portable-handoffs.md) into a fresh Cursor session.
- **Cloud agents**: Not yet supported—runs operate locally in your T3 Code workspace.
- **Permissions**: **Full access** disables Cursor's sandbox; restricted modes enable it. On Windows, the Cursor SDK has no filesystem sandbox, so **Auto** and **Supervised** run without filesystem isolation when Cursor Auto-review is enabled, while **Auto-accept edits** cannot start on Windows.

## MCP servers and plugins

Cursor loads MCP servers and plugins from `~/.cursor/mcp.json`, `~/.cursor/plugins`, and (in **Full access** only) the project's `.cursor/mcp.json`.

For OAuth MCP servers, authenticate via the CLI from the project root before starting a session:

```bash
agent mcp login <server>
```

After adding or changing skills, plugins, or MCP logins, run **Restart agent session** from the command palette.
