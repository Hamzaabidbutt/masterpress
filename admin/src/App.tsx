import { lazy, Suspense } from 'react';
import { Redirect, Route, Router, Switch } from 'wouter';
import { Layout } from './components/Layout';
import { Toaster } from './components/toast';
import { Empty, Spinner } from './components/ui';
import { useSession } from './lib/session';
import { Connect } from './routes/Connect';
import { Invite } from './routes/Invite';
import { Login } from './routes/Login';

// The editor (Tiptap) and media encoder are the heavy parts: load them only when visited.
const Dashboard = lazy(() => import('./routes/Dashboard'));
const Posts = lazy(() => import('./routes/Posts'));
const Editor = lazy(() => import('./routes/Editor'));
const Media = lazy(() => import('./routes/Media'));
const Terms = lazy(() => import('./routes/Terms'));
const ContentTypes = lazy(() => import('./routes/ContentTypes'));
const Members = lazy(() => import('./routes/Members'));
const Network = lazy(() => import('./routes/Network'));
const Account = lazy(() => import('./routes/Account'));
const Appearance = lazy(() => import('./routes/Appearance'));
const PreviewTab = lazy(() => import('./routes/PreviewTab'));
const Comments = lazy(() => import('./routes/Comments'));
const Settings = lazy(() => import('./routes/Settings'));
const Users = lazy(() => import('./routes/Users'));
const Menus = lazy(() => import('./routes/Menus'));
const SeoSettings = lazy(() => import('./routes/SeoSettings'));
const Redirects = lazy(() => import('./routes/Redirects'));
const Backups = lazy(() => import('./routes/Backups'));
const Links = lazy(() => import('./routes/Links'));
const Usage = lazy(() => import('./routes/Usage'));
const Import = lazy(() => import('./routes/Import'));

export function App() {
  const { me, loading, site } = useSession();
  return (
    <Router base="/admin">
      <Switch>
        <Route path="/invite" component={Invite} />
        {/* Outside the sign-in redirect: it keeps the app's request (the query string) through sign-in. */}
        <Route path="/connect" component={Connect} />
        <Route path="/login">{me ? <Redirect to="/" /> : <Login />}</Route>
        <Route>
          {loading ? (
            <div className="grid min-h-screen place-items-center">
              <Spinner />
            </div>
          ) : !me ? (
            <Redirect to="/login" />
          ) : (
            <>
              <Suspense
                fallback={
                  <div className="grid min-h-screen place-items-center">
                    <Spinner />
                  </div>
                }
              >
                <Switch>
                  {/* Full-screen pages, without the menu. */}
                  {site && (
                    <Route path="/new/:type">
                      {(p) => <Editor key={`new-${site.id}-${p.type}`} type={p.type} />}
                    </Route>
                  )}
                  {site && (
                    <Route path="/edit/:id">
                      {(p) => <Editor key={`${site.id}-${p.id}`} id={Number(p.id)} />}
                    </Route>
                  )}
                  {site && (
                    <Route path="/preview/:id">
                      {(p) => <PreviewTab key={p.id} id={Number(p.id)} siteId={site.id} />}
                    </Route>
                  )}
                  {site && <Route path="/customize">{() => <Appearance key={site.id} />}</Route>}
                  <Route>
                    <Layout>
                      <Suspense fallback={<Spinner />}>
                        <Switch>
                          <Route path="/network" component={Network} />
                          <Route path="/users" component={Users} />
                          <Route path="/account" component={Account} />
                          <Route path="/usage" component={Usage} />
                          {!site ? (
                            <Route>
                              <Empty>You are not a member of any site yet.</Empty>
                            </Route>
                          ) : (
                            <>
                              <Route path="/" component={Dashboard} />
                              <Route path="/posts/:type">
                                {(p) => <Posts key={site.id + p.type} type={p.type} />}
                              </Route>
                              <Route path="/media" component={Media} />
                              <Route path="/terms/:taxonomy">
                                {(p) => <Terms key={site.id + p.taxonomy} taxonomy={p.taxonomy} />}
                              </Route>
                              <Route path="/content-types" component={ContentTypes} />
                              <Route path="/members" component={Members} />
                              <Route path="/comments" component={Comments} />
                              <Route path="/appearance">
                                <Redirect to="/customize" />
                              </Route>
                              <Route path="/menus" component={Menus} />
                              <Route path="/settings/:tab?">
                                {(p) => <Settings key={site.id} tab={p.tab} />}
                              </Route>
                              <Route path="/seo" component={SeoSettings} />
                              <Route path="/redirects" component={Redirects} />
                              <Route path="/backups" component={Backups} />
                              <Route path="/links" component={Links} />
                              <Route path="/import" component={Import} />
                              <Route>
                                <Empty>Page not found.</Empty>
                              </Route>
                            </>
                          )}
                        </Switch>
                      </Suspense>
                    </Layout>
                  </Route>
                </Switch>
              </Suspense>
              <Toaster />
            </>
          )}
        </Route>
      </Switch>
    </Router>
  );
}
