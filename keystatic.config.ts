import { config, fields, collection } from '@keystatic/core';
import { site } from './site.config.mjs';
import {
  publishableDocument,
  publishableImage,
  SLUG_PATTERN,
} from './lib/cms-fields.mjs';
import { redactedBlock } from './lib/cms-redacted.mjs';

// Derived from site.assetsUrl; both posts and daily collections share this publicPath.
const ASSETS_PUBLIC_PATH = `${site.assetsUrl}/i/`;

const draftField = fields.checkbox({
  label: 'Draft',
  description: 'Hidden from the site, feeds, sitemap, and search while checked.',
  defaultValue: false,
});

// Slugs become file names and URLs; Keystatic cannot write an image link
// back under a slug with brackets, so every slug field takes a-z, 0-9 and -.
const slugField = { validation: { pattern: SLUG_PATTERN } };

// The body and cover refuse, on Save, anything the build could not publish
// (lib/cms-fields.mjs), so a CMS save cannot break the deploy.
function makeDocumentField(imageDir: string) {
  return publishableDocument(
    fields.document({
      label: 'Content',
      formatting: {
        headingLevels: [2, 3, 4],
        inlineMarks: true,
        listTypes: true,
        blockTypes: true,
        alignment: true,
        softBreaks: true,
      },
      dividers: true,
      links: true,
      images: { directory: imageDir, publicPath: ASSETS_PUBLIC_PATH },
      componentBlocks: { redacted: redactedBlock },
    })
  );
}

export default config({
  storage:
    process.env.NODE_ENV === 'development'
      ? { kind: 'local' as const }
      : {
          kind: 'github' as const,
          repo: {
            owner: site.github.owner,
            name: site.github.repo,
          },
        },
  ui: {
    brand: {
      name: site.name,
    },
  },
  collections: {
    quotes: collection({
      label: 'Quotes',
      slugField: 'slug',
      path: 'content/quotes/*',
      schema: {
        slug: fields.slug({
          name: { label: 'Slug (auto)' },
          slug: slugField,
        }),
        quote: fields.text({
          label: 'Quote',
          multiline: true,
          validation: { isRequired: true },
        }),
      },
    }),
    posts: collection({
      label: 'Posts',
      slugField: 'title',
      path: 'content/posts/*',
      format: { contentField: 'content' },
      schema: {
        title: fields.slug({
          name: { label: 'Title' },
          slug: slugField,
        }),
        publishedAt: fields.date({
          label: 'Published At',
          validation: { isRequired: true },
        }),
        updatedAt: fields.date({
          label: 'Updated At',
          description:
            'Optional — set when meaningfully revised. Drives "dateModified" for SEO.',
        }),
        draft: draftField,
        excerpt: fields.text({
          label: 'Excerpt',
          multiline: true,
        }),
        coverImage: publishableImage(
          fields.image({
            label: 'Cover Image',
            directory: 'public/images/posts',
            publicPath: ASSETS_PUBLIC_PATH,
          })
        ),
        content: makeDocumentField('public/images/posts'),
      },
    }),
    daily: collection({
      label: 'Daily',
      slugField: 'slug',
      path: 'content/daily/*',
      format: { contentField: 'content' },
      schema: {
        slug: fields.slug({
          name: { label: 'Slug (e.g. 7 June, 2026 → 7-june-2026)' },
          slug: slugField,
        }),
        date: fields.date({
          label: 'Date',
          validation: { isRequired: true },
        }),
        draft: draftField,
        content: makeDocumentField('public/images/daily'),
      },
    }),
  },
});
