import { route } from '@/lib/api/http';
import { myCarGarage } from '@/lib/api/account';

export const dynamic = 'force-dynamic';
export const POST = route(myCarGarage);
