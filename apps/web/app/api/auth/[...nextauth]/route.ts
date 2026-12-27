import NextAuth from 'next-auth';
import { apiAuthOptions } from '@/lib/auth';

const handler = NextAuth(apiAuthOptions);

export { handler as GET, handler as POST };
