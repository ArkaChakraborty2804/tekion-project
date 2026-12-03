import { route } from '@/lib/api/http';
import { authGoogle } from '@/lib/api/account';

export const dynamic = 'force-dynamic';
export const POST = route(authGoogle);
