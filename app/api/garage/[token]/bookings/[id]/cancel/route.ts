import { route } from '@/lib/api/http';
import { garageCancel } from '@/lib/api/customer';

export const dynamic = 'force-dynamic';
export const POST = route(garageCancel);
