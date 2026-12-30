import type { NextAuthOptions, Session } from 'next-auth';
import type { JWT } from 'next-auth/jwt';
import CredentialsProvider from 'next-auth/providers/credentials';

const createCredentialsProvider =
  typeof (CredentialsProvider as unknown as { default?: unknown })?.default === 'function'
    ? ((CredentialsProvider as unknown as { default: typeof CredentialsProvider })
        .default as typeof CredentialsProvider)
    : CredentialsProvider;
export function getAuthCookieConfig(
  env: { NODE_ENV?: string; NEXTAUTH_URL?: string } = process.env,
) {
  const isSecure =
    env.NODE_ENV === 'production' || Boolean(env.NEXTAUTH_URL?.startsWith('https://'));

  return {
    useSecureCookies: isSecure,
    sessionToken: {
      name: isSecure ? '__Secure-next-auth.session-token' : 'next-auth.session-token',
      options: {
        httpOnly: true,
        sameSite: 'lax' as const,
        path: '/',
        secure: isSecure,
      },
    },
  };
}

function sessionCallback(forSessionEndpoint: boolean) {
  return ({ session, token }: { session: Session; token: JWT }) => {
    if (session.user && typeof token.id === 'string') {
      Object.assign(session.user, { id: token.id });
    }
    // React can serialize awaited server values in the development Flight stream.
    // Only the authenticated session endpoint should serialize the bearer token.
    if (typeof token.accessToken === 'string') {
      Object.defineProperty(session, 'accessToken', {
        value: token.accessToken,
        enumerable: forSessionEndpoint,
      });
    }
    return session;
  };
}

export const authOptions: NextAuthOptions = {
  useSecureCookies:
    process.env.NODE_ENV === 'production' ||
    Boolean(process.env.NEXTAUTH_URL?.startsWith('https://')),
  cookies: {
    sessionToken: {
      name:
        process.env.NODE_ENV === 'production' ||
        Boolean(process.env.NEXTAUTH_URL?.startsWith('https://'))
          ? '__Secure-next-auth.session-token'
          : 'next-auth.session-token',
      options: {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure:
          process.env.NODE_ENV === 'production' ||
          Boolean(process.env.NEXTAUTH_URL?.startsWith('https://')),
      },
    },
  },
  providers: [
    createCredentialsProvider({
      name: 'Credentials',
      credentials: {
        email: { label: 'Email', type: 'email' },
        password: { label: 'Password', type: 'password' },
      },
      async authorize(credentials) {
        if (!credentials?.email || !credentials?.password) {
          return null;
        }

        const apiUrl =
          process.env.AUTH_API_URL ||
          process.env.API_URL ||
          process.env.NEXT_PUBLIC_API_URL ||
          'http://localhost:3001';
        try {
          const res = await fetch(`${apiUrl}/api/auth/login`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              email: credentials.email,
              password: credentials.password,
            }),
          });

          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            if (res.status === 429 || data.code === 'auth_locked') {
              throw new Error(
                JSON.stringify({
                  code: 'auth_locked',
                  message: data.message || 'Too many failed attempts. Please wait.',
                  retryAfterSeconds: data.retryAfterSeconds || 60,
                }),
              );
            }
            throw new Error(data.message || 'Invalid email or password');
          }

          const data = await res.json();
          if (data && data.token) {
            return {
              id: data.user.id,
              email: data.user.email,
              accessToken: data.token,
            };
          }
          return null;
        } catch (error: unknown) {
          throw new Error((error as { message?: string })?.message || 'Authentication failed');
        }
      },
    }),
  ],
  callbacks: {
    async jwt({ token, user }) {
      if (user) {
        token.accessToken = (user as { accessToken?: string }).accessToken;
        token.id = user.id;
      }
      return token;
    },
    session: sessionCallback(false),
  },
  pages: {
    signIn: '/login',
  },
  session: {
    strategy: 'jwt',
  },
  secret: process.env.NEXTAUTH_SECRET || 'nextauth_test_secret_12345',
};

export const apiAuthOptions: NextAuthOptions = {
  ...authOptions,
  callbacks: { ...authOptions.callbacks, session: sessionCallback(true) },
};
