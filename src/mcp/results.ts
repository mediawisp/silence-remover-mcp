import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { toEngineError, type EngineError } from '../engine';

/**
 * A result carries the same facts twice, as the spec recommends: `structuredContent` for hosts that read it, and the JSON as
 * text for those that only show text. The first text block is a plain-language summary a person (or a model skimming) can use.
 */
export function success(structured: object, lines: readonly (string | null | undefined)[]): CallToolResult {
  const summary = lines.filter((line): line is string => typeof line === 'string' && line.length > 0).join('\n');
  return {
    content: [
      { type: 'text', text: summary },
      { type: 'text', text: JSON.stringify(structured, null, 2) },
    ],
    structuredContent: structured as Record<string, unknown>,
  };
}

/** What went wrong and what to do about it, in a form an agent can act on without asking. */
export function failure(error: unknown, log: (line: string) => void = (line) => console.error(line)): CallToolResult {
  const failed = toEngineError(error);
  if (failed.code === 'internal') log(`silence-remover-mcp: unexpected error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  return { isError: true, content: [{ type: 'text', text: describeFailure(failed) }] };
}

export function describeFailure(error: EngineError): string {
  return error.hint ? `${error.code}: ${error.message}\nHint: ${error.hint}` : `${error.code}: ${error.message}`;
}

/** Warnings under the summary, so they are not lost between the numbers. */
export const noteLines = (warnings: readonly string[]): string[] => warnings.map((warning) => `Note: ${warning}`);
