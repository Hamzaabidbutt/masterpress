import { makeFooter, makeHeader, makeSidebar } from './build';
import type { Preset } from './index';

const all = { all: true as const };

export const business: Preset = {
  name: 'business',
  label: 'Business',
  description:
    'Top bar with contact details and social links, a transparent header with a call-to-action on the home page, full-width pages and a four-column footer.',
  customizer: {
    colors: {
      palette: [
        '#0f766e',
        '#115e59',
        '#0b1324',
        '#334155',
        '#64748b',
        '#e2e8f0',
        '#f1f5f9',
        '#ffffff',
        '#ffffff',
      ],
    },
    typography: { heading: 'geometric', body: 'system', headingWeight: 800 },
    single: {
      page: {
        style: 'full',
        sidebar: 'none',
        title: 'above',
        featured: 'above',
        breadcrumbs: false,
        meta: [],
        related: false,
        prevNext: false,
      },
    },
  },
  parts: [
    {
      kind: 'header',
      name: 'Business header',
      conditions: all,
      priority: 10,
      data: makeHeader({
        desktop: {
          top: {
            height: 40,
            background: 'p3',
            text: 'p8',
            slots: {
              left: [{ id: 'contact', type: 'contact', items: ['phone', 'email'] }],
              right: [{ id: 'social', type: 'social' }],
            },
          },
          main: {
            height: 84,
            slots: {
              left: [{ id: 'logo', type: 'logo', showTagline: false }],
              right: [
                { id: 'nav', type: 'nav', menu: 'primary', label: 'Main' },
                { id: 'cta', type: 'button', label: 'Get in touch', url: '/contact', style: 'primary' },
              ],
            },
          },
        },
        mobile: {
          main: {
            height: 64,
            slots: {
              left: [{ id: 'logo', type: 'logo', showTagline: false }],
              right: [{ id: 'toggle', type: 'toggle', label: 'Menu' }],
            },
          },
        },
        drawer: [
          { id: 'dnav', type: 'nav', menu: 'primary', label: 'Main' },
          { id: 'dcta', type: 'button', label: 'Get in touch', url: '/contact', style: 'primary' },
          { id: 'dcontact', type: 'contact', items: ['phone', 'email', 'address'] },
        ],
        transparentOn: ['front'],
      }),
    },
    {
      kind: 'sidebar',
      name: 'Primary sidebar',
      conditions: all,
      priority: 10,
      data: makeSidebar('primary', [
        { id: 'search', type: 'search', title: '' },
        {
          id: 'recent',
          type: 'recent-posts',
          title: 'Latest news',
          postType: 'post',
          count: 4,
          showDate: true,
          showImage: true,
        },
      ]),
    },
    {
      kind: 'sidebar',
      name: 'Footer: news',
      conditions: all,
      priority: 10,
      data: makeSidebar('footer-news', [
        {
          id: 'fnews',
          type: 'recent-posts',
          title: 'News',
          postType: 'post',
          count: 3,
          showDate: false,
          showImage: false,
        },
      ]),
    },
    {
      kind: 'footer',
      name: 'Business footer',
      conditions: all,
      priority: 10,
      data: makeFooter({
        main: {
          background: 'p3',
          text: 'p8',
          stack: 'tablet',
          cols: [
            [{ id: 'flogo', type: 'logo', showTagline: true }],
            [{ id: 'fnav', type: 'nav', menu: 'footer', label: 'Company' }],
            [{ id: 'fnews', type: 'widgets', sidebar: 'footer-news' }],
            [
              { id: 'fcontact', type: 'contact', items: ['phone', 'email', 'address'] },
              { id: 'fsocial', type: 'social' },
            ],
          ],
        },
        bottom: {
          background: 'p3',
          text: 'p6',
          align: 'center',
          cols: [[{ id: 'copy', type: 'copyright', text: '© {year} {site_title}. All rights reserved.' }]],
        },
      }),
    },
  ],
  menus: [
    { name: 'Primary', location: 'primary', items: [{ label: 'Home', kind: 'home' }] },
    { name: 'Footer', location: 'footer', items: [{ label: 'Home', kind: 'home' }] },
  ],
};
