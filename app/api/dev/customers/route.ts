import { route } from '@/lib/api/http';
import { devCustomers } from '@/lib/api/dev';

export const dynamic = 'force-dynamic';
export const GET = route(devCustomers);
