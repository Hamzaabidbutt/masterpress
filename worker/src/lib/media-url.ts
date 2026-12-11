/** Base URL for media: the MEDIA_HOST custom domain, or the Worker's dev route for *.localhost. */
export function mediaBase(env: { MEDIA_HOST: string; ENVIRONMENT: string }): string {
  const h = env.MEDIA_HOST;
  if (env.ENVIRONMENT !== 'production' && (h === 'localhost' || h.endsWith('.localhost')))
    return '/_mp/media/';
  return `https://${h}/`;
}
