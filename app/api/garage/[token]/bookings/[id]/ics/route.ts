import { route } from '@/lib/api/http';
import { garageIcs } from '@/lib/api/customer';

export const dynamic = 'force-dynamic';
export const GET = route(garageIcs);
