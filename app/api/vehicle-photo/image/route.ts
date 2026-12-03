import { route } from '@/lib/api/http';
import { vehiclePhotoImage } from '@/lib/api/photos';

export const dynamic = 'force-dynamic';
export const GET = route(vehiclePhotoImage);
