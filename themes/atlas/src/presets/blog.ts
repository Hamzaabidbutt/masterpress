import { makeFooter, makeHeader, makeSidebar } from './build';
import type { Preset } from './index';

const all = { all: true as const };

export const blog: Preset = {
  name: 'blog',
  label: 'Blog',
  description:
    'Logo left, menu right, a right sidebar with search, recent posts and categories, three-column footer.',
  customizer: {},
  parts: [
    {
      kind: 'header',
      name: 'Main header',
      conditions: all,
      priority: 10,
      data: makeHeader({
        desktop: {
          main: {
            height: 76,
            border: true,
            slots: {
              left: [{ id: 'logo', type: 'logo', showTagline: false }],
              right: [
                { id: 'nav', type: 'nav', menu: 'primary', label: 'Main' },
                { id: 'search', type: 'search', style: 'icon' },
              ],
            },
          },
        },
        mobile: {
          main: {
            height: 60,
            border: true,
            slots: {
              left: [{ id: 'logo', type: 'logo', showTagline: false }],
              right: [
                { id: 'search', type: 'search', style: 'icon' },
                { id: 'toggle', type: 'toggle', label: 'Menu' },
              ],
            },
          },
        },
        drawer: [
          { id: 'dnav', type: 'nav', menu: 'primary', label: 'Main' },
          { id: 'dsearch', type: 'search', style: 'form' },
          { id: 'dsocial', type: 'social' },
        ],
        sticky: 'main',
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
          title: 'Recent posts',
          postType: 'post',
          count: 5,
          showDate: true,
          showImage: false,
        },
        {
          id: 'cats',
          type: 'terms',
          title: 'Categories',
          taxonomy: 'category',
          style: 'list',
          showCount: true,
        },
      ]),
    },
    {
      kind: 'sidebar',
      name: 'Footer: about',
      conditions: all,
      priority: 10,
      data: makeSidebar('footer-about', [
        {
          id: 'tags',
          type: 'terms',
          title: 'Topics',
          taxonomy: 'post_tag',
          style: 'cloud',
          showCount: false,
        },
      ]),
    },
    {
      kind: 'footer',
      name: 'Main footer',
      conditions: all,
      priority: 10,
      data: makeFooter({
        main: {
          background: 'p7',
          cols: [
            [
              { id: 'flogo', type: 'logo', showTagline: true },
              { id: 'fsocial', type: 'social' },
            ],
            [{ id: 'fnav', type: 'nav', menu: 'footer', label: 'Footer' }],
            [{ id: 'fwidgets', type: 'widgets', sidebar: 'footer-about' }],
          ],
        },
        bottom: {
          align: 'center',
          cols: [[{ id: 'copy', type: 'copyright', text: '© {year} {site_title}' }]],
        },
      }),
    },
  ],
  menus: [
    { name: 'Primary', location: 'primary', items: [{ label: 'Home', kind: 'home' }] },
    { name: 'Footer', location: 'footer', items: [{ label: 'Home', kind: 'home' }] },
  ],
};
