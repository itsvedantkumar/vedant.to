// CMS fields that refuse, on Save, what the build could not publish, using the
// same rules as the build: imageProblem (lib/asset-path.mjs) for every image,
// and for the body the check scripts/audit-content.mjs makes, that Keystatic
// can read the saved Markdoc back. tests/cms-contract.test.ts proves the CMS
// and the build agree.
//
// Keystatic calls a field's validate only when Save is pressed; a throw blocks
// the save without showing its message, so each field also renders the
// message under its input.
//
// Plain ESM without JSX: scripts/audit-content.mjs loads keystatic.config.ts
// in plain Node. React is a namespace import because the config is also
// loaded in server components, where React has no useRef or useEffect; only
// the admin UI renders these inputs.
import * as React from 'react';
import { imageProblem } from './asset-path.mjs';

const LISTS = new Set(['ordered-list', 'unordered-list']);
const PREVIEW_LENGTH = 60;

/**
 * @typedef {import('@keystatic/core').DocumentElement} DocumentElement
 * @typedef {import('@keystatic/core').DocumentNode} DocumentNode
 * @typedef {import('@keystatic/core').ContentFormField<DocumentElement[], DocumentElement[], DocumentElement[]>} DocumentField
 * @typedef {{ data: Uint8Array, filename: string, extension: string } | null} ImageValue
 */

/**
 * The first problem of an image the editor holds (an upload, or a file it
 * loaded), depth first.
 * @param {readonly DocumentNode[]} nodes
 * @returns {string | null}
 */
function imagesProblem(nodes) {
  for (const node of nodes) {
    if (!('children' in node) || !Array.isArray(node.children)) continue;
    const src = /** @type {{ filename?: unknown, content?: unknown } | undefined} */ (
      node.src
    );
    if (node.type === 'image' && src && typeof src === 'object') {
      const problem = imageProblem(
        /** @type {string} */ (src.filename),
        /** @type {Uint8Array} */ (src.content)
      );
      if (problem) return problem;
    }
    const inner = imagesProblem(node.children);
    if (inner) return inner;
  }
  return null;
}

/**
 * True when Keystatic reads `value` back after serializing it, as the build
 * does with what Save commits.
 * @param {DocumentField} field
 * @param {DocumentElement[]} value
 */
function readsBack(field, value) {
  try {
    const { content } = field.serialize(value, { slug: 'entry' });
    field.reader.parse(undefined, { content });
    return true;
  } catch {
    return false;
  }
}

/**
 * The smallest part of a block that fails the round trip on its own: a list
 * item's own line, a quoted paragraph, or the block itself.
 * @param {DocumentField} field
 * @param {DocumentElement} block
 * @returns {DocumentElement}
 */
function failingPart(field, block) {
  const children = /** @type {DocumentElement[]} */ (block.children);
  if (LISTS.has(/** @type {string} */ (block.type))) {
    for (const item of children) {
      if (readsBack(field, [{ ...block, children: [item] }])) continue;
      const [line, nested] = /** @type {DocumentElement[]} */ (item.children);
      const lineAlone = { ...block, children: [{ ...item, children: [line] }] };
      if (nested && readsBack(field, [lineAlone])) return failingPart(field, nested);
      return line;
    }
  }
  if (block.type === 'blockquote') {
    for (const child of children) {
      if (!readsBack(field, [child])) return failingPart(field, child);
    }
  }
  return block;
}

/** @param {DocumentNode} node @returns {string} */
function textOf(node) {
  if (typeof node.text === 'string') return node.text;
  return /** @type {DocumentNode[]} */ (node.children).map(textOf).join('');
}

/**
 * Why the build could not publish this document value, in words for the
 * owner, or null when it can.
 * @param {DocumentField} field
 * @param {DocumentElement[]} value
 * @returns {string | null}
 */
export function documentProblem(field, value) {
  return imagesProblem(value) ?? roundTripProblem(field, value);
}

/**
 * @param {DocumentField} field
 * @param {DocumentElement[]} value
 * @returns {string | null}
 */
function roundTripProblem(field, value) {
  if (readsBack(field, value)) return null;
  const block = value.find((b) => !readsBack(field, [b]));
  const part = block && failingPart(field, block);
  if (part?.type === 'image') {
    const { filename } = /** @type {{ filename: string }} */ (part.src);
    return `The image "${filename}" cannot be saved under that file name. Rename the file using only letters, numbers, dashes and dots, then add it again.`;
  }
  const text = part ? textOf(part).replace(/\s+/g, ' ').trim() : '';
  const quoted =
    text.length > PREVIEW_LENGTH ? `${text.slice(0, PREVIEW_LENGTH)}…` : text;
  return `Keystatic cannot read this part back after saving, so the site could not be built${quoted ? `: "${quoted}"` : ''}. A list item that starts with "-", "+" or a number and a dot (like "1986.") causes this: put a word in front of it. Text like {% this %} causes it too.`;
}

const PROBLEM_STYLE = {
  margin: '8px 0 0',
  color: 'var(--kui-color-foreground-critical)',
  fontSize: '14px',
  lineHeight: 1.4,
};

/**
 * A field's problem under its input. With `scroll`, it scrolls itself into
 * view once per message, so a refused Save shows why.
 * @param {{ message: string | null, scroll?: boolean }} props
 */
export function Problem({ message, scroll = false }) {
  const ref = React.useRef(/** @type {HTMLParagraphElement | null} */ (null));
  const scrolledFor = React.useRef(/** @type {string | null} */ (null));
  React.useEffect(() => {
    if (!scroll || !message || scrolledFor.current === message) return;
    scrolledFor.current = message;
    ref.current?.scrollIntoView({ block: 'center' });
  }, [message, scroll]);
  if (!message) return null;
  return React.createElement('p', { ref, role: 'alert', style: PROBLEM_STYLE }, message);
}

/**
 * Image problems show as soon as an image is added; the round trip, which
 * serializes the whole document, runs only once Save has been pressed.
 * @param {{ field: DocumentField, value: DocumentElement[], forceValidation: boolean }} props
 */
function DocumentProblem({ field, value, forceValidation }) {
  const images = React.useMemo(() => imagesProblem(value), [value]);
  const roundTrip = React.useMemo(
    () => (forceValidation && !images ? roundTripProblem(field, value) : null),
    [field, value, forceValidation, images]
  );
  return React.createElement(Problem, {
    message: images ?? roundTrip,
    scroll: forceValidation,
  });
}

/** @param {{ value: ImageValue, forceValidation: boolean }} props */
function ImageProblem({ value, forceValidation }) {
  const message = React.useMemo(
    () => (value ? imageProblem(value.filename, value.data) : null),
    [value]
  );
  return React.createElement(Problem, { message, scroll: forceValidation });
}

/**
 * fields.document that refuses to save a body the build could not publish.
 * @template {DocumentField} F
 * @param {F} field
 * @returns {F}
 */
export function publishableDocument(field) {
  return {
    ...field,
    /** @param {DocumentElement[]} value */
    validate(value) {
      const validated = field.validate(value);
      const problem = documentProblem(field, value);
      if (problem) throw new Error(problem);
      return validated;
    },
    /** @param {import('@keystatic/core').FormFieldInputProps<DocumentElement[]>} props */
    Input(props) {
      return React.createElement(
        React.Fragment,
        null,
        React.createElement(field.Input, props),
        React.createElement(DocumentProblem, {
          field,
          value: props.value,
          forceValidation: props.forceValidation,
        })
      );
    },
  };
}

/**
 * fields.image that refuses a file the build could not publish.
 * @template {import('@keystatic/core').AssetFormField<ImageValue, ImageValue, string | null>} F
 * @param {F} field
 * @returns {F}
 */
export function publishableImage(field) {
  return {
    ...field,
    /** @param {ImageValue} value */
    validate(value) {
      const validated = field.validate(value);
      const problem = value && imageProblem(value.filename, value.data);
      if (problem) throw new Error(problem);
      return validated;
    },
    /** @param {import('@keystatic/core').FormFieldInputProps<ImageValue>} props */
    Input(props) {
      return React.createElement(
        React.Fragment,
        null,
        React.createElement(field.Input, props),
        React.createElement(ImageProblem, {
          value: props.value,
          forceValidation: props.forceValidation,
        })
      );
    },
  };
}
