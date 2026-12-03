/**
 * Page security headers. Each page response gets a per-request nonce CSP (Next.js applies the nonce to its own
 * scripts). API, webhook and health routes are excluded here and set their own strict headers (lib/api/http.ts).
 */
import { NextResponse, type NextRequest } from 'next/server';

export function proxy(request: NextRequest) {
  const nonce = btoa(crypto.randomUUID());
  const dev = process.env.NODE_ENV !== 'production';
  // Sign in with Google (Google Identity Services): its script, button iframe, styles and token calls.
  const gsi = process.env.GOOGLE_CLIENT_ID ? ' https://accounts.google.com/gsi/' : '';
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ''}`,
    // React style attributes and dev-mode style injection need inline styles; scripts stay nonce-only.
    `style-src 'self' 'unsafe-inline'${gsi ? ' https://accounts.google.com/gsi/style' : ''}`,
    "img-src 'self' blob: data:",
    "media-src 'self' blob:",
    `connect-src 'self'${gsi}`,
    `frame-src ${gsi ? gsi.trim() : "'none'"}`,
    "font-src 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; ');
  const headers = new Headers(request.headers);
  headers.set('x-nonce', nonce);
  headers.set('Content-Security-Policy', csp);
  const res = NextResponse.next({ request: { headers } });
  res.headers.set('Content-Security-Policy', csp);
  res.headers.set('X-Content-Type-Options', 'nosniff');
  res.headers.set('X-Frame-Options', 'DENY');
  // The Google button needs the page origin as referrer; without Google sign-in nothing is sent.
  res.headers.set('Referrer-Policy', gsi ? 'strict-origin-when-cross-origin' : 'no-referrer');
  if (gsi) res.headers.set('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  res.headers.set('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=()');
  return res;
}

export const config = {
  matcher: [
    {
      source: '/((?!api|webhooks|healthz|metrics|_next/static|_next/image|favicon.ico).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
