/**
 * Minimal software WebAuthn authenticator (ES256, "none" attestation, UV set) for driving the real
 * passkey endpoints in tests. Not for production use.
 */
const enc = new TextEncoder();

export const b64url = (b: Uint8Array) =>
  btoa(String.fromCharCode(...b))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const fromB64url = (s: string) =>
  Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (c) =>
    c.charCodeAt(0),
  );
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
const sha256 = async (b: Uint8Array) => new Uint8Array(await crypto.subtle.digest('SHA-256', b));
const u32 = (n: number) => new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);

// ── tiny CBOR encoder (ints, byte/text strings, maps) ──
type Cbor = number | string | Uint8Array | Map<Cbor, Cbor>;
function head(major: number, n: number): Uint8Array {
  if (n < 24) return new Uint8Array([(major << 5) | n]);
  if (n < 256) return new Uint8Array([(major << 5) | 24, n]);
  if (n < 65536) return new Uint8Array([(major << 5) | 25, n >> 8, n & 255]);
  return concat(new Uint8Array([(major << 5) | 26]), u32(n));
}
function cbor(v: Cbor): Uint8Array {
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === 'string') {
    const b = enc.encode(v);
    return concat(head(3, b.length), b);
  }
  if (v instanceof Uint8Array) return concat(head(2, v.length), v);
  const parts: Uint8Array[] = [head(5, v.size)];
  for (const [k, val] of v) parts.push(cbor(k), cbor(val));
  return concat(...parts);
}

/** WebCrypto ECDSA gives raw r||s; WebAuthn wants DER. */
function rawToDer(sig: Uint8Array): Uint8Array {
  const int = (b: Uint8Array) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    let x = b.slice(i);
    if (x[0]! & 0x80) x = concat(new Uint8Array([0]), x);
    return concat(new Uint8Array([2, x.length]), x);
  };
  const body = concat(int(sig.slice(0, 32)), int(sig.slice(32)));
  return concat(new Uint8Array([0x30, body.length]), body);
}

export class SoftAuthenticator {
  private keys?: CryptoKeyPair;
  private counter = 0;
  credentialId = crypto.getRandomValues(new Uint8Array(16));
  userHandle?: string;

  constructor(
    readonly rpId: string,
    readonly origin: string,
  ) {}

  get id() {
    return b64url(this.credentialId);
  }

  async register(
    options: { challenge: string; user: { id: string } },
    opts: { flags?: number; origin?: string } = {},
  ) {
    this.keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    this.userHandle = options.user.id;
    const jwk = (await crypto.subtle.exportKey('jwk', this.keys.publicKey)) as JsonWebKey;
    const cose = cbor(
      new Map<Cbor, Cbor>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, fromB64url(jwk.x!)],
        [-3, fromB64url(jwk.y!)],
      ]),
    );
    const authData = concat(
      await sha256(enc.encode(this.rpId)),
      new Uint8Array([opts.flags ?? 0x45]), // UP | UV | AT
      u32(this.counter),
      new Uint8Array(16), // aaguid
      new Uint8Array([0, this.credentialId.length]),
      this.credentialId,
      cose,
    );
    const clientDataJSON = enc.encode(
      JSON.stringify({
        type: 'webauthn.create',
        challenge: options.challenge,
        origin: opts.origin ?? this.origin,
        crossOrigin: false,
      }),
    );
    const attestationObject = cbor(
      new Map<Cbor, Cbor>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', authData],
      ]),
    );
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      response: {
        clientDataJSON: b64url(clientDataJSON),
        attestationObject: b64url(attestationObject),
        transports: ['internal'],
      },
      clientExtensionResults: {},
      authenticatorAttachment: 'platform',
    };
  }

  async login(
    options: { challenge: string },
    opts: { flags?: number; origin?: string; counter?: number } = {},
  ) {
    if (!this.keys) throw new Error('register first');
    this.counter = opts.counter ?? this.counter + 1;
    const authData = concat(
      await sha256(enc.encode(this.rpId)),
      new Uint8Array([opts.flags ?? 0x05]),
      u32(this.counter),
    );
    const clientDataJSON = enc.encode(
      JSON.stringify({
        type: 'webauthn.get',
        challenge: options.challenge,
        origin: opts.origin ?? this.origin,
        crossOrigin: false,
      }),
    );
    const raw = new Uint8Array(
      await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        this.keys.privateKey,
        concat(authData, await sha256(clientDataJSON)),
      ),
    );
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      response: {
        authenticatorData: b64url(authData),
        clientDataJSON: b64url(clientDataJSON),
        signature: b64url(rawToDer(raw)),
        userHandle: this.userHandle,
      },
      clientExtensionResults: {},
      authenticatorAttachment: 'platform',
    };
  }
}

/** Cookie-aware client for the admin host. */
export class AdminClient {
  cookies = new Map<string, string>();
  bookmark?: string;
  site?: number;
  readonly ip = `203.0.113.${Math.floor(Math.random() * 250) + 1}-${crypto.randomUUID().slice(0, 8)}`;
  constructor(
    private readonly fetcher: { fetch(input: string, init?: RequestInit): Promise<Response> },
    readonly base = 'https://admin.test',
  ) {}

  async req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const h: Record<string, string> = {
      'content-type': 'application/json',
      origin: this.base,
      'x-mp-request': '1',
      'sec-fetch-site': 'same-origin',
      'cf-connecting-ip': this.ip,
      ...headers,
    };
    if (this.cookies.size) h.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    if (this.bookmark) h['x-mp-bookmark'] = this.bookmark;
    if (this.site) h['x-mp-site'] = String(this.site);
    const res = await this.fetcher.fetch(`${this.base}${path}`, {
      method,
      headers: h,
      body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body),
    });
    for (const sc of res.headers.getSetCookie()) {
      const [pair, ...attrs] = sc.split(';');
      const [k, v] = pair!.split('=') as [string, string];
      if (attrs.some((a) => /max-age=0\b/i.test(a.trim())) || v === '') this.cookies.delete(k.trim());
      else this.cookies.set(k.trim(), v);
    }
    const bm = res.headers.get('x-mp-bookmark');
    if (bm) this.bookmark = bm;
    return res;
  }

  /** Multipart upload with an explicit Content-Length (the media endpoint requires one). */
  async upload<T = Record<string, unknown>>(path: string, form: FormData) {
    const encoded = new Response(form);
    const body = await encoded.arrayBuffer();
    return this.json<T>('POST', path, new Uint8Array(body), {
      'content-type': encoded.headers.get('content-type')!,
      'content-length': String(body.byteLength),
    });
  }

  async json<T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ) {
    const res = await this.req(method, path, body, headers);
    return { status: res.status, body: (await res.json()) as T, res };
  }
}
