export { matchScore, pageFacts, pickPart } from './conditions';
export { colorValue, customizerCss, layoutCss } from './customizer';
export { html, Raw, raw } from './html';
export {
  collectNeeds,
  inlineCss,
  type Resolved,
  renderPage,
  resolveLayout,
  speculationRules,
} from './render';
export type * from './types';
export const THEME_NAME = 'atlas';
/** Menu locations the theme's elements reference by default. */
export const MENU_LOCATIONS = [
  { handle: 'primary', label: 'Primary' },
  { handle: 'secondary', label: 'Secondary' },
  { handle: 'footer', label: 'Footer' },
] as const;
