import { route } from '@/lib/api/http';
import { garageBookings } from '@/lib/api/customer';

export const dynamic = 'force-dynamic';
export const GET = route(garageBookings);
