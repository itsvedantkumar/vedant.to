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
 * `line` is the sealed line, null until the words are sealed. `text` is what
 * the owner typed, null for a line loaded from a file, whose words the CMS
 * cannot read.
 * @typedef {{ line: string | null, text: string | null }} RedactedValue
 * @typedef {import('@keystatic/core').DocumentNode} DocumentNode
 */

/** @param {RedactedValue} value @returns {string | null} */
function valueProblem({ line, text }) {
  if (text === null) return null;
  const { length } = lineText(text);
  if (length === 0) return 'A redacted line is empty. Write its words or remove it.';
  if (length > LINE_TEXT_MAX) {
    return `A redacted line is longer than ${LINE_TEXT_MAX.toLocaleString('en-US')} characters. Split it into two.`;
  }
  return line ? null : 'A redacted line is still being encrypted. Press Save again.';
}

/**
 * Why the first redacted block that cannot be saved cannot be, or null.
 * @param {readonly DocumentNode[]} nodes
 * @returns {string | null}
 */
export function redactedProblem(nodes) {
  for (const node of nodes) {
    if (node.type === 'component-block' && node.component === 'redacted') {
      const { line } = /** @type {{ line: RedactedValue }} */ (node.props);
      const problem = valueProblem(line);
      if (problem) return problem;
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
  defaultValue: () => ({ line: null, text: '' }),
  // Anything but a sealed line is taken as words still to be sealed.
  parse: (stored) =>
    typeof stored === 'string' && LINE_PATTERN.test(stored)
      ? { line: stored, text: null }
      : { line: null, text: typeof stored === 'string' ? stored : '' },
  serialize: ({ line }) => ({ value: line ?? '' }),
  validate(value) {
    const problem = valueProblem(value);
    if (problem) throw new Error(problem);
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
  const { line, text } = value;
  const id = React.useId();
  const [failed, setFailed] = React.useState(false);

  React.useEffect(() => {
    if (line !== null || text === null) return;
    const { length } = lineText(text);
    if (length === 0 || length > LINE_TEXT_MAX) return;
    let current = true;
    sealLine(text).then(
      (sealed) => {
        if (!current) return;
        setFailed(false);
        onChange({ line: sealed, text });
      },
      () => {
        if (current) setFailed(true);
      }
    );
    return () => {
      current = false;
    };
  }, [line, text, onChange]);

  const problem = failed
    ? 'This browser could not encrypt the line, so it cannot be saved.'
    : forceValidation && valueProblem(value);
  return React.createElement(
    'div',
    { style: FIELD_STYLE },
    React.createElement('label', { htmlFor: id }, 'Words'),
    React.createElement('textarea', {
      id,
      autoFocus: true,
      value: text ?? '',
      onChange: (/** @type {React.ChangeEvent<HTMLTextAreaElement>} */ event) =>
        onChange({ line: null, text: event.target.value }),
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
    problem && React.createElement('p', { role: 'alert', style: PROBLEM_STYLE }, problem)
  );
}

/** The block in the document: the words typed since it was opened, or a bar. */
function RedactedPreview(/** @type {{ value: RedactedValue }} */ { value }) {
  if (value.text) {
    return React.createElement(
      'p',
      { style: { margin: 0, whiteSpace: 'pre-line' } },
      lineText(value.text)
    );
  }
  return React.createElement(
    'div',
    { style: FIELD_STYLE },
    value.line && React.createElement('div', { style: BAR_STYLE, 'aria-hidden': true }),
    React.createElement(
      'p',
      { style: HINT_STYLE },
      value.line
        ? 'Its words can only be read on the site, with the password.'
        : 'Nothing written yet.'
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
    if (!value.line && !value.text) onEdit();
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
    button(value.line && value.text === null ? 'Write it again' : 'Edit', onEdit),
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
