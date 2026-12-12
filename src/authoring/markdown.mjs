import MarkdownIt from "markdown-it";

const options = {
  html: false,
  linkify: false,
  typographer: false,
};
const parser = new MarkdownIt(options);
const guidanceParser = new MarkdownIt(options);

guidanceParser.renderer.rules.image = (
  tokens,
  index,
  renderOptions,
  env,
  renderer,
) => {
  const token = tokens[index];
  const altText = renderer.renderInlineAsText(
    token.children ?? [],
    renderOptions,
    env,
  );
  const href = token.attrGet("src") ?? "";
  if (!href || !guidanceParser.validateLink(href)) return escapeHtml(altText);

  const title = token.attrGet("title");
  const linkText = altText.trim() === "" ? "Open image" : altText;
  const attributes = {
    attrs: [["href", href], ...(title === null ? [] : [["title", title]])],
  };
  return `<a${renderer.renderAttrs(attributes)}>${escapeHtml(linkText)}</a>`;
};

export function renderMarkdown(source) {
  return parser.render(source);
}

export function renderGuidanceMarkdown(source) {
  return guidanceParser.render(source);
}

function escapeHtml(value) {
  return value.replace(/[&<>"]/g, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return character;
    }
  });
}
