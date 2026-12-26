// Checks the chat's Markdown renderer: bare addresses, quoted lines and unsafe input.
// Run from the repository root: node --test "tests/**/*.test.mjs"
import assert from "node:assert/strict";
import test from "node:test";

/** A stand-in for the few DOM calls renderMarkdown makes. */
class FakeNode {
  constructor(tag, text = "") {
    this.tagName = tag?.toUpperCase();
    this.text = text;
    this.children = [];
    this.attrs = {};
    this.classList = { add() {} };
  }

  set textContent(value) { this.text = value; this.children = []; }

  append(...nodes) { this.children.push(...nodes); }

  replaceChildren() { this.children = []; }

  /** Serialize with every text escaped, so a raw tag in text shows as &lt;. */
  get html() {
    if (!this.tagName) return this.text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const tag = this.tagName.toLowerCase();
    const attrs = ["href", "target", "rel"].filter((k) => this[k] !== undefined).map((k) => ` ${k}="${this[k]}"`).join("");
    const body = this.text ? new FakeNode(null, this.text).html : this.children.map((c) => c.html).join("");
    return tag === "br" ? "<br>" : `<${tag}${attrs}>${body}</${tag}>`;
  }
}

globalThis.document = {
  createElement: (tag) => new FakeNode(tag),
  createTextNode: (text) => new FakeNode(null, text),
};
const { renderMarkdown } = await import("../../../../skills/agentify-website/runtime/cruse-render.js");

const render = (text) => {
  const box = new FakeNode("div");
  renderMarkdown(box, text);
  return box.children.map((c) => c.html).join("");
};
const link = (url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`;

test("a bare https address becomes a link, with the full stop left outside", () => {
  assert.equal(render("See https://example.gov/page."), `<p>See ${link("https://example.gov/page")}.</p>`);
});

test("a bare address in brackets or followed by a comma keeps the mark outside", () => {
  assert.equal(render("(https://example.gov/a), http://example.org/b,"), `<p>(${link("https://example.gov/a")}), ${link("http://example.org/b")},</p>`);
});

test("a [text](address) link and code are left as before", () => {
  assert.equal(render("[docs](https://example.gov/x) `https://example.gov/y`"), '<p><a href="https://example.gov/x" target="_blank" rel="noopener noreferrer">docs</a> <code>https://example.gov/y</code></p>');
});

test("javascript: and data: addresses never become links", () => {
  assert.equal(render("javascript:alert(1) data:text/html,<b>x</b> [x](javascript:alert)"), "<p>javascript:alert(1) data:text/html,&lt;b&gt;x&lt;/b&gt; <span>x</span></p>");
});

test("HTML in an address or a quote stays text", () => {
  assert.equal(render('https://example.gov/"><img src=x onerror=alert(1)>'), `<p>${link("https://example.gov/")}"&gt;&lt;img src=x onerror=alert(1)&gt;</p>`);
  assert.equal(render("> <script>alert(1)</script>"), "<blockquote><p>&lt;script&gt;alert(1)&lt;/script&gt;</p></blockquote>");
});

test("a run of lines starting with > becomes one blockquote", () => {
  assert.equal(
    render('Source:\n> "the quoted words"\n> https://example.gov/page\nAfter.'),
    `<p>Source:</p><blockquote><p>"the quoted words"<br>${link("https://example.gov/page")}</p></blockquote><p>After.</p>`,
  );
});

test("a blank line ends a quote, and an empty > line splits its paragraphs", () => {
  assert.equal(render("> a\n>\n> b\n\n> c"), "<blockquote><p>a</p><p>b</p></blockquote><blockquote><p>c</p></blockquote>");
});

test("a code block ends a quote, so a later quote starts a new one below it", () => {
  assert.equal(render("> a\n```\ncode\n```\n> b"), "<blockquote><p>a</p></blockquote><pre><code>code\n</code></pre><blockquote><p>b</p></blockquote>");
});

test("a long run of marks after an address stays fast and outside the link", () => {
  const started = Date.now();
  assert.equal(render(`https://example.gov/a${".".repeat(50000)}`), `<p>${link("https://example.gov/a")}${".".repeat(50000)}</p>`);
  assert.ok(Date.now() - started < 1000);
});
