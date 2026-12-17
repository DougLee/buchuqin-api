import type { Prisma } from '@prisma/client';

/** New orders have a building ID. The building name identifies older address snapshots. */
export function dayManagerForBuilding(
  campusId: string,
  buildingId?: string | null,
  buildingName?: string | null,
  includeInterns = true,
): Prisma.StaffWhereInput | null {
  if (!buildingId && !buildingName) return null;
  return {
    campusId,
    dayDuty: true,
    status: { not: 'deleted' },
    role: includeInterns
      ? { in: ['building-manager', 'intern-building-manager'] }
      : 'building-manager',
    ...(buildingId ? { buildingId } : { building: buildingName! }),
  };
}
