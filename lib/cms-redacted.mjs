// The CMS block for a redacted line: the owner types the words, the browser
// seals them (lib/redact-line.mjs), and only the sealed line is ever saved. The
// CMS commits to a public repo, so `serialize` cannot output the words at all.
//
// Keystatic never validates a block inside a document by itself, so
// lib/cms-fields.mjs asks redactedProblem on Save.
//
// Plain ESM without JSX and a namespace React import, for the reasons given in
// lib/cms-fields.mjs.
import * as React from 'react';
import { component, NotEditable } from '@keystatic/core';
import { LINE_PATTERN, LINE_TEXT_MAX, lineText, sealLine } from './redact-line.mjs';

/**
 * `line` is the sealed line, null until there is one, and `problem` says why
 * there is none. The words are never part of the value: Keystatic logs a block's
 * value to the console and copies its text to the clipboard.
 * @typedef {{ line: string | null, problem: string | null }} RedactedValue
 * @typedef {import('@keystatic/core').DocumentNode} DocumentNode
 */

const EMPTY = 'A redacted line is empty. Write its words or remove it.';
const TOO_LONG = `A redacted line is longer than ${LINE_TEXT_MAX.toLocaleString('en-US')} characters. Split it into two.`;
const SEALING = 'A redacted line is still being encrypted. Try again in a second.';
const FAILED = 'This browser could not encrypt a redacted line, so it cannot be saved.';
const PLAIN =
  'A redacted line in this file is not encrypted, so its words are public. Write it again or remove it.';

/** The words of the lines sealed in this tab, by sealed line, to edit them again. */
const written = new Map();

/**
 * Why the first redacted block that cannot be saved cannot be, or null.
 * @param {readonly DocumentNode[]} nodes
 * @returns {string | null}
 */
export function redactedProblem(nodes) {
  for (const node of nodes) {
    if (node.type === 'component-block' && node.component === 'redacted') {
      const { line } = /** @type {{ line: RedactedValue }} */ (node.props);
      if (line.problem) return line.problem;
    }
    if (Array.isArray(node.children)) {
      const inner = redactedProblem(node.children);
      if (inner) return inner;
    }
  }
  return null;
}

/** @type {import('@keystatic/core').BasicFormField<RedactedValue, RedactedValue, string>} */
const lineField = {
  kind: 'form',
  label: 'Redacted line',
  Input: RedactedInput,
  defaultValue: () => ({ line: null, problem: EMPTY }),
  parse: (stored) =>
    typeof stored === 'string' && LINE_PATTERN.test(stored)
      ? { line: stored, problem: null }
      : { line: null, problem: stored ? PLAIN : EMPTY },
  serialize: ({ line }) => ({ value: line ?? '' }),
  validate(value) {
    if (value.problem) throw new Error(value.problem);
    return value;
  },
  reader: {
    parse(stored) {
      if (typeof stored === 'string' && LINE_PATTERN.test(stored)) return stored;
      throw new Error(
        'A redacted block must hold a sealed line (r1.…), not plain words. Write it in the CMS or seal it with scripts/redact.mjs.'
      );
    },
  },
};

const FIELD_STYLE = { display: 'grid', gap: '8px', fontSize: '14px', lineHeight: 1.4 };
const TEXTAREA_STYLE = {
  boxSizing: 'border-box',
  width: '100%',
  minHeight: '120px',
  maxHeight: '50vh',
  fieldSizing: 'content',
  resize: 'vertical',
  padding: '8px',
  border: '1px solid var(--kui-color-alias-border-idle)',
  borderRadius: '4px',
  background: 'var(--kui-color-background-canvas)',
  color: 'inherit',
  font: 'inherit',
};
const BAR_STYLE = {
  height: '1.4em',
  borderRadius: '3px',
  background: 'var(--kui-color-foreground-neutral-emphasis)',
};
const HINT_STYLE = { margin: 0, color: 'var(--kui-color-foreground-neutral-secondary)' };
const PROBLEM_STYLE = { margin: 0, color: 'var(--kui-color-foreground-critical)' };
const BUTTON_STYLE = {
  padding: '4px 10px',
  border: '1px solid var(--kui-color-alias-border-idle)',
  borderRadius: '4px',
  background: 'var(--kui-color-background-canvas)',
  color: 'inherit',
  font: 'inherit',
  cursor: 'pointer',
};

/**
 * The form in the block's dialog, where the words are typed. It has to be a
 * dialog: in an input inside the document, the editor takes the focus back
 * while the owner types (always in Safari), and the rest of the secret goes
 * into the public text next to it.
 * @param {import('@keystatic/core').FormFieldInputProps<RedactedValue>} props
 */
function RedactedInput({ value, onChange, forceValidation }) {
  const id = React.useId();
  const [text, setText] = React.useState(() => written.get(value.line) ?? '');
  // Cancel goes back to the line the dialog opened with, so its words stay.
  const [opened] = React.useState(value.line);

  const sealing = value.problem === SEALING;
  React.useEffect(() => {
    if (!sealing) return;
    let current = true;
    sealLine(text).then(
      (line) => {
        if (!current) return;
        written.set(line, text);
        onChange({ line, problem: null });
      },
      () => {
        if (current) onChange({ line: null, problem: FAILED });
      }
    );
    return () => {
      current = false;
    };
  }, [sealing, text, onChange]);

  /** @param {string} next */
  function write(next) {
    if (value.line !== opened) written.delete(value.line);
    setText(next);
    const { length } = lineText(next);
    const problem = length === 0 ? EMPTY : length > LINE_TEXT_MAX ? TOO_LONG : SEALING;
    onChange({ line: null, problem });
  }

  const shown = value.problem === FAILED || forceValidation ? value.problem : null;
  return React.createElement(
    'div',
    { style: FIELD_STYLE },
    React.createElement('label', { htmlFor: id }, 'Words'),
    React.createElement('textarea', {
      id,
      autoFocus: true,
      value: text,
      onChange: (/** @type {React.ChangeEvent<HTMLTextAreaElement>} */ event) =>
        write(event.target.value),
      // React passes the dialog's events on to the editor behind it, which would
      // take Cmd+B or Cmd+K as its own.
      onKeyDown: (/** @type {React.KeyboardEvent} */ event) => {
        if (event.metaKey || event.ctrlKey) event.stopPropagation();
      },
      'aria-describedby': `${id}-hint`,
      style: TEXTAREA_STYLE,
    }),
    React.createElement(
      'p',
      { id: `${id}-hint`, style: HINT_STYLE },
      'Encrypted before it is saved. On the site it is a black strip that opens with the password.'
    ),
    shown && React.createElement('p', { role: 'alert', style: PROBLEM_STYLE }, shown)
  );
}

/** The block in the document. It never shows the words, so none can be copied. */
function RedactedPreview(/** @type {{ value: RedactedValue }} */ { value }) {
  const { line, problem } = value;
  return React.createElement(
    'div',
    { style: FIELD_STYLE },
    line && React.createElement('div', { style: BAR_STYLE, 'aria-hidden': true }),
    React.createElement(
      'p',
      { style: problem === PLAIN ? PROBLEM_STYLE : HINT_STYLE },
      line
        ? written.has(line)
          ? 'Encrypted. You can edit its words until you leave the CMS.'
          : 'Its words can only be read on the site, with the password.'
        : problem === EMPTY
          ? 'Nothing written yet.'
          : problem
    )
  );
}

/**
 * @param {{ value: RedactedValue, onEdit(): void, onRemove(): void }} props
 */
function RedactedToolbar({ value, onEdit, onRemove }) {
  // A new block opens its dialog by itself. The editor takes the focus after it
  // inserts a block, hence the timeout.
  const openNew = React.useEffectEvent(() => {
    if (value.problem === EMPTY) onEdit();
  });
  React.useEffect(() => {
    const timer = setTimeout(openNew);
    return () => clearTimeout(timer);
  }, []);
  const button = (/** @type {string} */ label, /** @type {() => void} */ onClick) =>
    React.createElement(
      'button',
      { type: 'button', onClick, style: BUTTON_STYLE },
      label
    );
  return React.createElement(
    'div',
    { style: { display: 'flex', gap: '8px', fontSize: '14px' } },
    button(value.line && !written.has(value.line) ? 'Write it again' : 'Edit', onEdit),
    button('Remove', onRemove)
  );
}

export const redactedBlock = component({
  label: 'Redacted line',
  schema: { line: lineField },
  // No toolbarIcon: Keystatic 0.6.10 draws icon buttons only when some other
  // block has none. Without one the block is in the "+" menu, by its label.
  preview: ({ fields }) =>
    React.createElement(
      NotEditable,
      null,
      React.createElement(RedactedPreview, { value: fields.line.value })
    ),
  toolbar: ({ props, onShowEditMode, onRemove }) =>
    React.createElement(
      NotEditable,
      null,
      React.createElement(RedactedToolbar, {
        value: props.fields.line.value,
        onEdit: onShowEditMode,
        onRemove,
      })
    ),
});
