import { describe, expect, it } from 'vitest';
import {
  buildPostPath,
  type FieldDef,
  FieldGroupInput,
  isReservedPath,
  normalizePath,
  PostTypeInput,
  referencedIds,
  termPath,
  validateMeta,
} from '../src/content';

const fields = FieldGroupInput.parse({
  title: 'Product',
  location: { postTypes: ['product'] },
  fields: [
    { name: 'price', label: 'Price', type: 'number', min: 0, required: true },
    { name: 'qty', label: 'Qty', type: 'number', integer: true },
    {
      name: 'size',
      label: 'Size',
      type: 'select',
      options: [
        { value: 's', label: 'S' },
        { value: 'm', label: 'M' },
      ],
      multiple: true,
    },
    { name: 'site', label: 'Site', type: 'url' },
    { name: 'on_sale', label: 'On sale', type: 'checkbox' },
    { name: 'launch', label: 'Launch', type: 'date' },
    { name: 'hero', label: 'Hero', type: 'image' },
    { name: 'related', label: 'Related', type: 'relationship', postTypes: ['product'], max: 2 },
    { name: 'brand', label: 'Brand', type: 'color' },
  ],
}).fields as FieldDef[];

describe('validateMeta', () => {
  it('normalizes valid values', () => {
    const { values, errors } = validateMeta(fields, {
      price: ' 9.50 ',
      qty: '3',
      size: '["m","s","m"]',
      site: 'https://ex.com',
      on_sale: 'true',
      launch: '2026-12-01',
      hero: '42',
      related: '[5,7]',
      brand: '#AABBCC',
      free_key: 'x',
    });
    expect(errors).toEqual({});
    expect(values).toEqual({
      price: '9.5',
      qty: '3',
      size: '["m","s"]',
      site: 'https://ex.com/',
      on_sale: '1',
      launch: '2026-12-01',
      hero: '42',
      related: '[5,7]',
      brand: '#aabbcc',
      free_key: 'x',
    });
    expect(referencedIds(fields, values)).toEqual({ media: [42], posts: [5, 7] });
  });

  it('reports field errors', () => {
    const { errors } = validateMeta(
      fields,
      {
        price: '-1',
        qty: '1.5',
        size: '["xl"]',
        site: 'javascript:alert(1)',
        on_sale: 'maybe',
        launch: '2026-13-45',
        hero: 'x',
        related: '[1,2,3]',
        brand: 'red',
        'bad key!': '1',
      },
      { requireAll: true },
    );
    expect(Object.keys(errors).sort()).toEqual(
      ['bad key!', 'brand', 'hero', 'launch', 'on_sale', 'price', 'qty', 'related', 'site', 'size'].sort(),
    );
    expect(validateMeta(fields, {}, { requireAll: true }).errors).toEqual({ price: 'Price is required' });
  });

  it('rejects duplicate field names and reserved-looking type names', () => {
    expect(() =>
      FieldGroupInput.parse({
        title: 'x',
        location: { postTypes: ['post'] },
        fields: [
          { name: 'a', label: 'A', type: 'text' },
          { name: 'a', label: 'A2', type: 'text' },
        ],
      }),
    ).toThrow();
    expect(() =>
      PostTypeInput.parse({ name: 'Bad-Name', labelSingular: 'x', labelPlural: 'x', rewriteBase: 'x' }),
    ).toThrow();
    expect(() =>
      PostTypeInput.parse({ name: 'product', labelSingular: 'P', labelPlural: 'Ps', rewriteBase: '../etc' }),
    ).toThrow();
  });
});

describe('permalinks', () => {
  const base = {
    slug: 'hello',
    rewriteBase: '',
    hierarchical: false,
    structure: '/%postname%/',
    publishedAt: 1767225599,
    timezone: 'UTC',
  };
  it('builds post paths for each structure in the site timezone', () => {
    expect(buildPostPath({ ...base, type: 'post' })).toBe('/hello');
    // 2025-12-31T23:59:59Z is already 2026-01-01 in Tokyo
    expect(buildPostPath({ ...base, type: 'post', structure: '/%year%/%monthnum%/%postname%/' })).toBe(
      '/2025/12/hello',
    );
    expect(
      buildPostPath({
        ...base,
        type: 'post',
        structure: '/%year%/%monthnum%/%day%/%postname%/',
        timezone: 'Asia/Tokyo',
      }),
    ).toBe('/2026/01/01/hello');
    expect(
      buildPostPath({
        ...base,
        type: 'post',
        structure: '/%category%/%postname%/',
        categoryPath: 'news/local',
      }),
    ).toBe('/news/local/hello');
    expect(buildPostPath({ ...base, type: 'post', localePrefix: 'fr' })).toBe('/fr/hello');
  });
  it('builds page and CPT paths', () => {
    expect(buildPostPath({ ...base, type: 'page', hierarchical: true, parentPath: '/docs' })).toBe(
      '/docs/hello',
    );
    expect(buildPostPath({ ...base, type: 'page', hierarchical: true })).toBe('/hello');
    expect(buildPostPath({ ...base, type: 'product', rewriteBase: 'shop/items' })).toBe('/shop/items/hello');
  });
  it('normalizes and reserves paths', () => {
    expect(normalizePath('//a///b/')).toBe('/a/b');
    expect(termPath('category', ['news', 'local'])).toBe('/category/news/local');
    expect(isReservedPath('/admin')).toBe(true);
    expect(isReservedPath('/api/v1')).toBe(true);
    expect(isReservedPath('/sitemap.xml')).toBe(true);
    expect(isReservedPath('/administrator-guide')).toBe(false);
  });
});
