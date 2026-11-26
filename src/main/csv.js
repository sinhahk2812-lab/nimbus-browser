'use strict';

/**
 * RFC 4180 CSV reader and writer (features spec F3.10). Pure: no Electron,
 * no file access.
 */

/**
 * Parse CSV text into rows of fields.
 *
 * Accepts a UTF-8 byte-order mark, "\r\n", "\n" and "\r" row ends, quoted
 * fields with "" escapes and embedded line breaks. Completely empty rows are
 * skipped. `maxRows` stops the parser early (the rest is not looked at).
 *
 * @param {string} text
 * @param {{maxRows?: number}} [options]
 * @returns {string[][]}
 */
function parse(text, options) {
  const maxRows = options && Number.isFinite(options.maxRows) ? options.maxRows : Infinity;
  let source = String(text === null || text === undefined ? '' : text);
  if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);

  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;      // inside a quoted field
  let wasQuoted = false;   // the current field had quotes (so it is not "empty")
  let i = 0;
  const length = source.length;

  const endField = () => {
    row.push(field);
    field = '';
    wasQuoted = false;
  };
  const endRow = () => {
    const empty = row.length === 0 && field === '' && !wasQuoted;
    if (!empty) {
      endField();
      rows.push(row);
    }
    row = [];
    field = '';
    wasQuoted = false;
  };

  while (i < length && rows.length < maxRows) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }
    if (ch === '"' && field === '' && !wasQuoted) {
      quoted = true;
      wasQuoted = true;
      i += 1;
    } else if (ch === ',') {
      endField();
      i += 1;
    } else if (ch === '\r') {
      endRow();
      i += source[i + 1] === '\n' ? 2 : 1;
    } else if (ch === '\n') {
      endRow();
      i += 1;
    } else {
      field += ch;
      i += 1;
    }
  }
  if (rows.length < maxRows) endRow();
  return rows;
}

function quoteField(value) {
  const text = String(value === null || value === undefined ? '' : value);
  return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

/**
 * Write rows as CSV: "\r\n" row ends (also after the last row), fields quoted
 * only when they contain a quote, a comma or a line break. Values are written
 * verbatim.
 *
 * @param {Array<Array<string>>} rows
 * @returns {string}
 */
function stringify(rows) {
  return rows.map((row) => row.map(quoteField).join(',') + '\r\n').join('');
}

module.exports = { parse, stringify };
