/**
 * Starter presets ("Blog", "Business"). Plain data: applying one writes its customizer settings,
 * theme parts and demo menus. More presets can be added without code changes elsewhere.
 */
import type { Conditions, Customizer, FooterData, HeaderData, HookData, SidebarData } from '../schema';
import { blog } from './blog';
import { business } from './business';

export interface PresetPart<K extends string, T> {
  kind: K;
  name: string;
  conditions: Conditions;
  priority: number;
  data: T;
  hook?: string | null;
}

export interface PresetMenuItem {
  label: string;
  kind: 'home' | 'custom';
  url?: string;
  children?: PresetMenuItem[];
}

export interface Preset {
  name: string;
  label: string;
  description: string;
  customizer: Partial<Record<keyof Customizer, unknown>>;
  parts: Array<
    | PresetPart<'header', HeaderData>
    | PresetPart<'footer', FooterData>
    | PresetPart<'sidebar', SidebarData>
    | PresetPart<'hook', HookData>
  >;
  menus: Array<{ name: string; location: string; items: PresetMenuItem[] }>;
}

export const PRESETS: Record<string, Preset> = { blog, business };
