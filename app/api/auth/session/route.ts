import { route } from '@/lib/api/http';
import { authSession } from '@/lib/api/account';

export const dynamic = 'force-dynamic';
export const GET = route(authSession);
