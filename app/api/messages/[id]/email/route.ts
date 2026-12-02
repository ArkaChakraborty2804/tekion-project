import { route } from '@/lib/api/http';
import { messageEmail } from '@/lib/api/staff';

export const dynamic = 'force-dynamic';
export const GET = route(messageEmail);
