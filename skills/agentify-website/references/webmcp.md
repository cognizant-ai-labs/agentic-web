# WebMCP (optional)

WebMCP is a draft browser API from the W3C Web Machine Learning Community Group. A page
registers functions with `window.toolManager.registerTool()`, and an agent in the browser can
call them: an agent built into the browser, or a browser extension that acts for the
visitor. The site's actions already have WebMCP's shape (name, description, input schema,
code), so registering them lets the visitor's own agent use the site's functions instead
of clicking through the page.

Only Chromium browsers have it, as origin trials, and no browser turns it on by default.
Firefox has no position yet, and WebKit opposes it. So this step is off by default, and the
site must work as before where the API is missing. Ask the site owner before you add
it.

## What it does

`templates/webmcp.js` registers the actions `site-actions.js` gives the site's assistant,
with the same names, descriptions, schemas and code. The runtime's rules carry over:

| Effect | WebMCP | Runs |
| --- | --- | --- |
| `read` | `readOnlyHint: true` | at once |
| `write` | no hint | at once, as for the site's assistant |
| `irreversible` | `consequentialHint: true` | only after the visitor confirms in the page's own dialog |

WebMCP leaves confirmation to the calling agent, which the site cannot trust, so an
irreversible action asks on the page itself. Without a confirm function, irreversible
actions are not offered. Arguments are checked against each action's `inputSchema` with the
runtime's validator before `execute` runs. A refusal (`ok: false`) or a validation error is
returned as a tool error, and a throw after `execute` started is reported as an unknown
outcome, as the runtime does. As in the runtime, `execute` gets `{requestId, signal}`, the
signal aborts after the action's `timeoutMs`, and the timeout is reported as an unknown
outcome. A second call to a write or irreversible action that is still running is refused, so
two dialogs never open for one action. Reads may overlap.

When the agent cancels a call, the browser aborts the call's signal. A cancelled call never
starts, even if the visitor confirms it afterwards, and one already running gets the abort
through its own `signal`. The confirm function gets `{signal}` as its second argument, so it
can close its dialog when the call is cancelled. A dialog that ignores it stays open until
the visitor answers, and then nothing runs.

Only local-only actions listed in the manifest's `actions.agentTools` are offered, as to the
site's own assistant: actions with `availability: "bridge"` belong to partner sites, and
`top-level` ones run only in the site's own window. `register()` reads the list from
`agent-manifest.json`, so it returns a promise, and it offers nothing when the manifest
cannot be read. Actions that read or write `sly_data` are left out too, so private
values never reach the browser's agent.

The spec registers tools with `window.toolManager.registerTool()`, each with its
description, schemas and hints under `naturalLanguageProperties` and a required
`outputSchema`. Chromium 153 and 158 used `document.modelContext`, and earlier trial notes
`navigator.modelContext`. The template uses `window.toolManager` when it exists, and
otherwise whichever `modelContext` exists, with `provideContext()` when `registerTool()` is
missing.

## Add it

1. Copy `templates/webmcp.js` to `<out>/webmcp.js`.
2. In `site.js`, after the runtime boots, register the actions with the page's dialog:
   ```js
   import { SiteWebMCP } from "./webmcp.js";
   // in start(), after AssistantMount.engine is set:
   SiteWebMCP.register({ confirm: AssistantMount.review });
   ```
   To offer reads and writes even when the assistant fails to boot, also call
   `SiteWebMCP.register()` in the `catch` branch, with no confirm function.
3. For Chrome's origin trial, register the site's origin and add the token the trial page
   gives you to `index.html`:
   ```html
   <meta http-equiv="origin-trial" content="<token>">
   ```
   Edge has its own trial and token. For local checks, turn on
   `chrome://flags/#enable-webmcp-testing` instead.
4. Mention it in the README: which actions a browser agent gets, and that irreversible ones
   ask on the page.

## Check it

The tests in `tests/skills/agentify-website/webmcp/` use stand-ins for the browser's API. To
check the real one, start Chrome with `--enable-features=WebMCP` (`WebMCPTesting` in
Chromium 153), open the site, and run in the console:

```js
const tools = await document.modelContext.getTools();
tools.map((t) => t.name);
const add = tools.find((t) => t.name === "add_to_cart");
await add.execute({ id: "margherita", quantity: 1 });
```

`getTools()` returns the registered tools, and the spec runs one with its own `execute()`,
which takes the arguments as an object and resolves to the result as a JSON string. Chrome 159
does not have `execute()` yet. There, replace the last line with:

```js
await document.modelContext.executeTool(add, { id: "margherita", quantity: 1 });
```

Chromium 153 took the arguments as a JSON string instead:
`executeTool(add, JSON.stringify({ id: "margherita", quantity: 1 }))`.

A read or write returns its result at once; an irreversible action opens the site's dialog
first, and returns "Nothing ran" when the visitor declines. To check cancelling, pass
`{ signal }` from an `AbortController` as the last argument, abort it while the dialog is
open, then confirm: nothing runs. In Chromium 153, `getTools()` keeps `readOnlyHint` but
drops `consequentialHint`, so the page's own dialog is what protects an irreversible action.
