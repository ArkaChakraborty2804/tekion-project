import { route } from '@/lib/api/http';
import { devCustomerGarage } from '@/lib/api/dev';

export const dynamic = 'force-dynamic';
export const POST = route(devCustomerGarage);
