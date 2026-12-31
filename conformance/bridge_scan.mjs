// Reads an action bridge page and the scripts it loads, as text, to see whether it speaks
// the reference runtime's bridge protocol. Nothing it reads is run.

/**
 * Says whether a site's action bridge would answer the reference runtime.
 *
 * A calling site's runtime opens the bridge page in a hidden frame and waits 10 seconds for
 * a "ready" message of its protocol. When none comes, it asks its visitor to open the site
 * in a window before it can go on. The scan looks for the protocol's name in the page and
 * in the scripts it loads, following relative imports. It gives "no" only when it read
 * every script, so a script it could not read or follow, such as a package from a CDN,
 * gives "unknown", never a false "no".
 */
export class BridgeScan {
  /**
   * The protocol name of the reference runtime's bridge, from runtime/action-transport.js.
   * A test checks that the runtime still uses it.
   */
  static PROTOCOL = "nsdeploy-actions-v1";

  /**
   * The most scripts one scan reads.
   */
  static MAX_SCRIPTS = 12;

  /**
   * How many levels of imports one scan follows below the page.
   */
  static MAX_DEPTH = 3;

  /**
   * Finds a script element's src.
   */
  static SCRIPT_SRC = /<script\b[^>]*\bsrc\s*=\s*(?:["']([^"']+)["']|([^\s"'=<>`]+))/gi;

  /**
   * Finds a relative static import or re-export, such as import { a } from "./a.js".
   */
  static RELATIVE_IMPORT = /\b(?:import|export)(?=[\s{*])[^"'`;]*?\bfrom\s*["'`](\.{1,2}\/[^"'`]+)["'`]|\bimport\s*["'`](\.{1,2}\/[^"'`]+)["'`]/g;

  /**
   * Finds a module reference the scan does not follow: a package name, a full URL, or
   * import().
   */
  static UNFOLLOWED = /\b(?:import|export)(?=[\s{*])[^"'`;]*?\bfrom\s*["'`](?!\.{1,2}\/)|\bimport\s*["'`](?!\.{1,2}\/)|\bimport\s*\(/;

  /**
   * Scan a bridge page and the scripts it loads.
   *
   * :param pageUrl: The bridge page's URL.
   * :param get: An async function from a URL to {ok, url, text}: ok is true when the
   *   whole file was read, and url is its final URL.
   * :return: "yes" when the page or a script names the protocol, "no" when the scan read
   *   the page and every script it loads and none does, else "unknown".
   */
  static async scan(pageUrl, get) {
    const page = await get(pageUrl);
    if (!page.ok) {
      return "unknown";
    }
    if (page.text.includes(BridgeScan.PROTOCOL)) {
      return "yes";
    }
    let unread = BridgeScan.UNFOLLOWED.test(page.text);
    let next = [];
    for (const match of page.text.matchAll(BridgeScan.SCRIPT_SRC)) {
      next.push(BridgeScan.resolve(match[1] ?? match[2], page.url));
    }
    next.push(...BridgeScan.imports(page.text, page.url));
    const seen = new Set();
    for (let depth = 0; depth <= BridgeScan.MAX_DEPTH && next.length; depth += 1) {
      const found = [];
      for (const url of next) {
        if (url === null) {
          unread = true;
          continue;
        }
        if (seen.has(url)) {
          continue;
        }
        if (seen.size >= BridgeScan.MAX_SCRIPTS) {
          return "unknown";
        }
        seen.add(url);
        const script = await get(url);
        if (!script.ok) {
          unread = true;
          continue;
        }
        if (script.text.includes(BridgeScan.PROTOCOL)) {
          return "yes";
        }
        unread = unread || BridgeScan.UNFOLLOWED.test(script.text);
        found.push(...BridgeScan.imports(script.text, script.url));
      }
      next = found;
    }
    if (unread || next.some((url) => !seen.has(url))) {
      return "unknown";
    }
    return "no";
  }

  /**
   * Return the relative imports of a script, as full URLs.
   *
   * :param text: The script or page.
   * :param base: The URL it was read from.
   * :return: The URLs, with null for one that does not resolve.
   */
  static imports(text, base) {
    const urls = [];
    for (const match of text.matchAll(BridgeScan.RELATIVE_IMPORT)) {
      urls.push(BridgeScan.resolve(match[1] || match[2], base));
    }
    return urls;
  }

  /**
   * Resolve a reference against a URL.
   *
   * :param ref: The reference.
   * :param base: The URL it appears in.
   * :return: The full URL, or null when it does not resolve.
   */
  static resolve(ref, base) {
    try {
      return new URL(ref, base).href;
    } catch (error) {
      return null;
    }
  }
}
