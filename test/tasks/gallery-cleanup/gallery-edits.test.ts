import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { addCategory, removeCategoryGallerySection } from '../../../src/tasks/gallery-cleanup/gallery-edits.ts';
import { fakeWiki } from '../../helpers/fake-wiki.ts';
import { loadSiteInfo } from '../../helpers/siteinfo.ts';

const client = fakeWiki(() => {
  throw new Error('gallery edits must not call the API');
});
loadSiteInfo(client);

describe('addCategory', () => {
  const CATEGORY = 'Category:Images of Hero';

  test('after the last category tag', () => {
    assert.equal(
      addCategory(client, '{{Information|desc=Hero}}\n[[Category:Images from Example Game]]\n[[Category:Renders]]\n{{Trailing}}', CATEGORY),
      '{{Information|desc=Hero}}\n[[Category:Images from Example Game]]\n[[Category:Renders]]\n[[Category:Images of Hero]]\n{{Trailing}}',
    );
  });

  test('at the end when there is none, or as the whole text', () => {
    assert.equal(addCategory(client, 'A description.\n', CATEGORY), 'A description.\n\n[[Category:Images of Hero]]');
    assert.equal(addCategory(client, '', 'Images of Hero'), '[[Category:Images of Hero]]');
  });

  test('unchanged when tagged already, in any spelling', () => {
    const text = 'x\n[[category:Images_of_Hero|sort key]]';
    assert.equal(addCategory(client, text, CATEGORY), text);
  });

  test('a tag in a comment does not count', () => {
    assert.equal(addCategory(client, 'x <!-- [[Category:Images of Hero]] -->', CATEGORY), 'x <!-- [[Category:Images of Hero]] -->\n\n[[Category:Images of Hero]]');
  });
});

describe('removeCategoryGallerySection', () => {
  const CATEGORY = 'Category:Images of Hero';
  const pointers = ['main', 'see also', 'see'];
  const remove = (text: string, from?: string) =>
    removeCategoryGallerySection(client, text, CATEGORY, { pointers, ...(from === undefined ? {} : { from }) });

  test('removes a ==Gallery== section pointing only to the image category', () => {
    const { text, rewrites } = remove(
      'Intro.\n\n==Gallery==\n{{main|:Category:Images of Hero|t1=Images of Hero}}\n\n==Etymology==\nText.',
      'Hero/Gallery',
    );
    assert.equal(text, 'Intro.\n\n==Etymology==\nText.');
    assert.deepEqual(rewrites, [
      { kind: 'template', from: 'Hero/Gallery', before: '{{main|:Category:Images of Hero|t1=Images of Hero}}', after: '' },
      { kind: 'template', from: 'Hero/Gallery', before: '==Gallery==', after: '' },
    ]);
  });

  test('handles heading spacing, template casing, underscores and trailing section', () => {
    assert.equal(
      remove('Intro.\n\n== Gallery ==\n{{See_also|category:Images_of_Hero}}').text,
      'Intro.',
    );
    assert.equal(
      remove('Intro.\n\n== Gallery==\n{{Main|:Category:Images of Hero}}\n\n').text,
      'Intro.',
    );
  });

  test('leaves non-Gallery sections pointing to the category untouched', () => {
    const input = '===Merchandise===\n{{main|:Category:Images of Hero|t1=Images of Hero}}\nFigures.\n\n==Etymology==\nText.';
    assert.deepEqual(remove(input), { text: input, rewrites: [] });
  });

  test('leaves ==Gallery== sections with extra content, subsections or other targets untouched', () => {
    const withGallery = '==Gallery==\n{{main|:Category:Images of Hero}}\n<gallery>\nHero.png\n</gallery>';
    assert.deepEqual(remove(withGallery), { text: withGallery, rewrites: [] });

    const withSub = '==Gallery==\n{{main|:Category:Images of Hero}}\n===Concept art===\nText.';
    assert.deepEqual(remove(withSub), { text: withSub, rewrites: [] });

    const withOther = '==Gallery==\n{{main|:Category:Images of Hero|Hero/Other appearances}}';
    assert.deepEqual(remove(withOther), { text: withOther, rewrites: [] });
  });

  test('ignores masked regions', () => {
    const commented = '<!--\n==Gallery==\n{{main|:Category:Images of Hero}}\n-->\n==Etymology==';
    assert.deepEqual(remove(commented), { text: commented, rewrites: [] });
  });
});
