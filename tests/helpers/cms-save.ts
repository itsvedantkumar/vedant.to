// What the Keystatic admin UI does on Save, and when it opens an entry,
// without a browser: tests/cms-contract.test.ts runs these against the field
// objects of keystatic.config.ts, loaded from Keystatic's browser build.
//
// Mirrors @keystatic/core 0.6.10 (re-read on upgrade):
// - cmsValidate: validateValueWithSchema in dist/index-*.js, for a flat
//   object schema (each field's validate; the slug field also gets the
//   collection's slug info).
// - cmsSave: serializeEntryToFiles in dist/keystatic-core-ui.js with
//   serializeProps in dist/index-*.js (slug field through serializeWithSlug,
//   asset fields with their key as the suggested file name, content fields
//   with their external files under <directory>/<slug>/, undefined values
//   dropped, YAML by Keystatic's own js-yaml, `---\n<yaml>---\n<content>`).
// - cmsLoad: parseEntry in dist/keystatic-core-ui.js.
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const yaml = createRequire(
  new URL('../../node_modules/@keystatic/core/package.json', import.meta.url)
)('js-yaml') as { dump(value: unknown): string; load(text: string): unknown };

type Files = Map<string, Uint8Array>;

/** The parts of a Keystatic form field these helpers call. */
export type Field = {
  formKind?: 'slug' | 'asset' | 'content' | 'assets';
  directory?: string;
  directories?: string[];
  contentExtension?: string;
  validate(value: unknown, extra?: unknown): unknown;
  serialize(
    value: unknown,
    extra?: unknown
  ): {
    value: unknown;
    asset?: { filename: string; content: Uint8Array };
    content?: Uint8Array;
    other?: Files;
    external?: Map<string, Files>;
  };
  serializeWithSlug?(value: unknown): { value: unknown; slug: string };
  filename?(value: unknown, extra: unknown): string | undefined;
  parse(value: unknown, extra?: unknown): unknown;
};

export type Collection = {
  path: string;
  slugField: string;
  format?: { contentField?: string } | string;
  schema: Record<string, Field>;
};

export type State = Record<string, unknown>;

const contentFieldOf = (collection: Collection) =>
  typeof collection.format === 'object' ? collection.format.contentField : undefined;

/** The first message the admin UI shows on Save, or null when it saves. */
export function cmsValidate(collection: Collection, state: State): string | null {
  for (const [key, field] of Object.entries(collection.schema)) {
    try {
      field.validate(
        state[key],
        key === collection.slugField
          ? { slugField: { slugs: new Set<string>(), glob: '*' } }
          : undefined
      );
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }
  return null;
}

/** Writes the files the admin UI commits on Save under `root`; returns the slug. */
export function cmsSave(root: string, collection: Collection, state: State): string {
  const slugField = collection.schema[collection.slugField];
  const slug = slugField.serializeWithSlug!(state[collection.slugField]).slug;
  const basePath = collection.path.replace('*', () => slug);
  const contentField = contentFieldOf(collection);
  const write = (path: string, contents: Uint8Array | string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
  };

  const data: Record<string, unknown> = {};
  let content: Uint8Array | undefined;
  for (const [key, field] of Object.entries(collection.schema)) {
    const value = state[key];
    let forYaml: unknown;
    if (key === collection.slugField) {
      forYaml = field.serializeWithSlug!(value).value;
    } else if (field.formKind === 'asset') {
      const out = field.serialize(value, { suggestedFilenamePrefix: key, slug });
      if (out.asset)
        write(`${field.directory}/${slug}/${out.asset.filename}`, out.asset.content);
      forYaml = out.value;
    } else if (field.formKind === 'content') {
      const out = field.serialize(value, { slug });
      if (key === contentField) content = out.content;
      else if (out.content)
        write(`${basePath}/${key}${field.contentExtension}`, out.content);
      for (const [name, contents] of out.other ?? [])
        write(`${basePath}/${key}/${name}`, contents);
      for (const [directory, files] of out.external ?? []) {
        for (const [filename, contents] of files)
          write(`${directory}/${slug}/${filename}`, contents);
      }
      forYaml = out.value;
    } else {
      forYaml = field.serialize(value).value;
    }
    if (forYaml !== undefined) data[key] = forYaml;
  }

  const frontmatter = yaml.dump(data);
  if (contentField) {
    if (content === undefined) throw new Error('Expected content field to be present');
    write(
      `${basePath}.mdoc`,
      `---\n${frontmatter}---\n${new TextDecoder().decode(content)}`
    );
  } else {
    write(`${basePath}.yaml`, frontmatter);
  }
  return slug;
}

/** Every file under `dir` (relative path → bytes); empty when it is missing. */
function filesIn(dir: string): Files {
  const files: Files = new Map();
  if (!existsSync(dir)) return files;
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    files.set(
      full
        .slice(dir.length + 1)
        .split('\\')
        .join('/'),
      readFileSync(full)
    );
  }
  return files;
}

/** The state the admin UI opens the entry `slug` under `root` with. */
export function cmsLoad(root: string, collection: Collection, slug: string): State {
  const basePath = collection.path.replace('*', () => slug);
  const contentField = contentFieldOf(collection);
  let loaded: Record<string, unknown>;
  let content: Uint8Array | undefined;
  if (contentField) {
    const raw = readFileSync(join(root, `${basePath}.mdoc`), 'utf8');
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
    loaded = match ? ((yaml.load(match[1]) ?? {}) as Record<string, unknown>) : {};
    content = new TextEncoder().encode(match ? match[2] : raw);
  } else {
    loaded = yaml.load(readFileSync(join(root, `${basePath}.yaml`), 'utf8')) as Record<
      string,
      unknown
    >;
  }

  const state: State = {};
  for (const [key, field] of Object.entries(collection.schema)) {
    const value = loaded[key];
    if (key === collection.slugField) {
      state[key] = field.parse(value, { slug });
    } else if (field.formKind === 'asset') {
      const filename = field.filename!(value, { suggestedFilenamePrefix: key, slug });
      const file = join(root, `${field.directory}/${slug}/${filename}`);
      const asset = filename && existsSync(file) ? readFileSync(file) : undefined;
      state[key] = field.parse(value, { asset, slug });
    } else if (field.formKind === 'content') {
      const external = new Map<string, Files>();
      for (const dir of field.directories ?? []) {
        const files = filesIn(join(root, dir, slug));
        if (files.size) external.set(dir, files);
      }
      state[key] = field.parse(value, {
        content: key === contentField ? content : undefined,
        other: filesIn(join(root, basePath, key)),
        external,
        slug,
      });
    } else {
      state[key] = field.parse(value, undefined);
    }
  }
  return state;
}
