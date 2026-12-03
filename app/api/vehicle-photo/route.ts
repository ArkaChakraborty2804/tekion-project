import { route } from '@/lib/api/http';
import { vehiclePhotoInfo } from '@/lib/api/photos';

export const dynamic = 'force-dynamic';
export const GET = route(vehiclePhotoInfo);
