// Text handling for everything the RPC health loop publishes.
//
// Every function here exists because the loop writes into a GitHub pull
// request or issue, and some of what it writes did not come from this
// repository: error messages from public RPC servers, and prose from a model
// that was itself fed those messages. A comment body is not a neutral
// container -- it renders Markdown, and GitHub notifies people named in it.
//
// Separated from the scripts that use it so it can be unit-tested. The
// escaping is the security-relevant part of the loop; it does not belong in a
// file that only runs when an outage happens.

/** Longest single piece of third-party text kept, in characters. */
export const MAX_FIELD = 300;
/**
 * Longest summary kept, in characters.
 *
 * Longer than {@link MAX_FIELD} because the repair writes its own summary:
 * it is ours, it is the first thing a reader needs, and clipping it at the
 * length meant for a stranger server cut it off mid-word.
 */
export const MAX_SUMMARY = 900;
/** Longest model-written diagnosis kept, in characters. */
export const MAX_DIAGNOSIS = 1_200;

/**
 * Flattens untrusted text to one bounded line.
 *
 * The output is published in a public CI log and pasted into pull request and
 * issue bodies, so an endpoint must not be able to inject a wall of text, or
 * instructions, into either.
 *
 * @param value Text from a third-party server.
 * @param max Longest result kept; defaults to {@link MAX_FIELD}.
 * @returns One line, at most `max` characters.
 */
export function clip(value: unknown, max: number = MAX_FIELD): string {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .slice(0, max);
}

/**
 * Escapes a value for a Markdown table cell.
 *
 * A pipe inside third-party error text would otherwise split the row and
 * silently drop the rest of the message. An HTML entity rather than a
 * backslash: it survives being passed through a shell, a heredoc and a
 * template literal without anything to get wrong.
 *
 * @param value Already-clipped text.
 * @returns The same text, safe inside a table cell.
 */
export function cell(value: string): string {
  return value.split("|").join("&#124;");
}

/**
 * Strips a comment body of the two things it must not be able to do.
 *
 * - **Mentions.** A bare `@name` in a GitHub comment notifies whoever owns
 *   that login. A model that has just been fed error text from strangers must
 *   not be able to pull real people into the thread, so a zero-width space
 *   goes after the `@`: the text still reads correctly and the mention is
 *   dead.
 * - **HTML comments.** A body that hides part of itself is the opposite of
 *   what the diagnosis section is for.
 *
 * Separate from {@link neutralise} and safe to apply twice, so the step that
 * writes the diagnosis and the step that publishes it can each do it. They
 * run in the same job today, but that is a fact about the workflow rather
 * than a property of the text.
 *
 * @param text Any text headed for a GitHub comment.
 * @returns The same text, inert.
 */
export function defuseMentions(text: string): string {
  return text.replace(/<!--/g, "&lt;!--").replace(/@([A-Za-z0-9])/g, "@​$1");
}

/**
 * Makes model output safe to paste into a pull request or issue body.
 *
 * The result is quoted as a blockquote rather than fenced, because prose that
 * happens to contain a fence cannot break out of a blockquote.
 *
 * @param text Raw model output.
 * @returns The same prose, inert, clipped and quoted.
 */
export function neutralise(text: string): string {
  const inert = defuseMentions(text).slice(0, MAX_DIAGNOSIS).trim();

  return inert
    .split("\n")
    .map((line) => `> ${line}`.trimEnd())
    .join("\n");
}
