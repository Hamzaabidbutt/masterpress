/**
 * Imported content must open in the editor unchanged: every post of two real WordPress exports, converted
 * by the importer, is loaded into the Tiptap editor with content checking on, and the editor's own JSON
 * keeps the same blocks, text and images.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { htmlToDoc, type PMNode, parseWxr, planImport } from '@masterpress/shared/import';
import { Editor } from '@tiptap/react';
import { describe, expect, it } from 'vitest';
import { extensions } from '../src/editor/extensions';

const fixture = (name: string) => readFileSync(resolve(__dirname, '../../tests/fixtures/wxr', name), 'utf8');

const text = (n: PMNode): string => n.text ?? (n.content ?? []).map(text).join('|');
const count = (n: PMNode, type: string): number =>
  (n.type === type ? 1 : 0) + (n.content ?? []).reduce((s, c) => s + count(c, type), 0);

describe('imported posts open in the editor', () => {
  for (const name of ['themeunittestdata.wordpress.xml', 'a11y-theme-unit-test-data.xml']) {
    it(name, () => {
      const data = parseWxr(fixture(name));
      const plan = planImport(data, {
        postTypes: ['post', 'page'],
        taxonomies: ['category', 'post_tag'],
        includeDrafts: true,
      });
      for (const p of plan.posts) {
        const { doc } = htmlToDoc(p.content);
        const errors: string[] = [];
        const editor = new Editor({
          extensions: extensions(),
          content: doc,
          enableContentCheck: true,
          onContentError: ({ error }) => errors.push(error.message),
        });
        const back = editor.getJSON() as PMNode;
        editor.destroy();
        expect(errors, p.title).toEqual([]);
        const original = doc as PMNode;
        if (!doc.content.length) continue;
        expect(back.content?.length, p.title).toBe(doc.content.length);
        expect(text(back), p.title).toBe(text(original));
        for (const t of ['image', 'embed', 'table', 'listItem', 'link'])
          expect(count(back, t), `${p.title}: ${t}`).toBe(count(original, t));
      }
    }, 60_000);
  }
});
