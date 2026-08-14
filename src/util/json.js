'use strict';

/**
 * Tolerant JSON extraction for LLM responses.
 *
 * The previous implementation used a greedy `/\{[\s\S]*\}/`, which happily
 * swallowed trailing prose containing braces and produced misleading parse
 * errors. This version:
 *   1. tries a straight parse of the trimmed text,
 *   2. strips markdown code fences,
 *   3. scans for the first *balanced* JSON value, respecting string literals
 *      and escape sequences,
 *   4. reports a clear error when the payload looks truncated.
 */

/**
 * Remove ```json ... ``` fences (and bare ``` fences) around a payload.
 * @param {string} text
 * @returns {string}
 */
function stripCodeFences(text) {
  const fenced = text.match(/```(?:json|JSON)?\s*([\s\S]*?)\s*```/);
  return fenced ? fenced[1] : text;
}

/**
 * Find the first balanced `{...}` or `[...]` substring starting at or after
 * `from`, ignoring delimiters inside string literals.
 *
 * @param {string} text
 * @param {'{' | '['} open
 * @returns {{ value: string, truncated: boolean } | null}
 */
function findBalanced(text, open) {
  const close = open === '{' ? '}' : ']';
  const start = text.indexOf(open);
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i += 1) {
    const char = text[i];

    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === open) depth += 1;
    else if (char === close) {
      depth -= 1;
      if (depth === 0) return { value: text.slice(start, i + 1), truncated: false };
    }
  }

  // Ran out of input with delimiters still open: the model was cut off.
  return { value: text.slice(start), truncated: true };
}

/**
 * Extract and parse a JSON value from arbitrary model output.
 *
 * @param {string | null | undefined} text
 * @param {object} [options]
 * @param {'object' | 'array' | 'any'} [options.expect]
 * @returns {any}
 * @throws {Error} when nothing parseable is present
 */
function extractJson(text, { expect = 'any' } = {}) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new Error('the model returned an empty response');
  }

  const cleaned = stripCodeFences(text).trim();

  // Fast path: the whole payload is already valid JSON.
  try {
    return validateShape(JSON.parse(cleaned), expect);
  } catch (error) {
    if (error instanceof ShapeError) throw error;
    // fall through to scanning
  }

  const candidates =
    expect === 'array' ? ['[', '{'] : expect === 'object' ? ['{', '['] : ['{', '['];

  /** @type {string[]} */
  const failures = [];
  for (const open of /** @type {('{' | '[')[]} */ (candidates)) {
    const found = findBalanced(cleaned, open);
    if (!found) continue;
    if (found.truncated) {
      throw new Error(
        'the model response was cut off before the JSON was complete ' +
          '(try lowering MAX_HEADLINES_PER_MESSAGE or raising the token budget)'
      );
    }
    try {
      return validateShape(JSON.parse(found.value), expect);
    } catch (error) {
      if (error instanceof ShapeError) throw error;
      failures.push(/** @type {Error} */ (error).message);
    }
  }

  throw new Error(
    failures.length > 0
      ? `could not parse JSON from the model response: ${failures[0]}`
      : 'no JSON value found in the model response'
  );
}

class ShapeError extends Error {}

/**
 * @param {unknown} value
 * @param {'object' | 'array' | 'any'} expect
 */
function validateShape(value, expect) {
  if (expect === 'array' && !Array.isArray(value)) {
    // Providers in JSON mode must return a top-level object, so a wrapped
    // array is the common and legitimate case. Callers unwrap it.
    if (value && typeof value === 'object') return value;
    throw new ShapeError('expected a JSON array from the model');
  }
  if (
    expect === 'object' &&
    (Array.isArray(value) || value === null || typeof value !== 'object')
  ) {
    throw new ShapeError('expected a JSON object from the model');
  }
  return value;
}

module.exports = { extractJson, findBalanced, stripCodeFences };
