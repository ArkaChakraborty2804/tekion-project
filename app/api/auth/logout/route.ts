import { route } from '@/lib/api/http';
import { authLogout } from '@/lib/api/account';

export const dynamic = 'force-dynamic';
export const POST = route(authLogout);
