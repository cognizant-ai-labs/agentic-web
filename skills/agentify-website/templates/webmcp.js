// Optional: offers this site's actions to the visitor's own browser agent through WebMCP.
//
// WebMCP is a draft browser API (W3C Web Machine Learning Community Group). A page
// registers tools with window.toolManager.registerTool() (document.modelContext or
// navigator.modelContext in earlier Chromium builds), and an agent built into the browser,
// or a browser extension, can call them instead of clicking through the page. Only
// Chromium browsers have it, behind origin trials, so this file does nothing where
// the API is missing, and the site and its own assistant work as before.
//
// It registers the same actions site-actions.js gives the site's assistant, with the same
// names, descriptions, schemas and code. The runtime's rules carry over:
//   - "read" actions get readOnlyHint and run at once;
//   - "write" actions run at once, as they do for the site's own assistant;
//   - "irreversible" actions get consequentialHint and run only after the visitor confirms
//     in this page's own dialog. WebMCP leaves confirmation to the calling agent, which
//     this site cannot trust, so the page asks itself. Without a confirm function they are
//     not offered at all.
// Only local-only actions listed in the manifest's actions.agentTools are offered, as to
// the site's own assistant: bridge and top-level actions are not, nor actions that read or
// write sly_data, whose private values must not reach the browser's agent.
// Arguments are checked against each action's inputSchema with the runtime's validator
// before execute runs, and a refusal or a thrown error is returned as a tool error.
// execute gets {requestId, signal} and the action's timeoutMs, as in the runtime. A write or
// irreversible action runs one call at a time; reads may overlap. A call the agent has
// cancelled never starts, even if the visitor confirms it afterwards.
//
// Load it from site.js after the runtime boots (see references/webmcp.md):
//   import { SiteWebMCP } from "./webmcp.js";
//   SiteWebMCP.register({ confirm: AssistantMount.review });
import { registerActions } from "./site-actions.js";
import { validateData } from "./runtime/actions.js";

// The tool content every call returns, as the spec's outputSchema.
const CONTENT_SCHEMA = {
  type: "object",
  properties: {
    content: {
      type: "array",
      items: { type: "object", properties: { type: { const: "text" }, text: { type: "string" } }, required: ["type", "text"] },
    },
    isError: { type: "boolean" },
  },
  required: ["content"],
};

/**
 * Registers the site's actions with WebMCP when the browser has it.
 */
export class SiteWebMCP {
  // Names of the writes and irreversible actions running now: a second call is refused.
  static busy = new Set();
  // The spec API's registration, aborted to withdraw the tools.
  static registration = null;

  /**
   * The registration API: the spec's window.toolManager, or the document.modelContext and
   * navigator.modelContext that earlier Chromium builds use.
   *
   * :return: {api, spec}, or null when the browser has no WebMCP.
   */
  static context() {
    const manager = globalThis.toolManager;
    if (manager && typeof manager.registerTool === "function") {
      return { api: manager, spec: true };
    }
    const legacy = globalThis.document?.modelContext || globalThis.navigator?.modelContext;
    return legacy ? { api: legacy, spec: false } : null;
  }

  /**
   * Read the action names the site gives its own assistant.
   *
   * :return: actions.agentTools from the agent-manifest.json next to this file.
   * :raises Error: When the manifest cannot be read.
   */
  static async agentTools() {
    const response = await fetch(new URL("./agent-manifest.json", import.meta.url));
    if (!response.ok) {
      throw new Error(`agent-manifest.json: HTTP ${response.status}`);
    }
    const manifest = await response.json();
    return manifest?.actions?.agentTools || [];
  }

  /**
   * Collect the site's action definitions, as the runtime would receive them.
   *
   * :param agentTools: The names in the manifest's actions.agentTools.
   * :return: The definitions the page registers for its own assistant.
   */
  static definitions(agentTools) {
    const definitions = [];
    registerActions({ register: (definition) => definitions.push(definition) });
    // As for the site's own assistant: listed, local-only actions. None that carry sly_data.
    return definitions.filter((d) => agentTools.includes(d.name)
      && (d.availability ?? "local-only") === "local-only"
      && !d.slyData?.reads?.length && !d.slyData?.writes?.length);
  }

  /**
   * Wrap a result as WebMCP tool content: one JSON text block.
   *
   * :param value: The action's result.
   * :param isError: Whether the call failed or was refused.
   * :return: {content: [{type: "text", text}], isError?}.
   */
  static content(value, isError = false) {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return { content: [{ type: "text", text }], ...(isError && { isError: true }) };
  }

  /**
   * Run one action for a browser agent: validate, confirm if irreversible, execute.
   *
   * :param definition: The site's action definition.
   * :param input: The browser agent's arguments.
   * :param confirm: The page's confirmation function, or null.
   * :param cancelled: The browser's AbortSignal for this call, when it gives one.
   * :return: The tool content.
   */
  static async run(definition, input, confirm, cancelled) {
    // Only a missing input means no arguments; anything else is checked as given.
    const args = input ?? {};
    try {
      validateData(definition.inputSchema || { type: "object" }, args);
    } catch (error) {
      return SiteWebMCP.content(`Nothing ran: ${error.message}`, true);
    }
    // Overlapping reads are harmless, and an agent may look up several things at once.
    if (definition.effect === "read") {
      return SiteWebMCP.confirmAndExecute(definition, args, confirm, cancelled);
    }
    if (SiteWebMCP.busy.has(definition.name)) {
      return SiteWebMCP.content(`Nothing ran: ${definition.name} is already running. Wait for its result.`, true);
    }
    SiteWebMCP.busy.add(definition.name);
    try {
      return await SiteWebMCP.confirmAndExecute(definition, args, confirm, cancelled);
    } finally {
      SiteWebMCP.busy.delete(definition.name);
    }
  }

  /**
   * Confirm an irreversible action, then execute it with the runtime's context and timeout.
   *
   * :param definition: The site's action definition.
   * :param args: The validated arguments.
   * :param confirm: The page's confirmation function, or null. It also gets {signal}, so
   *   it can close its dialog when the agent cancels.
   * :param cancelled: The browser's AbortSignal for this call, when it gives one.
   * :return: The tool content.
   */
  static async confirmAndExecute(definition, args, confirm, cancelled) {
    if (definition.effect === "irreversible" && !cancelled?.aborted) {
      const item = { action: definition.name, origin: globalThis.location?.origin || "", effect: definition.effect, arguments: args };
      let confirmed = false;
      try {
        confirmed = await confirm([item], { signal: cancelled });
      } catch (error) {
        return SiteWebMCP.content(`Nothing ran: ${error.message}`, true);
      }
      if (!confirmed) {
        return SiteWebMCP.content("Nothing ran: the visitor declined on the page.", true);
      }
    }
    // The agent may have cancelled while the dialog was open.
    if (cancelled?.aborted) {
      return SiteWebMCP.content("Nothing ran: the call was cancelled.", true);
    }
    const controller = new AbortController();
    const signal = cancelled ? AbortSignal.any([controller.signal, cancelled]) : controller.signal;
    const requestId = `webmcp:${globalThis.crypto?.randomUUID?.() || Date.now()}`;
    let timer;
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => definition.execute(args, { requestId, signal })),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error("the action timed out"));
          }, definition.timeoutMs ?? 180000);
        }),
      ]);
      return SiteWebMCP.content(result, Boolean(result && result.ok === false));
    } catch (error) {
      // As in the runtime: a thrown error after execute started is an unknown outcome.
      return SiteWebMCP.content(`Unknown outcome: ${error.message}. Ask the visitor to check the page before trying again.`, true);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The WebMCP tool for one action definition.
   *
   * :param definition: The site's action definition.
   * :param confirm: The page's confirmation function, or null.
   * :return: The tool.
   */
  static tool(definition, confirm) {
    const annotations = {};
    if (definition.effect === "read") {
      annotations.readOnlyHint = true;
    }
    if (definition.effect === "irreversible") {
      annotations.consequentialHint = true;
    }
    return {
      name: definition.name,
      description: definition.description,
      inputSchema: definition.inputSchema || { type: "object", properties: {} },
      annotations,
      execute: (input, options) => SiteWebMCP.run(definition, input, confirm, options?.signal),
    };
  }

  /**
   * Register the site's actions with WebMCP.
   *
   * :param options: {confirm}: the page's confirmation function, such as
   *   AssistantMount.review from site.js. Without it, irreversible actions are not offered.
   * :return: A promise of the names registered, or of [] when the browser has no WebMCP or
   *   the manifest cannot be read.
   */
  static async register({ confirm = null } = {}) {
    const found = SiteWebMCP.context();
    if (!found) {
      return [];
    }
    const mc = found.api;
    let agentTools;
    try {
      agentTools = await SiteWebMCP.agentTools();
    } catch (error) {
      // Without the list, the site's own assistant gets no actions either.
      console.warn("WebMCP registration failed", error);
      return [];
    }
    const tools = SiteWebMCP.definitions(agentTools)
      .filter((d) => d.effect !== "irreversible" || typeof confirm === "function")
      .map((d) => SiteWebMCP.tool(d, confirm));
    try {
      if (found.spec) {
        // A second register() withdraws the first set, so names do not clash.
        SiteWebMCP.registration?.abort();
        SiteWebMCP.registration = new AbortController();
        for (const tool of tools) {
          const { name, execute, ...naturalLanguageProperties } = tool;
          naturalLanguageProperties.outputSchema = CONTENT_SCHEMA;
          Promise.resolve(mc.registerTool({ name, naturalLanguageProperties, execute }, { signal: SiteWebMCP.registration.signal }))
            .catch((error) => console.warn(`WebMCP did not register ${name}`, error));
        }
      } else if (typeof mc.registerTool === "function") {
        for (const tool of tools) {
          mc.registerTool(tool);
        }
      } else if (typeof mc.provideContext === "function") {
        mc.provideContext({ tools });
      } else {
        return [];
      }
    } catch (error) {
      // The page works without WebMCP.
      console.warn("WebMCP registration failed", error);
      return [];
    }
    return tools.map((t) => t.name);
  }
}
