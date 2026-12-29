// Only the snippet from SQLite uses [[match]] markers. Titles and input
// are normal text. Never send fragments through an HTML renderer.
export function snippetParts(value: string) {
  return value
    .split(/\[\[([^\[\]\n]+)\]\]/g)
    .map((text, index) => ({
      text,
      matched: index % 2 === 1,
    }))
    .filter((part) => part.text !== "");
}

export function excerptText(title: string, snippet: string) {
  const body = snippetParts(snippet)
    .map((part) => part.text)
    .join("");
  return [title, body].filter(Boolean).join("\n");
}
