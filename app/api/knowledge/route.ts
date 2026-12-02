import { route } from '@/lib/api/http';
import { kbList, kbUpsert } from '@/lib/api/staff';

export const dynamic = 'force-dynamic';
export const GET = route(kbList);
export const POST = route(kbUpsert);
