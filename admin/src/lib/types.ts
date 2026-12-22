import type { Role } from '@masterpress/shared/schemas';

export interface Me {
  user: { id: number; email: string; displayName: string; isSuperadmin: boolean };
  sites: Array<{ id: number; name: string; handle: string; role: Role; origin: string | null }>;
}
export interface PostType {
  name: string;
  labelSingular: string;
  labelPlural: string;
  hierarchical: boolean;
  public: boolean;
  hasArchive: boolean;
  rewriteBase: string;
  supports: string[];
}
export interface Taxonomy {
  name: string;
  labelSingular: string;
  labelPlural: string;
  hierarchical: boolean;
  rewriteBase: string;
  objectTypes: string[];
}
export interface Term {
  id: number;
  taxonomy: string;
  name: string;
  slug: string;
  parentId: number | null;
  description: string | null;
  path: string;
  postCount: number;
}
export type PostStatus = 'draft' | 'pending' | 'scheduled' | 'published' | 'private' | 'trash';
export interface PostListItem {
  id: number;
  type: string;
  status: PostStatus;
  slug: string;
  path: string | null;
  title: string;
  authorId: number;
  publishedAt: number | null;
  scheduledFor: number | null;
  updatedAt: number;
}
export interface MediaItem {
  id: number;
  filename: string;
  mime: string;
  kind: 'image' | 'video' | 'audio' | 'file';
  width: number | null;
  height: number | null;
  bytes: number;
  url: string;
  lqip: string | null;
  alt: string | null;
  caption: string | null;
  title: string | null;
  variants: Array<{ w: number; h: number | null; fmt: string; url: string }>;
  createdAt: number;
}
export interface FieldGroup {
  id: number;
  title: string;
  location: { postTypes: string[] };
  fields: import('@masterpress/shared/content').FieldDef[];
  active: boolean;
}
