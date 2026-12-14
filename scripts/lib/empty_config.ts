/**
 * Shared empty-file rule for JSON/JSONC MCP client configuration.
 *
 * The rule is intentionally limited to JSON whitespace: a byte-order mark
 * and JSONC comments are content, so files containing either one still go
 * through the normal parser and remain malformed when they contain no
 * document.
 */
export const EMPTY_CLIENT_CONFIG_DIAGNOSTIC =
  'configuration file is empty; treating it as zero registrations';

/** Whether `text` contains only the whitespace JSON itself recognizes. */
export function isEmptyClientConfigText(text: string): boolean {
  return /^[ \t\r\n]*$/.test(text);
}
