/**
 * **An answer's text, with the two marks the assistant is told to use and nothing else** — `**bold**`
 * for screen and button names, `` `code` `` for commands [the assistant's `behavior.txt`].
 *
 * React elements, never HTML: the text is a model's output, so a Markdown library's HTML path, a
 * link or an image would be a new way for provider-shaped text to act on this page (the CSP's
 * "second lock" in `security-headers.ts`). Line breaks and numbered steps are kept by
 * `white-space: pre-wrap` on the container.
 */
const MARK = /(\*\*[^*\n]+\*\*|`[^`\n]+`)/g;

export function AnswerText({ text }: { readonly text: string }) {
  return (
    <>
      {text.split(MARK).map((part, index) => {
        // `split` with a capture group puts every match at an odd index.
        if (index % 2 === 0) return part;
        return part.startsWith("**") ? <strong key={index}>{part.slice(2, -2)}</strong> : <code key={index}>{part.slice(1, -1)}</code>;
      })}
    </>
  );
}
