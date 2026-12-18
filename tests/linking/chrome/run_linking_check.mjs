// Runs the headless Chrome check of linked sites, each on its own host name, with a mock
// router, then stops every process it started.
//
// Usage, from the repository root:
//   node tests/linking/chrome/run_linking_check.mjs [--chrome <path>]
//        [--direction both|<direction>] [--same-host] [--no-bridge]
//        [--guesthouse <folder>] [--tours <folder>] [--pizza <folder>] [--out <folder>]
//
// It serves each site with the skill's serve_site.mjs on its local address, runs the router
// on 127.0.0.1:8791 and Chrome's DevTools on port 9782, and writes its output to a new temp
// folder outside the repository. See tests/linking/README.md.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream, existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AgentNetwork, parseExternalAgent } from "../../../skills/agentify-website/runtime/kernel.js";
import { safeName } from "../../../skills/agentify-website/runtime/runner.js";
import { CdpClient } from "./cdp_client.mjs";
import { ChromeLauncher } from "./chrome_launcher.mjs";
import { LinkCallRun } from "./link_call_run.mjs";
import { MockRouter } from "./mock_router.mjs";
import { PageScripts } from "./page_scripts.mjs";

/**
 * Starts the sites, the router and Chrome, runs the cases, writes the report, and stops
 * everything, also on failure or Ctrl+C.
 *
 * Each direction runs C1 (C4 when an example site calls), C2 and C3, C9 when the partner's
 * bridge shares a state read with the caller, and C7 with
 * --same-host. Each served site then gets C5 and C6, and C8 runs last with --no-bridge,
 * for the first direction. A direction skips, with the reason, only while the real tour
 * site does not exist. A direction whose sites are not linked fails. The exit code is 0
 * when every case that ran passed, 1 when one failed, and 2 when the check could not
 * start or stopped on an error. C7 and C8 only report.
 */
class LinkingCheck {
  /**
   * The repository root.
   */
  static REPO = fileURLToPath(new URL("../../../", import.meta.url));

  /**
   * The fake key. Only the mock router should see it.
   */
  static KEY = "sk-test-not-a-real-key";

  /**
   * A model the visitor picks, which no site names.
   */
  static VISITOR_MODEL = "gpt-5.2";

  /**
   * The router's port on 127.0.0.1.
   */
  static ROUTER_PORT = 8791;

  /**
   * Chrome's DevTools port.
   */
  static DEVTOOLS_PORT = 9782;

  /**
   * The cookie in which the runtime mirrors saved keys on loopback hosts (runtime/byok.js).
   */
  static COOKIE = "nsweb_byok_profiles_v1";

  /**
   * How long one visitor turn may take.
   */
  static TURN_TIMEOUT_MS = 60000;

  /**
   * How long the whole check may take before it stops everything.
   */
  static RUN_TIMEOUT_MS = 600000;

  /**
   * How many times Chrome's profile is deleted before the check gives up, as in
   * conformance's ChromeSession on macOS and Linux.
   */
  static PROFILE_DELETE_TRIES = 3;

  /**
   * The pause between two tries to delete Chrome's profile.
   */
  static PROFILE_DELETE_PAUSE_MS = 200;

  /**
   * Each site's port, the address its server binds and the host name it is opened as.
   * Linked sites use different host names, so the runtime's key cookie for one host
   * (runtime/byok.js) never goes to a partner.
   */
  static SITES = {
    guesthouse: {
      port: 8080,
      bind: "127.0.0.1",
      host: "127.0.0.1",
      title: "guesthouse",
    },
    tours: {
      port: 8081,
      bind: "127.0.0.1",
      host: "localhost",
      title: "tour site",
    },
    caller: {
      port: 8082,
      bind: "127.0.0.1",
      host: "localhost",
      title: "fixture caller",
    },
    pizza: {
      port: 8083,
      bind: "::1",
      host: "[::1]",
      title: "pizza site",
    },
  };

  /**
   * Each direction: who calls whom, the partner's network URL, the visitor's message and
   * the request the calling site sends. Each request is under 140 characters.
   */
  static DIRECTIONS = {
    "caller-to-gh": {
      caller: "caller",
      partner: "guesthouse",
      partnerUrl: "http://127.0.0.1:8080/tidewhistle_guesthouse",
      message: "Can you ask Tidewhistle Guesthouse whether a step-free room is free for two from 12 to 14 June?",
      request: "Is a step-free room free for two adults from 12 to 14 June, and what would it cost?",
    },
    "gh-to-tours": {
      caller: "guesthouse",
      partner: "tours",
      partnerUrl: "http://localhost:8081/marrow_point_harbor_tours",
      message: "Are there boat trips from the harbor while we stay, from 12 to 14 June?",
      request: "Is there a boat trip for two adults between 12 and 14 June, and what does it cost?",
    },
    "tours-to-gh": {
      caller: "tours",
      partner: "guesthouse",
      partnerUrl: "http://127.0.0.1:8080/tidewhistle_guesthouse",
      message: "Where can we stay in Marrow Point from 12 to 14 June?",
      request: "Is a room free for two adults from 12 to 14 June, and what would it cost?",
    },
    "gh-to-pizza": {
      caller: "guesthouse",
      partner: "pizza",
      partnerUrl: "http://[::1]:8083/little_oven_pizza",
      message: "Where can we get dinner near the harbor on our first night?",
      request: "What pizzas do you have, and can we order for pickup or delivery?",
    },
    "pizza-to-gh": {
      caller: "pizza",
      partner: "guesthouse",
      partnerUrl: "http://127.0.0.1:8080/tidewhistle_guesthouse",
      message: "Is there somewhere to stay near you from 12 to 14 June?",
      request: "Is a room free for two adults from 12 to 14 June, and what would it cost?",
    },
    "tours-to-pizza": {
      caller: "tours",
      partner: "pizza",
      partnerUrl: "http://[::1]:8083/little_oven_pizza",
      message: "Where can we eat after the evening sail?",
      request: "What pizzas do you offer, and when are you open?",
    },
    "pizza-to-tours": {
      caller: "pizza",
      partner: "tours",
      partnerUrl: "http://localhost:8081/marrow_point_harbor_tours",
      message: "Is there a boat trip we could take before dinner on 13 June?",
      request: "Is there a boat trip for two adults on 13 June, and what does it cost?",
    },
  };

  /**
   * The state read each partner's agent makes in C9. It fetches the partner's page and
   * parses it with DOMParser, which only a browser has.
   */
  static STATE_READS = {
    guesthouse: "website_get_guesthouse_state",
    tours: "website_get_tours_state",
    pizza: "website_get_restaurant_state",
  };

  /**
   * The write each partner's agent makes in C10 and C11, and what the visitor types in the
   * partner's window. No model request may hold those details. The tour date is set when
   * the check runs, a few days ahead, so the trip can be booked online.
   */
  static PRIVATE_CODE = {
    // What the calling site's model asks the tour site in each turn of C12, and what the
    // visitor types. The router tells the partner's requests by these texts.
    book: "Book the 10:00 Seal Rocks Cruise three days from today for 2 adults.",
    bookMessage: "Please book the 10:00 Seal Rocks Cruise three days from now for 2 adults.",
    cancel: "Cancel the trip booked in this chat.",
    cancelMessage: "Please cancel my tour.",
    // The tour site's shared cancel, which reads the code from sly_data.
    tool: "website_cancel_tour_booking",
  };

  static WRITES = {
    tours: {
      tool: "website_book_departure",
      args: {
        tourId: "seal-rocks",
        date: "",
        time: "10:00",
        adults: 2,
        children: 0,
        under4s: 0,
      },
      fields: {
        firstName: "Ada",
        lastName: "Lovelace",
        email: "ada.lovelace@example.com",
        phone: "555 0100 200",
      },
      // The reservation code is private context (sly_data): not in the result, and shown
      // only to the visitor, in the chat's private note.
      resultKeys: ["ok", "status", "trips", "total", "cancelBy", "note"],
      id: null,
      privateKey: "Tour code",
    },
    pizza: {
      tool: "website_place_order",
      args: {
        items: [
          {
            id: "margherita",
            quantity: 2,
          },
        ],
        fulfillment: "delivery",
      },
      fields: {
        customerName: "Ada Lovelace",
        fulfillment: "delivery",
        address: "12 Harbor Row",
        orderTime: "",
      },
      resultKeys: ["ok", "orderId", "items", "total", "fulfillment", "when", "note"],
      id: "orderId",
    },
  };

  /**
   * The page files a bridge must never load: they start the page, or are the page.
   */
  static PAGE_STARTERS = ["/site-actions.js", "/site.js", "/js/app.js", "/index.html"];

  /**
   * The usage text, printed for --help and after a bad argument.
   */
  static USAGE = [
    "Usage: node tests/linking/chrome/run_linking_check.mjs [options]",
    "  --chrome <path>      The Chrome binary. Default: CHROME, then the usual install paths.",
    "  --direction <name>   both (default, every direction), caller-to-gh, gh-to-tours, tours-to-gh, gh-to-pizza, pizza-to-gh, tours-to-pizza or pizza-to-tours.",
    "  --same-host          Also run C7: open the caller under the partner's host name and report whether the key cookie reached the partner.",
    "  --no-bridge          Also run C8 for the first direction: serve the partner without its bridge and report the 10-second wait and the popup offer.",
    "  --guesthouse <dir>   The guesthouse to serve. Default: examples/guesthouse_agentified.",
    "  --tours <dir>        The tour site to serve. Default: examples/harbor_tours_agentified, else tests/linking/fixtures/partner_site.",
    "  --pizza <dir>        The pizza site to serve. Default: examples/marrow_point_pizza_agentified.",
    "  --out <dir>          Where the report and logs go. Default: a new temp folder. Never inside the repository.",
  ].join("\n");

  /**
   * Keep the options and set up empty state.
   *
   * :param options: The parsed options.
   */
  constructor(options) {
    this.options = options;
    this.out = null;
    this.profile = null;
    this.router = null;
    this.chrome = null;
    this.client = null;
    // Role -> server child process.
    this.servers = new Map();
    // Role -> what its server printed on stdout.
    this.output = new Map();
    // Role -> the folder served for it.
    this.served = {};
    this.results = [];
    this.lines = [];
    this.stopping = null;
  }

  /**
   * Parse the command line.
   *
   * :param argv: The arguments after the script name.
   * :return: The options.
   * :raises Error: On an unknown option, a missing value or an unknown direction.
   */
  static parseArgs(argv) {
    const options = {
      chrome: null,
      direction: "both",
      sameHost: false,
      noBridge: false,
      guesthouse: null,
      tours: null,
      pizza: null,
      out: null,
      help: false,
    };
    const valued = {
      "--chrome": "chrome",
      "--direction": "direction",
      "--guesthouse": "guesthouse",
      "--tours": "tours",
      "--pizza": "pizza",
      "--out": "out",
    };
    let index = 0;
    while (index < argv.length) {
      const arg = argv[index];
      if (arg === "--help" || arg === "-h") {
        options.help = true;
      } else if (arg === "--same-host") {
        options.sameHost = true;
      } else if (arg === "--no-bridge") {
        options.noBridge = true;
      } else if (Object.hasOwn(valued, arg)) {
        if (argv[index + 1] === undefined) {
          throw new Error(`${arg} needs a value.`);
        }
        options[valued[arg]] = argv[index + 1];
        index += 1;
      } else {
        throw new Error(`Unknown option: ${arg}`);
      }
      index += 1;
    }
    if (options.direction !== "both" && !Object.hasOwn(LinkingCheck.DIRECTIONS, options.direction)) {
      throw new Error(`Unknown direction: ${options.direction}`);
    }
    return options;
  }

  /**
   * Run the check and stop everything it started.
   *
   * :param argv: The arguments after the script name.
   * :return: The exit code.
   */
  static async main(argv) {
    let options = null;
    try {
      options = LinkingCheck.parseArgs(argv);
    } catch (error) {
      console.error(error.message);
      console.error(LinkingCheck.USAGE);
      return 2;
    }
    if (options.help) {
      console.log(LinkingCheck.USAGE);
      return 0;
    }
    const check = new LinkingCheck(options);
    process.once("SIGINT", check.interrupt.bind(check, "SIGINT"));
    process.once("SIGTERM", check.interrupt.bind(check, "SIGTERM"));
    process.once("exit", check.killNow.bind(check));
    const limit = setTimeout(check.overrun.bind(check), LinkingCheck.RUN_TIMEOUT_MS);
    limit.unref();
    try {
      return await check.run();
    } finally {
      clearTimeout(limit);
    }
  }

  /**
   * Print a line and keep it for the summary file.
   *
   * :param text: The line.
   */
  say(text) {
    console.log(text);
    this.lines.push(text);
  }

  /**
   * Choose the sites, check that the check can start, run the cases and report.
   *
   * :return: The exit code.
   */
  async run() {
    const sites = this.resolveSites();
    const directions = [];
    for (const name of this.directionNames()) {
      const skip = this.skipReason(name, sites);
      const problem = skip === null ? await this.linkProblem(name, sites) : null;
      directions.push({
        name: name,
        spec: LinkingCheck.DIRECTIONS[name],
        skip: skip,
        problem: problem,
      });
    }
    const toRun = [];
    const roles = [];
    for (const direction of directions) {
      if (direction.skip !== null || direction.problem !== null) {
        continue;
      }
      toRun.push(direction);
      for (const role of [direction.spec.caller, direction.spec.partner]) {
        if (!roles.includes(role)) {
          roles.push(role);
        }
      }
    }
    if (!toRun.length) {
      let unlinked = false;
      for (const direction of directions) {
        if (direction.problem !== null) {
          unlinked = true;
          console.error(`FAIL ${direction.name}: ${direction.problem}`);
        } else {
          console.error(`SKIP ${direction.name}: ${direction.skip}`);
        }
      }
      console.error("Nothing to run: no direction has two linked sites.");
      // A site that is not linked fails. Only a missing tour site means nothing can start.
      return unlinked ? 1 : 2;
    }
    const chrome = ChromeLauncher.locate(this.options.chrome);
    if (chrome === null) {
      console.error("Chrome was not found. Pass --chrome <path> or set CHROME.");
      return 2;
    }
    const busy = await this.busyPorts(roles);
    if (busy.length) {
      console.error(`These ports are in use: ${busy.join(", ")}. Stop what uses them, then run the check again.`);
      return 2;
    }
    try {
      this.out = await this.makeOut();
    } catch (error) {
      console.error(error.message);
      return 2;
    }
    this.say(`Output: ${this.out}`);
    for (const role of Object.keys(LinkingCheck.SITES)) {
      this.say(`Site ${role}: ${sites[role].folder}${sites[role].real ? "" : " (test site)"}`);
    }
    for (const direction of directions) {
      if (direction.skip !== null) {
        await this.record("C1-C4", direction.name, "skipped", [], [direction.skip]);
      } else if (direction.problem !== null) {
        const checks = [];
        LinkingCheck.expect(checks, false, `the sites are linked: ${direction.problem}`);
        await this.record("C1-C4", direction.name, "failed", checks, []);
      }
    }
    let setupError = null;
    try {
      await this.start(roles, sites, chrome);
      await this.runCases(toRun, roles);
    } catch (error) {
      setupError = String(error.stack || error);
      this.say(`ERROR: ${error.message}`);
    } finally {
      await this.stopAll();
    }
    return this.finishReport(setupError);
  }

  /**
   * Find the folder to serve for each site.
   *
   * :return: For each role, its folder and whether it is a real site rather than a test site.
   */
  resolveSites() {
    const realTours = path.join(LinkingCheck.REPO, "examples", "harbor_tours_agentified");
    let tours = {
      folder: path.join(LinkingCheck.REPO, "tests", "linking", "fixtures", "partner_site"),
      real: false,
    };
    if (this.options.tours !== null) {
      tours = {
        folder: path.resolve(this.options.tours),
        real: true,
      };
    } else if (existsSync(realTours)) {
      tours = {
        folder: realTours,
        real: true,
      };
    }
    return {
      guesthouse: {
        folder: path.resolve(this.options.guesthouse || path.join(LinkingCheck.REPO, "examples", "guesthouse_agentified")),
        real: true,
      },
      tours: tours,
      caller: {
        folder: path.join(LinkingCheck.REPO, "tests", "linking", "fixtures", "caller_site"),
        real: false,
      },
      pizza: {
        folder: path.resolve(this.options.pizza || path.join(LinkingCheck.REPO, "examples", "marrow_point_pizza_agentified")),
        real: true,
      },
    };
  }

  /**
   * The directions to run.
   *
   * :return: Their names.
   */
  directionNames() {
    if (this.options.direction === "both") {
      return Object.keys(LinkingCheck.DIRECTIONS);
    }
    return [this.options.direction];
  }

  /**
   * Read a site's manifest and published network.
   *
   * :param folder: The site folder.
   * :return: The manifest, the network file name and name, the link labels and the
   *   front agent's model.
   */
  static async readSite(folder) {
    const manifest = JSON.parse(await readFile(path.join(folder, "agent-manifest.json"), "utf8"));
    const entry = manifest.networks[0];
    const file = entry.hocon.replace(/^\.\//, "");
    const config = JSON.parse(await readFile(path.join(folder, file), "utf8"));
    const network = new AgentNetwork(config, entry.name);
    const front = network.getAgentSpec(network.findFrontMan());
    return {
      manifest: manifest,
      file: file,
      name: entry.name,
      config: network.config,
      labels: network.linkLabels || {},
      frontModel: String(((front || {}).llm_config || {}).model_name || ""),
    };
  }

  /**
   * Say why a direction must skip. Only the real tour site can call the guesthouse.
   *
   * :param name: The direction's name.
   * :param sites: The sites from resolveSites().
   * :return: The reason, or null when the direction can run.
   */
  skipReason(name, sites) {
    // The test partner site stands in for the tour site as a partner, never as a caller.
    if (LinkingCheck.DIRECTIONS[name].caller === "tours" && !sites.tours.real) {
      return "examples/harbor_tours_agentified does not exist yet, so the tour site cannot call the guesthouse.";
    }
    return null;
  }

  /**
   * Say why the sites of a direction are not linked, which fails the direction.
   *
   * :param name: The direction's name.
   * :param sites: The sites from resolveSites().
   * :return: The problem, or null when both sites are linked.
   */
  async linkProblem(name, sites) {
    const spec = LinkingCheck.DIRECTIONS[name];
    for (const role of [spec.caller, spec.partner]) {
      if (!existsSync(path.join(sites[role].folder, "agent-manifest.json"))) {
        return `${sites[role].folder} has no agent-manifest.json.`;
      }
    }
    const partner = await LinkingCheck.readSite(sites[spec.partner].folder);
    if (partner.manifest.actions && !partner.manifest.actions.bridge) {
      return `${sites[spec.partner].folder} has no actions.bridge, so other sites cannot call it.`;
    }
    const caller = await LinkingCheck.readSite(sites[spec.caller].folder);
    for (const agent of caller.config.tools || []) {
      if (Array.isArray(agent.tools) && agent.tools.includes(spec.partnerUrl)) {
        return null;
      }
    }
    return `${sites[spec.caller].folder} does not call ${spec.partnerUrl}.`;
  }

  /**
   * List the ports this run needs that something else uses.
   *
   * :param roles: The sites to serve.
   * :return: The busy ports, each with what needs it.
   */
  async busyPorts(roles) {
    const needed = [
      {
        port: LinkingCheck.ROUTER_PORT,
        what: "the mock router",
      },
      {
        port: LinkingCheck.DEVTOOLS_PORT,
        what: "Chrome DevTools",
      },
    ];
    for (const role of roles) {
      needed.push({
        port: LinkingCheck.SITES[role].port,
        what: `the ${LinkingCheck.SITES[role].title}`,
      });
    }
    const busy = [];
    for (const item of needed) {
      // "localhost" may reach ::1 first, so a server there would answer instead of ours.
      for (const host of ["127.0.0.1", "::1"]) {
        if (await LinkingCheck.portInUse(item.port, host)) {
          busy.push(`${item.port} on ${host} (for ${item.what})`);
        }
      }
    }
    return busy;
  }

  /**
   * Say whether a port is taken on one address.
   *
   * :param port: The port.
   * :param host: The address.
   * :return: True when something listens there.
   */
  static async portInUse(port, host) {
    const server = net.createServer();
    server.listen(port, host);
    try {
      await once(server, "listening");
    } catch (error) {
      // An address this machine does not have, such as ::1 without IPv6, is not in use.
      return error.code === "EADDRINUSE";
    }
    const closed = once(server, "close");
    server.close();
    await closed;
    return false;
  }

  /**
   * Make the output folder, outside the repository.
   *
   * :return: The folder's path.
   * :raises Error: When --out points inside the repository.
   */
  async makeOut() {
    let out = null;
    if (this.options.out !== null) {
      out = path.resolve(this.options.out);
      if (out === path.resolve(LinkingCheck.REPO) || out.startsWith(LinkingCheck.REPO)) {
        throw new Error("Give --out a folder outside the repository.");
      }
      await mkdir(out, {recursive: true});
    } else {
      out = await mkdtemp(path.join(os.tmpdir(), "linking-check-"));
    }
    for (const folder of ["logs", "cases", "sites"]) {
      await mkdir(path.join(out, folder), {recursive: true});
    }
    return out;
  }

  /**
   * Start the router, one server per site and Chrome, and connect to Chrome.
   *
   * :param roles: The sites to serve.
   * :param sites: The sites from resolveSites().
   * :param chromePath: The Chrome binary.
   * :raises Error: When a process does not start.
   */
  async start(roles, sites, chromePath) {
    // Each answer waits a little, as a real provider does, so the page shows the turn running.
    this.router = new MockRouter(LinkingCheck.KEY, "", 1, 150);
    await this.router.listen(LinkingCheck.ROUTER_PORT);
    this.say(`Mock router: http://127.0.0.1:${LinkingCheck.ROUTER_PORT}/v1`);
    for (const role of roles) {
      this.served[role] = await this.servedFolder(role, sites[role]);
      await this.startServer(role, this.served[role]);
    }
    this.profile = path.join(this.out, "chrome-profile");
    await mkdir(this.profile, {recursive: true});
    this.chrome = new ChromeLauncher(chromePath, LinkingCheck.DEVTOOLS_PORT, this.profile, path.join(this.out, "logs", "chrome.log"));
    await this.chrome.start();
    this.client = await CdpClient.connect(LinkingCheck.DEVTOOLS_PORT);
    this.say(`Chrome: ${chromePath}`);
  }

  /**
   * Find or make the folder to serve for a site. A test site gets a copy of the skill's
   * runtime, in a copy of the site in the output folder.
   *
   * :param role: The site's role.
   * :param site: Its folder and whether it is real.
   * :return: The folder to serve.
   */
  async servedFolder(role, site) {
    if (site.real) {
      return site.folder;
    }
    const copy = path.join(this.out, "sites", path.basename(site.folder));
    await cp(site.folder, copy, {recursive: true});
    await rm(path.join(copy, "runtime"), {
      recursive: true,
      force: true,
    });
    await cp(path.join(LinkingCheck.REPO, "skills", "agentify-website", "runtime"), path.join(copy, "runtime"), {recursive: true});
    return copy;
  }

  /**
   * Start serve_site.mjs for one site and wait for its "Open" line.
   *
   * :param role: The site's role.
   * :param folder: The folder to serve.
   * :raises Error: When the server exits or does not print its URL in time.
   */
  async startServer(role, folder) {
    const site = LinkingCheck.SITES[role];
    const script = path.join(LinkingCheck.REPO, "skills", "agentify-website", "scripts", "serve_site.mjs");
    const child = spawn(process.execPath, [
      script,
      folder,
      "--host",
      site.bind,
      "--port",
      String(site.port),
      "--open-as",
      site.host,
      "--log",
      path.join(this.out, "logs", `${role}.jsonl`),
    ], {
      stdio: [
        "ignore",
        "pipe",
        "pipe",
      ],
    });
    this.servers.set(role, child);
    child.stderr.pipe(createWriteStream(path.join(this.out, "logs", `${role}.err`), {flags: "a"}));
    // Keep reading stdout, so nothing is lost and the server never blocks on a full pipe.
    this.output.set(role, "");
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", this.keepOutput.bind(this, role));
    const deadline = Date.now() + 10000;
    while (!this.output.get(role).includes("\n")) {
      if (child.exitCode !== null || child.signalCode !== null) {
        // Let the server's last words reach the error file.
        await LinkingCheck.sleep(200);
        const errors = await readFile(path.join(this.out, "logs", `${role}.err`), "utf8").catch(LinkingCheck.emptyText);
        throw new Error(`The ${site.title} server stopped: ${errors.trim()}`);
      }
      if (Date.now() > deadline) {
        throw new Error(`The ${site.title} server did not start in 10 seconds.`);
      }
      await LinkingCheck.sleep(50);
    }
    const expected = `Open http://${site.host}:${site.port}/`;
    const first = this.output.get(role).split("\n")[0].trim();
    if (first !== expected) {
      throw new Error(`The ${site.title} server printed "${first}", expected "${expected}".`);
    }
    this.say(`Serving the ${site.title} at http://${site.host}:${site.port}/ from ${folder}`);
  }

  /**
   * Keep a server's stdout.
   *
   * :param role: The site's role.
   * :param chunk: The text it wrote.
   */
  keepOutput(role, chunk) {
    this.output.set(role, this.output.get(role) + chunk);
  }

  /**
   * Stand in for a file that could not be read.
   *
   * :return: "".
   */
  static emptyText() {
    return "";
  }

  /**
   * Wait for a while.
   *
   * :param ms: Milliseconds.
   * :return: A promise that resolves after ms.
   */
  static sleep(ms) {
    return new Promise(LinkingCheck.delay.bind(null, ms));
  }

  /**
   * Resolve after ms milliseconds.
   *
   * :param ms: Milliseconds.
   * :param resolve: The promise's resolve function.
   */
  static delay(ms, resolve) {
    setTimeout(resolve, ms);
  }

  /**
   * Stop a child process and wait for it. It is killed if it does not stop in 5 seconds.
   *
   * :param child: The child process.
   */
  static async stopChild(child) {
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    const exited = once(child, "exit");
    const timer = setTimeout(LinkingCheck.forceKill.bind(null, child), 5000);
    child.kill("SIGTERM");
    await exited;
    clearTimeout(timer);
  }

  /**
   * Kill a child process at once.
   *
   * :param child: The child process.
   */
  static forceKill(child) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }

  /**
   * Stop Chrome, the servers and the router, and delete Chrome's profile, which holds the
   * fake key in the browser's storage. Safe to call more than once.
   */
  async stopAll() {
    if (this.stopping === null) {
      this.stopping = this.stopEverything();
    }
    await this.stopping;
  }

  /**
   * Do the work of stopAll() once.
   */
  async stopEverything() {
    if (this.client !== null) {
      this.client.close();
      this.client = null;
    }
    if (this.chrome !== null) {
      await this.chrome.stop();
    }
    for (const child of this.servers.values()) {
      await LinkingCheck.stopChild(child);
    }
    if (this.router !== null) {
      await this.router.close();
    }
    if (this.profile !== null) {
      await this.removeProfile();
    }
  }

  /**
   * Delete Chrome's profile. Chrome's helper processes can still write to it just after
   * Chrome exits, so a failed delete is tried again. As in ChromeSession, the tries are
   * counted here rather than left to fs.rm's own retries. A profile still there is reported
   * in one line instead of stopping the report or the exit.
   */
  async removeProfile() {
    let failure = null;
    for (let attempt = 1; attempt <= LinkingCheck.PROFILE_DELETE_TRIES; attempt += 1) {
      try {
        await rm(this.profile, {
          recursive: true,
          force: true,
        });
        return;
      } catch (error) {
        failure = error;
        if (attempt < LinkingCheck.PROFILE_DELETE_TRIES) {
          await LinkingCheck.sleep(LinkingCheck.PROFILE_DELETE_PAUSE_MS);
        }
      }
    }
    this.say(`Chrome's profile folder ${this.profile} could not be deleted (${failure.code || failure.message}); delete it by hand.`);
  }

  /**
   * Kill every child at once, for when the process exits without stopAll().
   */
  killNow() {
    if (this.chrome !== null) {
      this.chrome.killNow();
    }
    for (const child of this.servers.values()) {
      LinkingCheck.forceKill(child);
    }
  }

  /**
   * Stop everything after Ctrl+C or a kill signal, then exit.
   *
   * :param signal: The signal's name.
   */
  async interrupt(signal) {
    console.error(`Stopping after ${signal}.`);
    await this.stopAll();
    process.exit(130);
  }

  /**
   * Stop everything when the check runs past its time limit, then exit.
   */
  async overrun() {
    console.error(`The check ran past ${LinkingCheck.RUN_TIMEOUT_MS / 1000} seconds. Stopping.`);
    await this.stopAll();
    process.exit(3);
  }

  /**
   * Run every case for the directions and sites.
   *
   * :param directions: The directions to run.
   * :param roles: The served sites.
   */
  async runCases(directions, roles) {
    for (const direction of directions) {
      const context = await this.directionContext(direction);
      await this.caseAllowed(context, direction.spec.caller === "caller" ? "C1" : "C4", LinkingCheck.VISITOR_MODEL);
      await this.caseAllowed(context, "C2", "");
      await this.caseDecline(context);
      if (context.shared.tools.includes(LinkingCheck.STATE_READS[context.partnerRole])) {
        await this.casePartnerRead(context);
      }
      const write = LinkingCheck.WRITES[context.partnerRole];
      if (write && context.shared.tools.includes(write.tool)) {
        await this.casePartnerWrite(context, true);
        await this.casePartnerWrite(context, false);
      }
      if (context.partnerRole === "tours" && context.shared.tools.includes(LinkingCheck.PRIVATE_CODE.tool)) {
        await this.casePrivateCode(context);
      }
      if (this.options.sameHost) {
        await this.caseSameHost(context);
      }
    }
    for (const role of roles) {
      await this.caseOwnPage(role);
      await this.caseBridgePage(role);
    }
    if (this.options.noBridge) {
      await this.caseNoBridge(await this.directionContext(directions[0]));
    }
  }

  /**
   * Gather what the checks of one direction expect.
   *
   * :param direction: The direction.
   * :return: The context: URLs, hosts, the label, each site's model and partner facts.
   */
  async directionContext(direction) {
    const spec = direction.spec;
    const caller = await LinkingCheck.readSite(this.served[spec.caller]);
    const partner = await LinkingCheck.readSite(this.served[spec.partner]);
    const callerSite = LinkingCheck.SITES[spec.caller];
    const partnerSite = LinkingCheck.SITES[spec.partner];
    const callerOrigin = `http://${callerSite.host}:${callerSite.port}`;
    const agentTools = (partner.manifest.actions || {}).agentTools || [];
    return {
      name: direction.name,
      title: `${callerSite.title} -> ${partnerSite.title}`,
      shared: await LinkingCheck.sharedWith(this.served[spec.partner], callerOrigin, agentTools),
      spec: spec,
      callerRole: spec.caller,
      partnerRole: spec.partner,
      // A site with several partners offers several partner tools: the router calls this one.
      tool: safeName(parseExternalAgent(spec.partnerUrl, callerOrigin).agentName),
      callerUrl: `${callerOrigin}/`,
      callerHost: `${callerSite.host}:${callerSite.port}`,
      callerPort: callerSite.port,
      partnerOrigin: `http://${partnerSite.host}:${partnerSite.port}`,
      partnerHost: `${partnerSite.host}:${partnerSite.port}`,
      partnerHostname: partnerSite.host,
      label: caller.labels[spec.partnerUrl] || "",
      callerModel: caller.frontModel,
      partnerModel: partner.frontModel,
      partnerFile: partner.file,
      partnerAgentTools: ((partner.manifest.actions || {}).agentTools || []).length,
    };
  }

  /**
   * List the actions a site's bridge module shares with any caller.
   *
   * :param folder: The site's served folder.
   * :return: The names, or an empty list when the bridge loads no module.
   */
  static async bridgeActionNames(folder) {
    const names = [];
    const bridge = JSON.parse(await readFile(path.join(folder, "bridge", "agent-manifest.json"), "utf8"));
    const module = (bridge.actions || {}).module;
    if (!module) {
      return names;
    }
    const loaded = await import(pathToFileURL(path.join(folder, "bridge", module)).href);
    const definitions = [];
    loaded.registerActions({register: definitions.push.bind(definitions)});
    for (const definition of definitions) {
      if (definition.availability === "bridge") {
        names.push(definition.name);
      }
    }
    return names;
  }

  /**
   * Read what a partner site declares it shares with one caller: the actions its bridge
   * module lists for the caller's origin, and those among them that its agents may call,
   * as the website_* tools the partner's agents should get.
   *
   * :param folder: The partner's served folder.
   * :param callerOrigin: The calling site's origin.
   * :param agentTools: The partner manifest's actions.agentTools.
   * :return: {module, actions, tools}: whether the bridge loads a module, the shared
   *   action names, and the expected tool names.
   */
  static async sharedWith(folder, callerOrigin, agentTools) {
    const bridge = JSON.parse(await readFile(path.join(folder, "bridge", "agent-manifest.json"), "utf8"));
    const module = (bridge.actions || {}).module;
    const shared = {
      // The bridge loads its module, and the site modules it imports, for every caller.
      module: !!module,
      actions: [],
      tools: [],
    };
    if (!module) {
      return shared;
    }
    const loaded = await import(pathToFileURL(path.join(folder, "bridge", module)).href);
    const definitions = [];
    loaded.registerActions({register: definitions.push.bind(definitions)});
    for (const definition of definitions) {
      const origins = definition.callerOrigins || [];
      if ((definition.availability || "local-only") === "local-only" || !(origins.includes(callerOrigin) || origins.includes("*"))) {
        continue;
      }
      shared.actions.push(definition.name);
      if (definition.availability === "bridge" && agentTools.includes(definition.name)) {
        shared.tools.push(`website_${definition.name}`);
      }
    }
    return shared;
  }

  /**
   * Run one visitor turn on the calling site and gather the evidence, with the router's
   * records and both servers' log lines from the same time.
   *
   * :param context: The direction context.
   * :param model: The visitor's model, or "" for none.
   * :param decision: The answer on each consent card.
   * :param callerUrl: The page to open.
   * :param windowPlan: {origin, fields, submit} for a partner's window, or null.
   * :return: The evidence.
   */
  async visitorTurn(context, model, decision, callerUrl, windowPlan = null) {
    this.router.use(context.spec.request, 1);
    this.router.aim(context.tool, null);
    const since = Date.now();
    const run = new LinkCallRun(this.client, LinkingCheck.KEY);
    let error = null;
    try {
      await run.open(callerUrl);
      await run.applySetup(`http://127.0.0.1:${LinkingCheck.ROUTER_PORT}/v1`, model);
      await run.turn(context.spec.message, decision, LinkingCheck.TURN_TIMEOUT_MS, windowPlan);
      await run.finish();
    } catch (caught) {
      error = String(caught.message || caught);
    } finally {
      await run.close();
    }
    const evidence = run.evidence();
    evidence.error = error;
    evidence.router = this.routerSince(since);
    evidence.partnerLog = await this.serverLog(context.partnerRole, since);
    evidence.callerLog = await this.serverLog(context.callerRole, since);
    return evidence;
  }

  /**
   * The router's records since a time.
   *
   * :param since: A wall-clock time in ms.
   * :return: The records.
   */
  routerSince(since) {
    const found = [];
    for (const record of this.router.records) {
      if (record.time >= since) {
        found.push(record);
      }
    }
    return found;
  }

  /**
   * A server's log lines since a time.
   *
   * :param role: The site's role.
   * :param since: A wall-clock time in ms.
   * :return: The parsed lines.
   */
  async serverLog(role, since) {
    let text = "";
    try {
      text = await readFile(path.join(this.out, "logs", `${role}.jsonl`), "utf8");
    } catch (error) {
      return [];
    }
    const lines = [];
    for (const line of text.split("\n")) {
      if (line.trim()) {
        const record = JSON.parse(line);
        if (record.time >= since) {
          lines.push(record);
        }
      }
    }
    return lines;
  }

  /**
   * Add one check to a list.
   *
   * :param checks: The list.
   * :param ok: Whether the check passed.
   * :param text: What was expected.
   */
  static expect(checks, ok, text) {
    checks.push({
      ok: !!ok,
      text: text,
    });
  }

  /**
   * Keep a case's result, print it, and save its evidence.
   *
   * :param id: The case id, such as "C1".
   * :param direction: The direction or site it ran for.
   * :param status: "passed", "failed", "skipped" or "info".
   * :param checks: The checks.
   * :param notes: Facts to print.
   * :param evidence: The evidence to save, or omitted.
   */
  async record(id, direction, status, checks, notes, evidence) {
    let file = null;
    if (evidence !== undefined) {
      file = path.join(this.out, "cases", `${id}-${direction}.json`);
      await writeFile(file, `${JSON.stringify(evidence, null, 2)}\n`);
    }
    this.results.push({
      id: id,
      direction: direction,
      status: status,
      checks: checks,
      notes: notes,
      evidence: file,
    });
    const word = {
      passed: "PASS",
      failed: "FAIL",
      skipped: "SKIP",
      info: "INFO",
    }[status];
    this.say(`${word} ${id} ${direction}`);
    for (const check of checks) {
      if (!check.ok) {
        this.say(`  x ${check.text}`);
      }
    }
    for (const note of notes) {
      this.say(`  - ${note}`);
    }
  }

  /**
   * The status for a list of checks.
   *
   * :param checks: The checks.
   * :return: "passed" when all passed, else "failed".
   */
  static status(checks) {
    for (const check of checks) {
      if (!check.ok) {
        return "failed";
      }
    }
    return "passed";
  }

  /**
   * Find the partner call's end in the trace.
   *
   * :param evidence: The evidence.
   * :return: The end event, or null.
   */
  static callEnd(evidence) {
    for (const event of evidence.trace.remoteCall) {
      if (event.phase === "end") {
        return event;
      }
    }
    return null;
  }

  /**
   * The router's chat records, from one side or both.
   *
   * :param evidence: The evidence.
   * :param role: "caller", "partner", or null for both.
   * :return: The records.
   */
  static chats(evidence, role) {
    const found = [];
    for (const record of evidence.router) {
      if (record.kind === "chat" && (role === null || record.role === role)) {
        found.push(record);
      }
    }
    return found;
  }

  /**
   * The website_* tools offered in some chat requests.
   *
   * :param chats: Chat records.
   * :return: The tool names, once each.
   */
  static websiteTools(chats) {
    const names = [];
    for (const chat of chats) {
      for (const name of chat.tools || []) {
        if (name.startsWith("website_") && !names.includes(name)) {
          names.push(name);
        }
      }
    }
    return names;
  }

  /**
   * The requests to one host.
   *
   * :param evidence: The evidence.
   * :param host: The host, with its port.
   * :return: The request records.
   */
  static requestsTo(evidence, host) {
    const found = [];
    for (const request of evidence.requests) {
      if (request.host === host) {
        found.push(request);
      }
    }
    return found;
  }

  /**
   * C1, C2 and C4: an allowed call, with or without a visitor model.
   *
   * :param context: The direction context.
   * :param id: "C1", "C2" or "C4".
   * :param model: The visitor's model, or "" for none.
   */
  async caseAllowed(context, id, model) {
    // With no visitor model and one model on both sites, the case could not show which
    // site chose the partner's model, so serve the partner naming another one.
    let swapped = null;
    if (!model && context.partnerModel === context.callerModel) {
      swapped = await this.servePartnerOnOtherModel(context);
    }
    let evidence = null;
    try {
      evidence = await this.visitorTurn(context, model, "allow", context.callerUrl);
    } finally {
      if (swapped !== null) {
        await this.servePartnerAgain(context);
      }
    }
    const expectedModel = model || context.callerModel;
    const checks = this.allowedChecks(context, evidence, expectedModel);
    const end = LinkingCheck.callEnd(evidence);
    const notes = [
      `${model ? "visitor model" : "no visitor model"}; every model call expected on ${expectedModel}`,
      `consent to the partner's answer: ${end && evidence.timing.consentAnsweredAt ? `${end.wall - evidence.timing.consentAnsweredAt} ms` : "none"}`,
      `the partner served ${evidence.partnerLog.length} requests; the caller's own page had ${LinkingCheck.websiteTools(LinkingCheck.chats(evidence, "caller")).length} website_* tools; the partner's manifest lists ${context.partnerAgentTools}`,
    ];
    if (swapped !== null) {
      notes.push(`both sites name ${context.callerModel}, so the partner was served naming ${swapped}, to show which site chose the partner's model`);
    }
    // A note, not a check: for a partner whose bridge shares nothing with this caller, the
    // runtime shows "No actions exposed" here (runtime/index.js), which is on the upstream list.
    notes.push(`the calling page's action note after the call: "${evidence.actionStatusDetail}"`);
    notes.push(`the partner's bridge shares with this caller: ${context.shared.actions.join(", ") || "nothing"}`);
    await this.record(id, context.name, LinkingCheck.status(checks), checks, notes, evidence);
  }

  /**
   * The checks of an allowed call.
   *
   * :param context: The direction context.
   * :param evidence: The evidence.
   * :param expectedModel: The model every chat request should use.
   * :return: The checks.
   */
  allowedChecks(context, evidence, expectedModel) {
    const checks = [];
    const expect = LinkingCheck.expect;
    expect(checks, evidence.error === null, `the driver ran without error (${evidence.error})`);
    expect(checks, evidence.outcome === "ended", `the turn ended (${evidence.outcome})`);
    const end = LinkingCheck.callEnd(evidence);
    expect(checks, end !== null && end.status === "ok", "the partner ran");
    const ms = end !== null && evidence.timing.consentAnsweredAt !== null ? end.wall - evidence.timing.consentAnsweredAt : null;
    expect(checks, ms !== null && ms < 5000, `the partner answered under 5 s after consent (${ms} ms)`);
    expect(checks, evidence.cards === 1, `exactly one consent card (${evidence.cards})`);
    const card = evidence.cardTexts[0] || "";
    expect(checks, context.label !== "" && card.includes(context.label), `the card shows the label "${context.label}"`);
    expect(checks, card.includes(context.partnerHost), `the card shows ${context.partnerHost}`);
    expect(checks, context.spec.request.length < 140 && card.includes(context.spec.request), "the card shows the whole request");
    const bridge = `${context.partnerOrigin}/bridge/action-bridge.html`;
    let framed = false;
    for (const frame of evidence.frames) {
      if (frame.src === bridge && frame.sandbox === "allow-scripts allow-same-origin") {
        framed = true;
      }
    }
    expect(checks, framed, `the frame loaded ${bridge} with sandbox "allow-scripts allow-same-origin"`);
    const publicFiles = [
      "/agent-manifest.json",
      `/${context.partnerFile}`,
      "/links.json",
    ];
    const served = [];
    const other = [];
    for (const line of evidence.partnerLog) {
      served.push(line.path);
      // A bridge that shares actions also loads the site modules its bridge-actions.js
      // imports, but never the page or the files that start it.
      const siteModule = context.shared.module && line.path.endsWith(".js") && !LinkingCheck.PAGE_STARTERS.includes(line.path);
      if (!publicFiles.includes(line.path) && !line.path.startsWith("/bridge/") && !line.path.startsWith("/runtime/") && !siteModule) {
        other.push(line.path);
      }
    }
    expect(checks, other.length === 0, `the partner served only its public files, bridge/, runtime/ and the site modules its bridge imports (also: ${other.join(", ")})`);
    for (const file of publicFiles.concat(["/bridge/action-bridge.html", "/bridge/agent-manifest.json"])) {
      expect(checks, served.includes(file), `the partner served ${file}`);
    }
    let popup = false;
    for (const dialog of evidence.dialogs) {
      if (dialog.text.includes("Continue at")) {
        popup = true;
      }
    }
    expect(checks, !popup, "no \"Continue at\" dialog");
    const routerHost = `127.0.0.1:${LinkingCheck.ROUTER_PORT}`;
    const keyElsewhere = [];
    const chatsElsewhere = [];
    for (const request of evidence.requests) {
      // The caller's own host gets the key in the runtime's loopback cookie (runtime/byok.js).
      const allowedHost = request.host === routerHost || (request.host === context.callerHost && !request.keyIn.includes("authorization"));
      if (request.keyIn.length && !allowedHost) {
        keyElsewhere.push(`${request.method} ${request.url} [${request.keyIn.join(", ")}]`);
      }
      if (request.path.endsWith("/chat/completions") && request.host !== routerHost) {
        chatsElsewhere.push(request.url);
      }
    }
    expect(checks, keyElsewhere.length === 0, `only router requests carry the key (also: ${keyElsewhere.join("; ")})`);
    const partnerKey = [];
    for (const request of LinkingCheck.requestsTo(evidence, context.partnerHost)) {
      if (request.authorization || request.cookies.includes(LinkingCheck.COOKIE) || request.keyIn.length) {
        partnerKey.push(request.path);
      }
    }
    for (const line of evidence.partnerLog) {
      if (line.authorization || line.cookies.includes(LinkingCheck.COOKIE)) {
        partnerKey.push(line.path);
      }
    }
    expect(checks, partnerKey.length === 0, `no request to ${context.partnerHost} has Authorization or the ${LinkingCheck.COOKIE} cookie (${partnerKey.join(", ")})`);
    expect(checks, chatsElsewhere.length === 0, `every chat request went to the mock router (also: ${chatsElsewhere.join(", ")})`);
    const chats = LinkingCheck.chats(evidence, null);
    const models = [];
    let keyMissing = 0;
    for (const chat of chats) {
      if (!models.includes(chat.model)) {
        models.push(chat.model);
      }
      if (!chat.keyOk) {
        keyMissing += 1;
      }
    }
    expect(checks, chats.length >= 3 && models.length === 1 && models[0] === expectedModel, `every chat request used ${expectedModel} (${chats.length} requests: ${models.join(", ")})`);
    expect(checks, keyMissing === 0, "every chat request carried the visitor's key");
    const partnerChats = LinkingCheck.chats(evidence, "partner");
    expect(checks, partnerChats.length >= 1, "the partner made a model call");
    const partnerTools = LinkingCheck.websiteTools(partnerChats);
    const expected = context.shared.tools.join(", ") || "none";
    expect(checks, partnerTools.join(", ") === context.shared.tools.join(", "), `the partner was offered exactly the reads its site shares with this caller: ${expected} (got ${partnerTools.join(", ") || "none"})`);
    const flags = MockRouter.flags({
      websiteTools: context.shared.tools,
      noActionsNote: false,
    });
    const answer = evidence.finalAnswer || "";
    expect(checks, answer === `CALLER_FINAL: PARTNER_ANSWER: ${flags}`, `the partner's answer, with its website tools and no no-actions note, reached the caller ("${answer.slice(0, 200)}")`);
    return checks;
  }

  /**
   * C3: the visitor declines, and nothing at all goes to the partner.
   *
   * :param context: The direction context.
   */
  async caseDecline(context) {
    const evidence = await this.visitorTurn(context, LinkingCheck.VISITOR_MODEL, "decline", context.callerUrl);
    const checks = [];
    const expect = LinkingCheck.expect;
    expect(checks, evidence.error === null, `the driver ran without error (${evidence.error})`);
    expect(checks, evidence.outcome === "ended", `the turn ended (${evidence.outcome})`);
    expect(checks, evidence.cards === 1, `exactly one consent card (${evidence.cards})`);
    const toPartner = LinkingCheck.requestsTo(evidence, context.partnerHost);
    expect(checks, toPartner.length === 0 && evidence.partnerLog.length === 0, `no request at all to ${context.partnerHost} (browser ${toPartner.length}, server ${evidence.partnerLog.length})`);
    expect(checks, evidence.frames.length === 0 && evidence.polledFrames.length === 0, "no bridge frame");
    expect(checks, LinkingCheck.chats(evidence, "partner").length === 0, "the partner made no model call");
    const answer = evidence.finalAnswer || "";
    expect(checks, answer.startsWith(`CALLER_FINAL: The user declined to contact ${context.partnerHost}.`), `the caller said the visitor declined ("${answer.slice(0, 160)}")`);
    await this.record("C3", context.name, LinkingCheck.status(checks), checks, [], evidence);
  }

  /**
   * C9: the partner's agent calls the state read its site shares with the caller. The read
   * runs the partner's own code in a frame on the partner's origin, which fetches the
   * partner's page and parses it with the browser's DOMParser, and its result reaches the
   * partner's agent and then the caller.
   *
   * :param context: The direction context.
   */
  async casePartnerRead(context) {
    const tool = LinkingCheck.STATE_READS[context.partnerRole];
    this.router.read(tool, {});
    let evidence = null;
    try {
      evidence = await this.visitorTurn(context, LinkingCheck.VISITOR_MODEL, "allow", context.callerUrl);
    } finally {
      this.router.read(null, null);
    }
    const checks = [];
    const expect = LinkingCheck.expect;
    expect(checks, evidence.error === null, `the driver ran without error (${evidence.error})`);
    expect(checks, evidence.outcome === "ended", `the turn ended (${evidence.outcome})`);
    expect(checks, evidence.cards === 1, `exactly one consent card (${evidence.cards})`);
    let bridgePages = 0;
    const served = [];
    for (const line of evidence.partnerLog) {
      served.push(line.path);
      if (line.path === "/bridge/action-bridge.html") {
        bridgePages += 1;
      }
    }
    expect(checks, bridgePages >= 2, `the partner served its bridge page for the catalog and again for the read (${bridgePages} times)`);
    expect(checks, served.includes("/bridge/bridge-actions.js"), "the partner served /bridge/bridge-actions.js");
    expect(checks, served.includes("/index.html"), "the bridge fetched the partner's page for its facts");
    let popup = false;
    for (const dialog of evidence.dialogs) {
      if (dialog.text.includes("Continue at")) {
        popup = true;
      }
    }
    expect(checks, !popup, "no \"Continue at\" dialog: a read needs no window");
    let receipt = null;
    for (const chat of LinkingCheck.chats(evidence, "partner")) {
      if (chat.lastToolResult) {
        try {
          receipt = JSON.parse(chat.lastToolResult);
        } catch (error) {
          receipt = null;
        }
      }
    }
    expect(checks, receipt !== null && receipt.status === "succeeded", `the read succeeded (${receipt === null ? "no result" : receipt.status})`);
    const facts = receipt !== null && receipt.result ? receipt.result.pageFacts || {} : {};
    let texts = 0;
    const misplaced = [];
    for (const fact of Object.values(facts)) {
      if (fact && fact.text) {
        texts += 1;
      }
      for (const link of (fact && fact.links) || []) {
        // The base element makes a parsed page's links resolve against the page, not the frame.
        if (String(link.href).includes("/bridge/")) {
          misplaced.push(link.href);
        }
      }
    }
    expect(checks, texts > 0, `the result has the page's facts with their text (${texts} of ${Object.keys(facts).length})`);
    expect(checks, misplaced.length === 0, `no fact link points into the bridge folder (${misplaced.join(", ")})`);
    const answer = evidence.finalAnswer || "";
    expect(checks, answer.startsWith(`CALLER_FINAL: PARTNER_ANSWER: ${tool} said status succeeded; result keys `) && answer.includes("pageFacts"), `the read's result reached the caller ("${answer.slice(0, 200)}")`);
    const partnerKey = [];
    for (const line of evidence.partnerLog) {
      if (line.authorization || line.cookies.includes(LinkingCheck.COOKIE)) {
        partnerKey.push(line.path);
      }
    }
    expect(checks, partnerKey.length === 0, `no request to ${context.partnerHost} has Authorization or the ${LinkingCheck.COOKIE} cookie (${partnerKey.join(", ")})`);
    const notes = [
      `the partner's agent called ${tool}; the partner served ${served.length} requests`,
    ];
    await this.record("C9", context.name, LinkingCheck.status(checks), checks, notes, evidence);
  }

  /**
   * A date some days from today, in this machine's time zone, as YYYY-MM-DD.
   *
   * :param days: How many days ahead.
   * :return: The date.
   */
  static daysAhead(days) {
    const date = new Date();
    date.setDate(date.getDate() + days);
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${date.getFullYear()}-${month}-${day}`;
  }

  /**
   * C10 and C11: the partner's agent calls the write its bridge shares with the calling
   * site. The chat asks before the partner's window opens, and the page shows no dialog
   * of its own. In the window the visitor types their details and submits (C10) or
   * cancels (C11). The details never reach a model, and the result reaches the caller.
   *
   * :param context: The direction context.
   * :param submit: True to submit the window's form, false to cancel it.
   */
  async casePartnerWrite(context, submit) {
    const write = LinkingCheck.WRITES[context.partnerRole];
    const args = Object.assign({}, write.args);
    if (args.date === "") {
      args.date = LinkingCheck.daysAhead(3);
    }
    const typed = [];
    for (const value of Object.values(write.fields)) {
      // The pickup or delivery choice is no personal detail.
      if (value && value !== "delivery") {
        typed.push(value);
      }
    }
    this.router.read(write.tool, args);
    this.router.watch(typed);
    let evidence = null;
    try {
      evidence = await this.visitorTurn(context, LinkingCheck.VISITOR_MODEL, "allow", context.callerUrl, {
        origin: context.partnerOrigin,
        fields: write.fields,
        submit: submit,
      });
    } finally {
      this.router.read(null, null);
      this.router.watch([]);
    }
    const checks = [];
    const expect = LinkingCheck.expect;
    expect(checks, evidence.error === null, `the driver ran without error (${evidence.error})`);
    expect(checks, evidence.outcome === "ended", `the turn ended (${evidence.outcome})`);
    expect(checks, evidence.cards === 1, `exactly one consent card (${evidence.cards})`);
    const prompt = evidence.windowPrompts[0] || "";
    expect(checks, evidence.windowPrompts.length === 1 && prompt.includes(`Open ${context.label}`), `one chat prompt to open ${context.label}'s window ("${prompt.replace(/\s+/g, " ").slice(0, 160)}")`);
    expect(checks, evidence.dialogs.length === 0, `the calling page showed no dialog of its own (${evidence.dialogs.length})`);
    const window = evidence.partnerWindow;
    expect(checks, String(window.url).startsWith(`${context.partnerOrigin}/bridge/action-bridge.html`), `the window opened on the partner's bridge page (${window.url})`);
    expect(checks, window.acted, `the window showed its form and the check ${submit ? "submitted" : "cancelled"} it`);
    let receipt = null;
    for (const chat of LinkingCheck.chats(evidence, "partner")) {
      if (chat.lastToolResult) {
        try {
          receipt = JSON.parse(chat.lastToolResult);
        } catch (error) {
          receipt = null;
        }
      }
    }
    const result = receipt !== null && receipt.result ? receipt.result : {};
    expect(checks, receipt !== null && receipt.status === "succeeded", `the write's receipt says succeeded (${receipt === null ? "no result" : receipt.status})`);
    if (submit && write.id === null) {
      // The code is private: the chat's note shows it to the visitor, and the result the
      // partner's model read has none.
      const note = evidence.privateNotes.join("\n");
      const code = (note.match(/HT-[A-Z0-9]{4}/) || [""])[0];
      expect(checks, result.ok === true && note.includes(`${write.privateKey}: ${code}`) && code !== "", `the chat's private note shows the ${write.privateKey.toLowerCase()} ("${note.replace(/\s+/g, " ")}")`);
      expect(checks, code !== "" && !JSON.stringify(result).includes(code), "the result the partner's model read has no code");
      expect(checks, JSON.stringify(Object.keys(result)) === JSON.stringify(write.resultKeys), `the result has only ${write.resultKeys.join(", ")} (${Object.keys(result).join(", ")})`);
    } else if (submit) {
      expect(checks, result.ok === true && typeof result[write.id] === "string" && result[write.id].length > 0, `the result has ${write.id} ${result[write.id]}`);
      expect(checks, JSON.stringify(Object.keys(result)) === JSON.stringify(write.resultKeys), `the result has only ${write.resultKeys.join(", ")} (${Object.keys(result).join(", ")})`);
    } else {
      expect(checks, result.ok === false && /cancelled/.test(String(result.reason)), `the result says the visitor cancelled (${result.reason})`);
    }
    const seen = [];
    for (const record of evidence.router) {
      for (const text of record.watchedSeen || []) {
        seen.push(`${record.role}: ${text}`);
      }
    }
    expect(checks, seen.length === 0, `no model request held a detail typed in the window (${seen.join("; ")})`);
    const answer = evidence.finalAnswer || "";
    expect(checks, answer.startsWith(`CALLER_FINAL: PARTNER_ANSWER: ${write.tool} said status succeeded`), `the write's result reached the caller ("${answer.slice(0, 200)}")`);
    const notes = [
      `the partner's agent called ${write.tool}; the window ${submit ? "booked or ordered" : "was cancelled"}`,
    ];
    await this.record(submit ? "C10" : "C11", context.name, LinkingCheck.status(checks), checks, notes, evidence);
  }

  /**
   * C12: a booking code stays private over two turns of one chat. The tour site's agent
   * books, and the code comes back as private context (sly_data): the chat shows it to
   * the visitor, and the result the agents read has none. In the next turn the agent
   * cancels with no arguments. The code goes to the tour site's window as sly_data, and
   * the visitor types their last name there. The code did not change, so the chat shows
   * no new note. No model request in either turn holds the code or a detail typed in a
   * window.
   *
   * :param context: The direction context.
   */
  async casePrivateCode(context) {
    const write = LinkingCheck.WRITES[context.partnerRole];
    const words = LinkingCheck.PRIVATE_CODE;
    const args = Object.assign({}, write.args);
    args.date = LinkingCheck.daysAhead(3);
    const typed = Object.values(write.fields);
    const shots = path.join(this.out, "cases");
    const since = Date.now();
    const run = new LinkCallRun(this.client, LinkingCheck.KEY);
    let error = null;
    let booked = null;
    let cancelled = null;
    this.router.aim(context.tool, null);
    this.router.watch(typed);
    this.router.keep(true);
    try {
      await run.open(context.callerUrl);
      await run.applySetup(`http://127.0.0.1:${LinkingCheck.ROUTER_PORT}/v1`, LinkingCheck.VISITOR_MODEL);
      this.router.use(words.book, 1);
      this.router.read(write.tool, args);
      await run.turn(words.bookMessage, "allow", LinkingCheck.TURN_TIMEOUT_MS, {
        origin: context.partnerOrigin,
        fields: write.fields,
        submit: true,
        screenshot: path.join(shots, `C12-${context.name}-1-booking-window.png`),
      });
      await run.finish();
      booked = run.evidence();
      await run.screenshot(run.page, path.join(shots, `C12-${context.name}-2-chat-after-booking.png`));
      run.nextWindow();
      this.router.use(words.cancel, 1);
      this.router.read(words.tool, {});
      await run.turn(words.cancelMessage, "allow", LinkingCheck.TURN_TIMEOUT_MS, {
        origin: context.partnerOrigin,
        fields: {
          lastName: write.fields.lastName,
        },
        submit: true,
        screenshot: path.join(shots, `C12-${context.name}-3-cancel-window.png`),
      });
      await run.finish();
      cancelled = run.evidence();
      await run.screenshot(run.page, path.join(shots, `C12-${context.name}-4-chat-after-cancel.png`));
    } catch (caught) {
      error = String(caught.message || caught);
    } finally {
      await run.close();
      this.router.read(null, null);
      this.router.watch([]);
    }
    const bodies = this.router.bodies;
    this.router.keep(false);
    const records = this.routerSince(since);
    const partnerLog = await this.serverLog(context.partnerRole, since);
    const checks = [];
    const expect = LinkingCheck.expect;
    expect(checks, error === null, `the driver ran without error (${error})`);
    expect(checks, booked !== null && booked.outcome === "ended", `the booking turn ended (${booked?.outcome})`);
    expect(checks, cancelled !== null && cancelled.outcome === "ended", `the cancel turn ended (${cancelled?.outcome})`);
    // The receipts the partner's model read, by action name.
    const receipts = {};
    for (const record of records) {
      if (record.kind === "chat" && record.role === "partner" && record.lastToolResult) {
        try {
          const receipt = JSON.parse(record.lastToolResult);
          receipts[String(receipt.action).split("#").pop()] = receipt;
        } catch (caught) {
          // Not a website tool's receipt.
        }
      }
    }
    const booking = receipts.book_departure || null;
    const cancel = receipts.cancel_tour_booking || null;
    const afterBooking = booked === null ? "" : booked.privateNotes.join("\n");
    const code = (afterBooking.match(/HT-[A-Z0-9]{4}/) || [""])[0];
    expect(checks, booking !== null && booking.status === "succeeded" && booking.result.ok === true, `the booking's receipt says succeeded (${booking?.status})`);
    expect(checks, code !== "" && afterBooking.includes(`Tour code: ${code}`) && afterBooking.includes("The assistant can't see this"), `after the booking, the chat's private note shows the code ("${afterBooking.replace(/\s+/g, " ")}")`);
    expect(checks, booking !== null && code !== "" && !JSON.stringify(booking).includes(code), "the booking's result, which the tour site's model read, has no code");
    expect(checks, booked !== null && !String(booked.finalAnswer).includes(code) && String(booked.finalAnswer).startsWith(`CALLER_FINAL: PARTNER_ANSWER: ${write.tool} said status succeeded`), `the booking reached the guesthouse's answer without the code ("${String(booked?.finalAnswer).slice(0, 160)}")`);
    const cancelWindow = cancelled === null ? "" : String(cancelled.partnerWindow.text);
    expect(checks, cancelled !== null && String(cancelled.partnerWindow.url).startsWith(`${context.partnerOrigin}/bridge/action-bridge.html`), `the cancel opened the tour site's bridge page (${cancelled?.partnerWindow.url})`);
    expect(checks, code !== "" && cancelWindow.includes(code), "the cancel window on the tour site got the code as sly_data and showed it to the visitor");
    expect(checks, cancel !== null && cancel.status === "succeeded" && cancel.result.ok === true && cancel.result.status === "cancelled", `the cancel's receipt says cancelled (${cancel === null ? "no receipt" : JSON.stringify(cancel.result).slice(0, 160)})`);
    const notesAfterCancel = cancelled === null ? -1 : cancelled.privateNotes.length;
    expect(checks, booked !== null && notesAfterCancel === booked.privateNotes.length, `after the cancel, the chat shows no new private note (${notesAfterCancel} notes, ${booked?.privateNotes.length} after the booking)`);
    expect(checks, cancelled !== null && String(cancelled.finalAnswer).startsWith(`CALLER_FINAL: PARTNER_ANSWER: ${words.tool} said status succeeded`), `the cancel reached the guesthouse's answer ("${String(cancelled?.finalAnswer).slice(0, 160)}")`);
    let holding = 0;
    for (const body of bodies) {
      if (code !== "" && body.includes(code)) {
        holding += 1;
      }
    }
    expect(checks, code !== "" && bodies.length > 0 && holding === 0, `no model request held the code (${holding} of ${bodies.length})`);
    const seen = [];
    for (const record of records) {
      for (const text of record.watchedSeen || []) {
        seen.push(`${record.role}: ${text}`);
      }
    }
    expect(checks, seen.length === 0, `no model request held a detail typed in a window (${seen.join("; ")})`);
    const cards = cancelled === null ? [] : cancelled.cardTexts;
    expect(checks, cards.length === 2 && !cards.join("\n").includes(code), `one consent card per turn, neither with the code (${cards.length})`);
    expect(checks, code !== "" && !JSON.stringify(partnerLog).includes(code), "no request to the tour site's server carried the code");
    const notes = [
      `code ${code || "(none)"}: kept as sly_data by the guesthouse's chat; ${bodies.length} model requests searched`,
      `screenshots: ${shots}/C12-${context.name}-*.png`,
    ];
    await this.record("C12", context.name, LinkingCheck.status(checks), checks, notes, {
      booked: booked,
      cancelled: cancelled,
      router: records,
    });
  }

  /**
   * C7: the caller opened under the partner's host name. Reports whether the runtime's
   * key cookie reached the partner's host. It never fails the run.
   *
   * :param context: The direction context.
   */
  async caseSameHost(context) {
    const callerBind = LinkingCheck.SITES[context.callerRole].bind;
    const partnerBind = LinkingCheck.SITES[context.partnerRole].bind;
    if (callerBind !== partnerBind) {
      // The caller's server cannot answer under a host name on another address.
      await this.record("C7", context.name, "skipped", [], [`the caller's server listens on ${callerBind} and the partner's on ${partnerBind}`]);
      return;
    }
    const url = `http://${context.partnerHostname}:${context.callerPort}/`;
    const evidence = await this.visitorTurn(context, LinkingCheck.VISITOR_MODEL, "allow", url);
    let browserCookie = 0;
    let browserKey = 0;
    for (const request of LinkingCheck.requestsTo(evidence, context.partnerHost)) {
      if (request.cookies.includes(LinkingCheck.COOKIE)) {
        browserCookie += 1;
      }
      if (request.keyIn.includes("cookie")) {
        browserKey += 1;
      }
    }
    let serverCookie = 0;
    for (const line of evidence.partnerLog) {
      if (line.cookies.includes(LinkingCheck.COOKIE)) {
        serverCookie += 1;
      }
    }
    const end = LinkingCheck.callEnd(evidence);
    const notes = [
      `caller opened at ${url}; the partner ${end !== null && end.status === "ok" ? "ran" : "did not run"}`,
      `the ${LinkingCheck.COOKIE} cookie reached ${context.partnerHost}: ${serverCookie > 0 || browserCookie > 0 ? "yes" : "no"} (server log ${serverCookie} of ${evidence.partnerLog.length} requests, browser ${browserCookie}; with the key in it: ${browserKey})`,
    ];
    await this.record("C7", context.name, "info", [], notes, evidence);
  }

  /**
   * C5: a site's own page, with no key. The keyless read check succeeds, and the status
   * line counts the site's actions.
   *
   * :param role: The site's role.
   */
  async caseOwnPage(role) {
    const site = LinkingCheck.SITES[role];
    const url = `http://${site.host}:${site.port}/`;
    const manifest = JSON.parse(await readFile(path.join(this.served[role], "agent-manifest.json"), "utf8"));
    const agentTools = (manifest.actions || {}).agentTools || [];
    const run = new LinkCallRun(this.client, LinkingCheck.KEY);
    let result = null;
    let error = null;
    try {
      await run.open(url);
      await run.waitFor(PageScripts.ready(), 20000, "the runtime to boot");
      result = JSON.parse(await run.evaluate(PageScripts.readCheck(agentTools)));
    } catch (caught) {
      error = String(caught.message || caught);
    } finally {
      await run.close();
    }
    const checks = [];
    const expect = LinkingCheck.expect;
    expect(checks, error === null, `the page booted and ran the check (${error})`);
    const registered = result === null ? [] : result.registered;
    // A name the page does not register may be an action only the site's bridge shares,
    // such as a booking that runs in the site's own window.
    const bridgeOnly = await LinkingCheck.bridgeActionNames(this.served[role]);
    const missing = [];
    for (const name of agentTools) {
      if (!registered.includes(name) && !bridgeOnly.includes(name)) {
        missing.push(name);
      }
    }
    expect(checks, result !== null && result.status === "succeeded", `the keyless read check returned succeeded (${result === null ? "no result" : `${result.action}: ${result.status}`})`);
    expect(checks, registered.length >= 1 && result.summary === `${registered.length} website actions connected`, `the status shows "${registered.length} website actions connected" ("${result === null ? "" : result.summary}")`);
    expect(checks, missing.length === 0, `every agentTools action is registered on the page or shared by the bridge (missing: ${missing.join(", ")})`);
    const evidence = run.evidence();
    evidence.readCheck = result;
    await this.record("C5", role, LinkingCheck.status(checks), checks, [], evidence);
  }

  /**
   * C6: a site's bridge page opened directly says to open it through an agent action,
   * loads none of the site's own code, and logs no error.
   *
   * :param role: The site's role.
   */
  async caseBridgePage(role) {
    const site = LinkingCheck.SITES[role];
    const url = `http://${site.host}:${site.port}/bridge/action-bridge.html`;
    const since = Date.now();
    const run = new LinkCallRun(this.client, LinkingCheck.KEY);
    let body = null;
    let error = null;
    try {
      await run.open(url);
      body = await run.waitFor(PageScripts.bodyText(), 10000, "the bridge page's text");
      // Let late console lines arrive.
      await LinkingCheck.sleep(500);
    } catch (caught) {
      error = String(caught.message || caught);
    } finally {
      await run.close();
    }
    const evidence = run.evidence();
    evidence.body = body;
    evidence.serverLog = await this.serverLog(role, since);
    const checks = [];
    const expect = LinkingCheck.expect;
    expect(checks, error === null, `the page loaded (${error})`);
    expect(checks, body === "Open this page through an agent action.", `the body reads "Open this page through an agent action." ("${body}")`);
    const errors = [];
    for (const entry of evidence.console) {
      const isError = entry.type === "error" || entry.type === "exception" || entry.type === "assert" || entry.type === "log-error";
      // Chrome asks for /favicon.ico for every page it opens. The bridge page names no icon.
      const favicon = entry.type === "log-error" && String(entry.url || "").endsWith("/favicon.ico");
      if (isError && !favicon) {
        errors.push(entry.text);
      }
    }
    expect(checks, errors.length === 0, `the console has no errors (${errors.join("; ")})`);
    const siteCode = [];
    const pageFiles = [];
    for (const line of evidence.serverLog) {
      if (!line.path.startsWith("/bridge/") && !line.path.startsWith("/runtime/") && line.path !== "/favicon.ico") {
        siteCode.push(line.path);
        // The site modules bridge-actions.js imports are fine. The page, and the files
        // that start it, are not: the bridge frame has none of the page's elements.
        if (!line.path.endsWith(".js") || LinkingCheck.PAGE_STARTERS.includes(line.path)) {
          pageFiles.push(line.path);
        }
      }
    }
    expect(checks, pageFiles.length === 0, `the bridge loaded none of the page or the files that start it (${pageFiles.join(", ")})`);
    const notes = [
      `site modules the bridge loaded: ${siteCode.join(", ") || "none"}`,
    ];
    await this.record("C6", role, LinkingCheck.status(checks), checks, notes, evidence);
  }

  /**
   * Serve a copy of the partner whose network names another model than the calling site.
   *
   * :param context: The direction context.
   * :return: The model the copy names.
   * :raises Error: When the partner's server does not start.
   */
  async servePartnerOnOtherModel(context) {
    const other = context.callerModel === "gpt-4o-mini" ? "gpt-4.1-nano" : "gpt-4o-mini";
    const copy = path.join(this.out, "sites", `${context.partnerRole}_other_model`);
    await cp(this.served[context.partnerRole], copy, {recursive: true});
    const file = path.join(copy, context.partnerFile);
    const config = JSON.parse(await readFile(file, "utf8"));
    config.llm_config = {model_name: other};
    // An agent's own llm_config would win over the network's.
    for (const agent of config.tools || []) {
      delete agent.llm_config;
    }
    await writeFile(file, `${JSON.stringify(config, null, 2)}\n`);
    await LinkingCheck.stopChild(this.servers.get(context.partnerRole));
    await this.startServer(context.partnerRole, copy);
    return other;
  }

  /**
   * Serve the partner's own folder again, after a case that served a copy.
   *
   * :param context: The direction context.
   * :raises Error: When the partner's server does not start.
   */
  async servePartnerAgain(context) {
    await LinkingCheck.stopChild(this.servers.get(context.partnerRole));
    await this.startServer(context.partnerRole, this.served[context.partnerRole]);
  }

  /**
   * C8: the partner served without its bridge. Reports the 10-second wait and the popup
   * offer that follow. It never fails the run.
   *
   * :param context: The direction context.
   */
  async caseNoBridge(context) {
    const copy = path.join(this.out, "sites", `${context.partnerRole}_no_bridge`);
    await cp(this.served[context.partnerRole], copy, {recursive: true});
    await rm(path.join(copy, "bridge"), {
      recursive: true,
      force: true,
    });
    const manifest = JSON.parse(await readFile(path.join(copy, "agent-manifest.json"), "utf8"));
    if (manifest.actions) {
      delete manifest.actions.bridge;
    }
    await writeFile(path.join(copy, "agent-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    await LinkingCheck.stopChild(this.servers.get(context.partnerRole));
    await this.startServer(context.partnerRole, copy);
    const evidence = await this.visitorTurn(context, LinkingCheck.VISITOR_MODEL, "allow", context.callerUrl);
    let popupAt = null;
    for (const dialog of evidence.dialogs) {
      if (popupAt === null && dialog.text.includes("Continue at")) {
        popupAt = dialog.at;
      }
    }
    const waited = popupAt !== null && evidence.timing.consentAnsweredAt !== null ? popupAt - evidence.timing.consentAnsweredAt : null;
    const notes = [
      `"Continue at" dialog: ${popupAt === null ? "no" : `yes, ${waited} ms after consent`}`,
      `the partner ${LinkingCheck.chats(evidence, "partner").length ? "ran" : "never ran"}; final answer: "${String(evidence.finalAnswer || "").slice(0, 160)}"`,
    ];
    await this.record("C8", context.name, "info", [], notes, evidence);
  }

  /**
   * Write the report and the summary, check the output for the key, and choose the exit code.
   *
   * :param setupError: The error that stopped the run, or null.
   * :return: The exit code.
   */
  async finishReport(setupError) {
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    let info = 0;
    for (const result of this.results) {
      if (result.status === "passed") {
        passed += 1;
      } else if (result.status === "failed") {
        failed += 1;
      } else if (result.status === "skipped") {
        skipped += 1;
      } else {
        info += 1;
      }
    }
    this.say(`${passed} passed, ${failed} failed, ${skipped} skipped, ${info} for information.`);
    const report = {
      options: this.options,
      served: this.served,
      setupError: setupError,
      results: this.results,
    };
    await writeFile(path.join(this.out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
    await writeFile(path.join(this.out, "logs", "router.jsonl"), LinkingCheck.jsonLines(this.router === null ? [] : this.router.records));
    const leaks = await LinkingCheck.filesWithKey(this.out);
    if (leaks.length) {
      this.say(`ERROR: the key appears in ${leaks.join(", ")}`);
    }
    this.say(`Report: ${path.join(this.out, "report.json")}`);
    await writeFile(path.join(this.out, "summary.txt"), `${this.lines.join("\n")}\n`);
    if (setupError !== null) {
      return 2;
    }
    return failed || leaks.length ? 1 : 0;
  }

  /**
   * Write records as JSON lines.
   *
   * :param records: The records.
   * :return: The text.
   */
  static jsonLines(records) {
    let text = "";
    for (const record of records) {
      text += `${JSON.stringify(record)}\n`;
    }
    return text;
  }

  /**
   * List the files under a folder that hold the key. The served site copies are skipped:
   * they are the sites' own files.
   *
   * :param folder: The output folder.
   * :return: The paths.
   */
  static async filesWithKey(folder) {
    const found = [];
    const entries = await readdir(folder, {
      recursive: true,
      withFileTypes: true,
    });
    for (const entry of entries) {
      const file = path.join(entry.parentPath, entry.name);
      if (!entry.isFile() || file.startsWith(path.join(folder, "sites"))) {
        continue;
      }
      const text = await readFile(file, "utf8");
      if (text.includes(LinkingCheck.KEY) || text.includes(encodeURIComponent(LinkingCheck.KEY))) {
        found.push(file);
      }
    }
    return found;
  }
}

process.exitCode = await LinkingCheck.main(process.argv.slice(2));
