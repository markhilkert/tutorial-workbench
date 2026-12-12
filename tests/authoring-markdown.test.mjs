import assert from "node:assert/strict";
import test from "node:test";
import {
  renderGuidanceMarkdown,
  renderMarkdown,
} from "../src/authoring/markdown.mjs";

test("renders semantic Markdown and escapes raw HTML", () => {
  assert.equal(
    renderMarkdown(
      "# First idea\n\nRead the **sample** and inspect `value`.\n\n<script>unsafe()</script>",
    ),
    "<h1>First idea</h1>\n<p>Read the <strong>sample</strong> and inspect <code>value</code>.</p>\n<p>&lt;script&gt;unsafe()&lt;/script&gt;</p>\n",
  );
});

test("ordinary prose keeps its existing Markdown image rendering", () => {
  assert.equal(
    renderMarkdown("![Prose diagram](https://example.invalid/prose.png)"),
    '<p><img src="https://example.invalid/prose.png" alt="Prose diagram"></p>\n',
  );
});

test("guidance images become escaped alt text links without image elements", () => {
  const html = renderGuidanceMarkdown(
    '![Hint <tag> & data](https://example.invalid/hint.png "Hint title")\n\n[Reference](https://example.invalid/reference)\n\n![unsafe](javascript:alert(1))',
  );

  assert.match(
    html,
    /<a href="https:\/\/example\.invalid\/hint\.png" title="Hint title">Hint &lt;tag&gt; &amp; data<\/a>/,
  );
  assert.match(
    html,
    /<a href="https:\/\/example\.invalid\/reference">Reference<\/a>/,
  );
  assert.match(html, /unsafe/);
  assert.doesNotMatch(html, /<img\b|<tag>|<a[^>]+href="javascript:/i);
});

test("empty guidance image alt text still yields a readable link", () => {
  assert.equal(
    renderGuidanceMarkdown(
      "![](https://example.invalid/empty.png)\n\n![   ](https://example.invalid/blank.png)",
    ),
    '<p><a href="https://example.invalid/empty.png">Open image</a></p>\n<p><a href="https://example.invalid/blank.png">Open image</a></p>\n',
  );
});
