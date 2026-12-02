import { route } from '@/lib/api/http';
import { garageSlots } from '@/lib/api/customer';

export const dynamic = 'force-dynamic';
export const GET = route(garageSlots);
