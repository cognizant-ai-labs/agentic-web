// Build the three linked Marrow Point sites for their public HTTPS origins.
import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const sites = [
  {
    folder: "marrow_point_pizza_agentified",
    network: "little_oven_pizza",
    local: "http://[::1]:8083",
    placeholder: "https://littleoven.example.com",
    host: "pizza.wwaw.org",
    pages: ["script.js"],
    bridge: ["bridge-actions.js", "order-window.js"],
  },
  {
    folder: "guesthouse_agentified",
    network: "tidewhistle_guesthouse",
    local: "http://127.0.0.1:8080",
    placeholder: "https://tidewhistle.example.com",
    host: "guesthouse.wwaw.org",
    pages: ["policies.html", "js"],
    bridge: ["bridge-actions.js"],
  },
  {
    folder: "harbor_tours_agentified",
    network: "marrow_point_harbor_tours",
    local: "http://localhost:8081",
    placeholder: "https://harbortours.example.com",
    host: "harbor.wwaw.org",
    pages: ["policies.html", "js"],
    bridge: ["bridge-actions.js", "booking-window.js", "cancel-window.js", "saved-trips.js"],
  },
];

const sharedFiles = ["chat-follow.js", "favicon.svg", "fonts", "img", "links.json", "runtime", "site-actions.js", "site.js", "styles.css"];
const builder = path.resolve(import.meta.dirname, "../skills/agentify-website/scripts/build_network.mjs");

function deploymentHeaders(network) {
  const publicFiles = [
    "/agent-manifest.json",
    `/${network}.network.json`,
    "/links.json",
    "/agent-mcp.json",
    "/.well-known/nsdeploy.json",
    "/.well-known/nsdeploy-agent.json",
  ];
  return publicFiles.map(file => `${file}\n  Access-Control-Allow-Origin: *\n`).join("") +
    "/runtime/sandbox-worker.js\n" +
    "  Content-Security-Policy: default-src 'none'; script-src blob:; connect-src 'none'; worker-src 'none'\n";
}

async function buildSite(output, site) {
  const source = path.join(import.meta.dirname, site.folder);
  const target = path.join(output, site.host);
  await mkdir(target);
  await mkdir(path.join(target, "bridge"));

  const hocon = `${site.network}.hocon`;
  const manifest = "agent-manifest.json";
  const bridgeFiles = site.bridge.map(file => `bridge/${file}`);
  await Promise.all([
    ...[...sharedFiles, ...site.pages].map(file => cp(path.join(source, file), path.join(target, file), { recursive: true })),
    ...["index.html", manifest, hocon, ...bridgeFiles].map(async file => {
      let contents = await readFile(path.join(source, file), "utf8");
      for (const peer of sites) {
        const origin = `https://${peer.host}`;
        contents = contents.replaceAll(peer.local, origin).replaceAll(peer.placeholder, origin);
      }
      await writeFile(path.join(target, file), contents);
    }),
  ]);

  execFileSync(process.execPath, [builder, path.join(target, hocon), "--manifest", path.join(target, manifest)], { stdio: "inherit" });
  await rm(path.join(target, hocon));
  await writeFile(path.join(target, "_headers"), deploymentHeaders(site.network));
}

const [destination, ...extra] = process.argv.slice(2);
if (!destination || extra.length) {
  console.error("Usage: node examples/build_marrow_point_deployment.mjs <new-output-directory>");
  process.exitCode = 2;
} else {
  const output = path.resolve(destination);
  try {
    await mkdir(output);
    for (const site of sites) {
      await buildSite(output, site);
    }
    console.log(`Marrow Point site roots are ready in ${output}`);
  } catch (error) {
    console.error(`Deployment build failed: ${error.message}`);
    process.exitCode = 1;
  }
}
