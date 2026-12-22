/** Settings of one site: general, home page, comments, code and ads. */
import { useEffect, useState } from 'react';
import { Link } from 'wouter';
import { NumberField } from '../appearance/fields';
import { attempt } from '../components/toast';
import {
  Alert,
  Button,
  Card,
  cx,
  Field,
  Input,
  PageHeader,
  Select,
  Spinner,
  Textarea,
} from '../components/ui';
import { LocaleSelect } from '../editor/Translations';
import { errorMessage, get, put } from '../lib/api';
import { useLoad, useSession } from '../lib/session';
import { ReadingForm } from './Reading';

const TABS = [
  ['general', 'General'],
  ['reading', 'Home page'],
  ['discussion', 'Comments'],
  ['code', 'Code & ads'],
] as const;

export default function Settings({ tab = 'general' }: { tab?: string }) {
  return (
    <div className="max-w-2xl">
      <PageHeader title="Settings" />
      <nav aria-label="Settings" className="mb-5 flex flex-wrap gap-1 border-b border-zinc-200">
        {TABS.map(([k, l]) => (
          <Link
            key={k}
            href={`/settings/${k}`}
            aria-current={tab === k ? 'page' : undefined}
            className={cx(
              '-mb-px border-b-2 px-3 py-2 text-sm',
              tab === k
                ? 'border-zinc-900 font-medium'
                : 'border-transparent text-zinc-600 hover:text-zinc-900',
            )}
          >
            {l}
          </Link>
        ))}
      </nav>
      {tab === 'general' && <General />}
      {tab === 'reading' && <ReadingForm />}
      {tab === 'discussion' && <DiscussionForm />}
      {tab === 'code' && <Code />}
    </div>
  );
}

/** Loads one settings object, edits it, saves it. */
function useSetting<T>(path: string, key: string) {
  const data = useLoad(() => get<Record<string, T>>(path), [path]);
  const [v, setV] = useState<T | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (data.data) setV(data.data[key] as T);
  }, [data.data, key]);
  const save = async (body: unknown = v) => {
    setBusy(true);
    const ok = await attempt(() => put(path, body), 'Saved');
    setBusy(false);
    return ok;
  };
  return { v, setV, busy, save, error: data.error };
}

function SaveButton({ busy }: { busy: boolean }) {
  return (
    <Button type="submit" disabled={busy}>
      {busy ? 'Saving…' : 'Save'}
    </Button>
  );
}

function General() {
  const { reload } = useSession();
  const s = useSetting<{ name: string; locale: string; timezone: string }>(
    '/site/settings/general',
    'general',
  );
  if (s.error) return <Alert>{errorMessage(s.error)}</Alert>;
  if (!s.v) return <Spinner />;
  const v = s.v;
  const zones = Intl.supportedValuesOf('timeZone');
  return (
    <Card>
      <form
        className="space-y-4"
        onSubmit={async (e) => {
          e.preventDefault();
          if (await s.save()) await reload();
        }}
      >
        <Field label="Site name" id="set-name">
          <Input
            id="set-name"
            required
            value={v.name}
            onChange={(e) => s.setV({ ...v, name: e.target.value })}
          />
        </Field>
        <Field label="Language" id="set-locale" hint="(of the menus, dates and your posts)">
          <LocaleSelect
            id="set-locale"
            value={v.locale}
            first="Choose a language"
            onChange={(locale) => locale && s.setV({ ...v, locale })}
          />
        </Field>
        <Field label="Time zone" id="set-tz">
          <Select id="set-tz" value={v.timezone} onChange={(e) => s.setV({ ...v, timezone: e.target.value })}>
            {[...new Set([v.timezone, 'UTC', ...zones])].map((z) => (
              <option key={z}>{z}</option>
            ))}
          </Select>
        </Field>
        <p className="text-sm text-zinc-500">
          Logo, tagline and site icon are under Appearance → Logo &amp; site identity.
        </p>
        <SaveButton busy={s.busy} />
      </form>
    </Card>
  );
}

function DiscussionForm() {
  const s = useSetting<{ enabled: boolean; moderation: 'all' | 'links' | 'none'; closeAfterDays: number }>(
    '/site/settings/discussion',
    'discussion',
  );
  const [all, setAll] = useState('');
  if (s.error) return <Alert>{errorMessage(s.error)}</Alert>;
  if (!s.v) return <Spinner />;
  const v = s.v;
  return (
    <Card>
      <form
        className="space-y-4"
        onSubmit={async (e) => {
          e.preventDefault();
          if (await s.save({ ...v, ...(all ? { allPosts: all } : {}) })) setAll('');
        }}
      >
        <label className="flex items-center gap-2 text-sm font-medium">
          <input
            type="checkbox"
            checked={v.enabled}
            onChange={(e) => s.setV({ ...v, enabled: e.target.checked })}
          />
          Let visitors comment on posts
        </label>
        <Field label="New comments" id="dis-mod">
          <Select
            id="dis-mod"
            value={v.moderation}
            onChange={(e) => s.setV({ ...v, moderation: e.target.value as typeof v.moderation })}
          >
            <option value="all">Wait until I approve them (safest)</option>
            <option value="links">Appear at once, except those with links</option>
            <option value="none">Appear at once</option>
          </Select>
        </Field>
        <NumberField
          label="Close comments this many days after publishing (0 = never)"
          min={0}
          max={3650}
          value={v.closeAfterDays}
          onChange={(closeAfterDays) => s.setV({ ...v, closeAfterDays })}
        />
        <Field label="Posts you already have" id="dis-all">
          <Select id="dis-all" value={all} onChange={(e) => setAll(e.target.value)}>
            <option value="">Leave as they are</option>
            <option value="open">Allow comments on all of them</option>
            <option value="closed">Close comments on all of them</option>
          </Select>
        </Field>
        <p className="text-sm text-zinc-500">
          Each post also has its own switch in the editor. Email addresses are not stored, and nothing is
          loaded from other companies.
        </p>
        <SaveButton busy={s.busy} />
      </form>
    </Card>
  );
}

interface CodeSettings {
  ga4: string;
  gtm: string;
  adsense: string;
  head: string;
  body: string;
  adsTxt: string;
  contentScripts: boolean;
}
function Code() {
  const s = useSetting<CodeSettings>('/site/settings/code', 'code');
  if (s.error) return <Alert>{errorMessage(s.error)}</Alert>;
  if (!s.v) return <Spinner />;
  const v = s.v;
  const text = (k: 'ga4' | 'gtm' | 'adsense', label: string, placeholder: string) => (
    <Field label={label} id={`code-${k}`}>
      <Input
        id={`code-${k}`}
        placeholder={placeholder}
        value={v[k]}
        onChange={(e) => s.setV({ ...v, [k]: e.target.value })}
      />
    </Field>
  );
  const area = (k: 'head' | 'body' | 'adsTxt', label: string, hint: string) => (
    <Field label={label} id={`code-${k}`} hint={hint}>
      <Textarea
        id={`code-${k}`}
        rows={4}
        spellCheck={false}
        className="font-mono text-xs"
        value={v[k]}
        onChange={(e) => s.setV({ ...v, [k]: e.target.value })}
      />
    </Field>
  );
  return (
    <Card>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void s.save();
        }}
      >
        {text('ga4', 'Google Analytics', 'G-XXXXXXXXXX')}
        {text('gtm', 'Google Tag Manager', 'GTM-XXXXXXX')}
        {text('adsense', 'Google AdSense', 'ca-pub-1234567890123456')}
        <p className="text-sm text-zinc-500">
          AdSense shows Auto ads, and /ads.txt is answered with your line unless you write your own below.
        </p>
        {area('head', 'Code for the head', '(before </head> on every page)')}
        {area('body', 'Code for the end of the page', '(before </body> on every page)')}
        {area('adsTxt', 'ads.txt', '(leave empty for the AdSense line)')}
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={v.contentScripts}
            onChange={(e) => s.setV({ ...v, contentScripts: e.target.checked })}
          />
          Let scripts and frames in Custom HTML blocks run (calculators, embedded tools)
        </label>
        <Alert tone="info">
          Anything here runs for every visitor. Only add code you trust: while it is on, pages use a looser
          security policy and may load slower.
        </Alert>
        <SaveButton busy={s.busy} />
      </form>
    </Card>
  );
}
