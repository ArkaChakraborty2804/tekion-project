import { route } from '@/lib/api/http';
import { unsubscribe } from '@/lib/api/customer';

export const dynamic = 'force-dynamic';
export const POST = route(unsubscribe);
