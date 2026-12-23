/**
 * Contains-pattern for a PostgREST filter string such as `name.ilike.<pattern>`.
 * The quotes keep commas, dots and parentheses inside the value; `%` and `_`
 * keep their wildcard meaning.
 */
export function containsPattern(text: string): string {
  return `"%${text.replace(/["\\]/g, "\\$&")}%"`;
}
