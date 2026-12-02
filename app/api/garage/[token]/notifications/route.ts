import { route } from '@/lib/api/http';
import { garageNotifications, garageNotificationsRead } from '@/lib/api/customer';

export const dynamic = 'force-dynamic';
export const GET = route(garageNotifications);
export const POST = route(garageNotificationsRead);
