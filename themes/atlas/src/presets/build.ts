/** Helpers that build fully-defaulted layouts for presets (and the admin's "new header/footer"). */
import {
  type Element,
  FooterData,
  FooterRow,
  HeaderData,
  HeaderRow,
  SidebarData,
  type Widget,
} from '../schema';

type SlotFill = Partial<Record<'left' | 'centerLeft' | 'center' | 'centerRight' | 'right', Element[]>>;
type RowOpts = Partial<Omit<HeaderRow, 'slots'>> & { slots?: SlotFill };

export function headerRow(o: RowOpts = {}): HeaderRow {
  return HeaderRow.parse({
    ...o,
    slots: { left: [], centerLeft: [], center: [], centerRight: [], right: [], ...o.slots },
  });
}

export function makeHeader(o: {
  desktop?: Partial<Record<'top' | 'main' | 'bottom', RowOpts>>;
  mobile?: Partial<Record<'top' | 'main' | 'bottom', RowOpts>>;
  drawer?: Element[];
  sticky?: HeaderData['sticky'];
  transparentOn?: string[];
  shrink?: boolean;
}): HeaderData {
  const set = (s: Partial<Record<'top' | 'main' | 'bottom', RowOpts>> = {}) => ({
    top: headerRow({ height: 40, ...s.top }),
    main: headerRow({ height: 72, ...s.main }),
    bottom: headerRow({ height: 48, ...s.bottom }),
  });
  return HeaderData.parse({
    desktop: set(o.desktop),
    mobile: set(o.mobile),
    drawer: o.drawer ?? [],
    sticky: o.sticky ?? 'none',
    transparentOn: o.transparentOn ?? [],
    shrink: o.shrink ?? false,
  });
}

type FRowOpts = Partial<Omit<FooterRow, 'cols'>> & { cols?: Element[][]; visible?: boolean };
export function makeFooter(o: Partial<Record<'top' | 'main' | 'bottom', FRowOpts>>): FooterData {
  const row = (r: FRowOpts = {}, visible: boolean) => ({
    ...FooterRow.parse({ ...r, columns: r.columns ?? Math.max(1, r.cols?.length ?? 1) }),
    visible: r.visible ?? visible,
  });
  return FooterData.parse({ top: row(o.top, false), main: row(o.main, true), bottom: row(o.bottom, true) });
}

export const makeSidebar = (handle: string, widgets: Widget[], sticky = false): SidebarData =>
  SidebarData.parse({ handle, widgets, sticky });
