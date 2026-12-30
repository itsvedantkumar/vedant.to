// CMS fields that refuse, on Save, what the build could not publish, using the
// same rules as the build: imageProblem (lib/asset-path.mjs) for every image,
// and for the body what scripts/audit-content.mjs and the saved-again test
// check, that Keystatic reads the saved Markdoc back as the same text and
// images. tests/cms-contract.test.ts proves the CMS and the build agree.
//
// Keystatic calls a field's validate only when Save is pressed; a throw blocks
// the save without showing its message, so each field also renders the
// message under its input and scrolls it into view on every refused Save.
//
// Plain ESM without JSX: scripts/audit-content.mjs loads keystatic.config.ts
// in plain Node. React is a namespace import because the config is also
// loaded in server components, where React has no useRef or useEffect; only
// the admin UI renders these inputs.
import * as React from 'react';
import { imageProblem } from './asset-path.mjs';
import { redactedProblem } from './cms-redacted.mjs';

const LISTS = new Set(['ordered-list', 'unordered-list']);
const PREVIEW_LENGTH = 60;

/** What a slug may contain; keystatic.config.ts applies it to every slug field. */
export const SLUG_PATTERN = {
  regex: /^[a-z0-9-]+$/,
  message:
    'The slug can contain only lower-case letters, numbers and dashes (like "my-first-post"). Change it in the slug box.',
};

/**
 * @typedef {import('@keystatic/core').DocumentElement} DocumentElement
 * @typedef {import('@keystatic/core').DocumentNode} DocumentNode
 * @typedef {import('@keystatic/core').ContentFormField<DocumentElement[], DocumentElement[], DocumentElement[]>} DocumentField
 * @typedef {{ data: Uint8Array, filename: string, extension: string } | null} ImageValue
 * @typedef {{ bump(): void, subscribe(listener: () => void): () => void, count(): number }} Refusals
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

/** @param {readonly DocumentNode[]} nodes @returns {number} */
function imageCount(nodes) {
  let count = 0;
  for (const node of nodes) {
    if (node.type === 'image') count += 1;
    if (Array.isArray(node.children)) count += imageCount(node.children);
  }
  return count;
}

/** @param {readonly DocumentNode[]} nodes @returns {boolean} */
function onlyStringText(nodes) {
  return nodes.every((node) =>
    Array.isArray(node.children)
      ? onlyStringText(node.children)
      : typeof node.text === 'string'
  );
}

/**
 * True when Keystatic reads `value` back after serializing it, as the build
 * does with what Save commits: no throw, every piece of text still text (a
 * Markdoc variable or function reads back as an object, which the page
 * render cannot handle), and the same number of images (a line of image
 * syntax, or a section between two dividers at the top, changes it).
 * @param {DocumentField} field
 * @param {DocumentElement[]} value
 */
function readsBack(field, value) {
  try {
    const { content } = field.serialize(value, { slug: 'entry' });
    const read = /** @type {DocumentNode[]} */ (
      field.reader.parse(undefined, { content })
    );
    return onlyStringText(read) && imageCount(read) === imageCount(value);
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
  return imagesProblem(value) ?? savedProblem(field, value);
}

/**
 * The problems shown only once Save has been pressed. Redacted blocks go
 * first: an unsealed one is saved as an empty line, which also fails the
 * round trip, with a message that does not name the reason.
 * @param {DocumentField} field
 * @param {DocumentElement[]} value
 */
function savedProblem(field, value) {
  return redactedProblem(value) ?? roundTripProblem(field, value);
}

/**
 * @param {DocumentField} field
 * @param {DocumentElement[]} value
 * @returns {string | null}
 */
function roundTripProblem(field, value) {
  if (readsBack(field, value)) return null;
  const block = value.find((b) => !readsBack(field, [b]));
  if (!block) {
    return 'Keystatic cannot read this content back after saving, so the site could not be built, and no single part of it is to blame. A divider at the very top of the content causes this: put a line of text above it, or remove it.';
  }
  const part = failingPart(field, block);
  if (part.type === 'image') {
    const { filename } = /** @type {{ filename: string }} */ (part.src);
    return `The image "${filename}" cannot be saved under that file name. Rename the file using only letters, numbers, dashes and dots, then add it again.`;
  }
  const text = textOf(part).replace(/\s+/g, ' ').trim();
  const quoted =
    text.length > PREVIEW_LENGTH ? `${text.slice(0, PREVIEW_LENGTH)}…` : text;
  return `Keystatic cannot read this part back after saving, so the site could not be built${quoted ? `: "${quoted}"` : ''}. A list item that starts with "-", "+" or a number and a dot (like "1986.") causes this: put a word in front of it. Text like {% this %}, and a line that looks like image code (![...](...)), cause it too: remove them or put them in a code block.`;
}

/** A counter of one field's refused Saves that components can subscribe to. */
function refusalCounter() {
  let count = 0;
  const listeners = new Set();
  /** @type {Refusals} */
  const refusals = {
    bump() {
      count += 1;
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    count: () => count,
  };
  return refusals;
}

const PROBLEM_STYLE = {
  margin: '8px 0 0',
  color: 'var(--kui-color-foreground-critical)',
  fontSize: '14px',
  lineHeight: 1.4,
};

/**
 * A field's problem under its input. It scrolls itself into view each time a
 * Save is refused, so the owner sees why, and not while they edit.
 * @param {{ message: string | null, refusals: Refusals }} props
 */
export function Problem({ message, refusals }) {
  const ref = React.useRef(/** @type {HTMLParagraphElement | null} */ (null));
  const refused = React.useSyncExternalStore(
    refusals.subscribe,
    refusals.count,
    refusals.count
  );
  // Refusals before this field was shown (another entry) do not scroll.
  const scrolledAt = React.useRef(refused);
  React.useEffect(() => {
    if (refused === scrolledAt.current) return;
    scrolledAt.current = refused;
    ref.current?.scrollIntoView({ block: 'center' });
  }, [refused]);
  if (!message) return null;
  return React.createElement('p', { ref, role: 'alert', style: PROBLEM_STYLE }, message);
}

/**
 * Image problems show as soon as an image is added; the others (a redacted
 * line not written yet, the round trip, which serializes the whole document)
 * only once Save has been pressed.
 * @param {{ field: DocumentField, value: DocumentElement[], forceValidation: boolean, refusals: Refusals }} props
 */
function DocumentProblem({ field, value, forceValidation, refusals }) {
  const images = React.useMemo(() => imagesProblem(value), [value]);
  const saved = React.useMemo(
    () => (forceValidation && !images ? savedProblem(field, value) : null),
    [field, value, forceValidation, images]
  );
  return React.createElement(Problem, { message: images ?? saved, refusals });
}

/** @param {{ value: ImageValue, refusals: Refusals }} props */
function ImageProblem({ value, refusals }) {
  const message = React.useMemo(
    () => (value ? imageProblem(value.filename, value.data) : null),
    [value]
  );
  return React.createElement(Problem, { message, refusals });
}

/**
 * fields.document that refuses to save a body the build could not publish.
 * @template {DocumentField} F
 * @param {F} field
 * @returns {F}
 */
export function publishableDocument(field) {
  const refusals = refusalCounter();
  return {
    ...field,
    /** @param {DocumentElement[]} value */
    validate(value) {
      const validated = field.validate(value);
      const problem = documentProblem(field, value);
      if (problem) {
        refusals.bump();
        throw new Error(problem);
      }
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
          refusals,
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
  const refusals = refusalCounter();
  return {
    ...field,
    /** @param {ImageValue} value */
    validate(value) {
      const validated = field.validate(value);
      const problem = value && imageProblem(value.filename, value.data);
      if (problem) {
        refusals.bump();
        throw new Error(problem);
      }
      return validated;
    },
    /** @param {import('@keystatic/core').FormFieldInputProps<ImageValue>} props */
    Input(props) {
      return React.createElement(
        React.Fragment,
        null,
        React.createElement(field.Input, props),
        React.createElement(ImageProblem, { value: props.value, refusals })
      );
    },
  };
}
