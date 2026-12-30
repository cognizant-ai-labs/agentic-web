// action-notice.js: the notice the chat shows before a website_* write runs.
//
// Spec section 3.1 ("Handle local site actions") says the runtime shows the user the
// destination and arguments before a write or irreversible operation. An irreversible
// action already opens the confirmation dialog. A write runs at once, so ui.js gives
// runner.js this notice instead: an entry in the chat that says which action runs, on
// which site, with which arguments, before it runs, and then its outcome. The entry stays
// in the chat. It is a notice, not a question: the visitor can undo a write on the page.
// It builds its elements with textContent only, so no argument is read as HTML.

/**
 * Shows one write in the chat before it runs, then its outcome.
 */
export class ActionNotice {
  /**
   * The words for each outcome, by kind: the entry's title and its outcome line.
   */
  static WORDS = {
    running: ["The assistant is changing this page", "Running…"],
    done: ["The assistant changed this page", "Done."],
    refused: ["The site refused this change", "Nothing changed: "],
    unknown: ["This change may or may not have happened", "Check the page before trying again: "],
    notRun: ["This change did not run", "Nothing changed."],
  };

  /**
   * Add the notice for one write to the chat, before the write runs.
   *
   * :param msgs: The chat's message list (#ns-msgs).
   * :param item: The write: {action, origin, effect, arguments}.
   * :return: {element, done}: the entry, and done(receipt), which writes the outcome.
   */
  static show(msgs, item) {
    const doc = msgs.ownerDocument || document;
    const element = doc.createElement("div");
    element.className = "ns-msg bot ns-action-notice";
    element.dataset.action = item.action;
    const title = doc.createElement("div");
    title.className = "ns-action-notice-title";
    const where = doc.createElement("div");
    where.className = "ns-action-notice-where";
    where.textContent = `${item.action} on ${item.origin} (${item.effect})`;
    const args = doc.createElement("pre");
    args.className = "ns-action-notice-args";
    args.textContent = JSON.stringify(item.arguments, null, 2);
    const outcome = doc.createElement("div");
    outcome.className = "ns-action-notice-outcome";
    outcome.setAttribute("role", "status");
    element.append(title, where, args, outcome);
    ActionNotice.write(element, "running", "");
    msgs.appendChild(element);
    msgs.scrollTop = msgs.scrollHeight;
    return {
      element: element,
      done: ActionNotice.finish.bind(null, element),
    };
  }

  /**
   * Write the outcome of one write into its entry, from the runtime's receipt.
   *
   * :param element: The entry show() added.
   * :param receipt: The receipt: status "succeeded" (result.ok false when the site
   *   refused), "unknown" or "cancelled", or null when nothing ran.
   */
  static finish(element, receipt) {
    const status = receipt && receipt.status;
    const result = receipt && receipt.result;
    if (status === "succeeded" && result && result.ok === false) {
      ActionNotice.write(element, "refused", String(result.reason || ""));
    } else if (status === "succeeded") {
      ActionNotice.write(element, "done", "");
    } else if (status === "unknown") {
      ActionNotice.write(element, "unknown", String(receipt.error || ""));
    } else {
      ActionNotice.write(element, "notRun", "");
    }
  }

  /**
   * Set the entry's title and outcome line for one kind of outcome.
   *
   * :param element: The entry.
   * :param kind: A key of WORDS.
   * :param detail: Text added after the outcome line, such as the site's reason.
   */
  static write(element, kind, detail) {
    const [title, outcome] = ActionNotice.WORDS[kind];
    element.dataset.outcome = kind;
    element.children[0].textContent = title;
    element.children[3].textContent = `${outcome}${detail}`;
  }
}
